"use strict";

const scope = new URL(self.registration.scope);
const types = {
  css: "text/css", html: "text/html", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", txt: "text/plain", svg: "image/svg+xml",
};
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

// Ask the initiating document for its session. A new tab has its own session,
// and a browser can stop and restart this worker without losing an open tab.
async function sessionFor(id) {
  const client = id && await self.clients.get(id);
  if (!client || !client.url.startsWith(scope.href)) return null;
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = value => { channel.port1.close(); resolve(value); };
    const timeout = setTimeout(() => finish(null), 5000);
    channel.port1.onmessage = event => { clearTimeout(timeout); finish(event.data); };
    client.postMessage("wirelog-session", [channel.port2]);
  });
}
async function serve(event, path) {
  const headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"};
  try {
    const session = await sessionFor(event.clientId);
    if (!session || session.expires <= Date.now() || !/^[a-f0-9]{32}$/.test(session.build)) {
      return new Response(null, {status: 401, headers});
    }
    const file = new URL("locked/" + session.build + "/" + path + ".bin", scope);
    const response = await fetch(file, {credentials: "omit", redirect: "error"});
    if (!response.ok) return new Response(null, {status: response.status, headers});
    const encrypted = new Uint8Array(await response.arrayBuffer());
    const content = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: encrypted.subarray(0, 12), additionalData: new TextEncoder().encode(path),
    }, session.key, encrypted.subarray(12));
    headers["Content-Type"] = types[path.split(".").pop()] || "application/octet-stream";
    return new Response(event.request.method === "HEAD" ? null : content, {headers});
  } catch {
    return new Response(null, {status: 503, headers});
  }
}
self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.mode === "navigate" || (request.method !== "GET" && request.method !== "HEAD") ||
      url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const path = url.pathname.slice(scope.pathname.length);
  if (!path || path.startsWith("locked/") || path === "wirelog-entry.js" || path === "wirelog-worker.js") return;
  if (!/^[A-Za-z0-9_./-]+$/.test(path) || path.split("/").includes("..")) return;
  event.respondWith(serve(event, path));
});
