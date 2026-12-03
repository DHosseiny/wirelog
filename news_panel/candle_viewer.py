import asyncio
import http.client
import os
import re
import subprocess
from pathlib import Path

from fastapi import HTTPException, Request, Response


PACKAGE = Path(__file__).resolve().parents[1] / "candle-viewer"
ENTRY = PACKAGE / "dist" / "src" / "candle-viewer" / "index.js"
SETUP = "In Wirelog's candle-viewer folder, run npm ci and npm run build with Node.js 24."
CHILD_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def node_executable():
    name = "node.exe" if os.name == "nt" else "node"
    for folder in dict.fromkeys(os.get_exec_path()):
        node = Path(folder) / name
        if node.is_file():
            try:
                version = subprocess.run([node, "--version"], capture_output=True, timeout=5,
                                         creationflags=CHILD_FLAGS, check=True).stdout.strip()
            except (OSError, subprocess.SubprocessError):
                continue
            if re.fullmatch(rb"v24\.\d+\.\d+", version):
                return str(node.resolve())
    raise HTTPException(503, "Install Node.js 24 and add it to PATH to use Wirelog's candle viewer.")


class CandleViewer:
    def __init__(self):
        self.lock = asyncio.Lock()
        self.process = None
        self.port = None

    async def ensure_started(self):
        async with self.lock:
            if self.process is not None and self.process.returncode is None:
                return self.port
            if not ENTRY.is_file():
                raise HTTPException(503, SETUP)
            node = await asyncio.to_thread(node_executable)
            env = dict(os.environ, CANDLE_VIEWER_HOST="127.0.0.1", CANDLE_VIEWER_PORT="0")
            try:
                self.process = await asyncio.create_subprocess_exec(
                    node, str(ENTRY), cwd=PACKAGE, env=env, stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE, creationflags=CHILD_FLAGS,
                )
                line = await asyncio.wait_for(self.process.stdout.readline(), timeout=10)
                ready = re.fullmatch(rb"PORT=(\d+)\s*", line)
                if not ready or not 1 <= int(ready[1]) <= 65535:
                    raise ValueError("Viewer exited before it reported its port.")
                self.port = int(ready[1])
                return self.port
            except asyncio.CancelledError:
                await self.stop()
                raise
            except (OSError, ValueError, TimeoutError) as exc:
                await self.stop()
                raise HTTPException(503, f"Candle viewer startup failed. {SETUP} Check Wirelog's console for details.") from exc

    async def stop(self):
        if self.process is not None:
            self.process.stdin.close()
            try:
                await asyncio.wait_for(self.process.wait(), timeout=3)
            except TimeoutError:
                self.process.kill()
                await self.process.wait()
            self.process = self.port = None

    async def proxy(self, request: Request):
        body = bytearray()
        if request.method == "POST":
            async for chunk in request.stream():
                if len(body) + len(chunk) > 4096:
                    raise HTTPException(413, "Login request is too large.")
                body.extend(chunk)
        port = await self.ensure_started()
        target = request.scope["raw_path"][len(b"/candles"):].decode("ascii")
        if query := request.scope["query_string"]:
            target += "?" + query.decode("ascii")
        headers = {key: request.headers[key] for key in ("host", "origin", "content-type", "cookie")
                   if key in request.headers}
        return await asyncio.to_thread(forward, port, request.method, target, headers, bytes(body))


def forward(port, method, target, headers, body):
    # A direct loopback connection keeps the target fixed and leaves redirects to the browser.
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=95)
    try:
        connection.request(method, target, body=body or None, headers=headers)
        upstream = connection.getresponse()
        response = Response(upstream.read(), status_code=upstream.status)
        for key in ("Content-Type", "Content-Security-Policy", "Cache-Control", "Location", "Allow", "Retry-After"):
            if value := upstream.getheader(key):
                response.headers[key] = value
        if cookie := upstream.getheader("Set-Cookie"):
            response.headers["Set-Cookie"] = cookie.replace("; Path=/;", "; Path=/candles/;")
        return response
    except TimeoutError as exc:
        raise HTTPException(504, "The candle viewer timed out.") from exc
    except (OSError, http.client.HTTPException) as exc:
        raise HTTPException(502, "Lost contact with the candle viewer. Reload to try again.") from exc
    finally:
        connection.close()
