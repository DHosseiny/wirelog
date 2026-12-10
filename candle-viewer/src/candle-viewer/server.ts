import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { Temporal } from "@js-temporal/polyfill";
import { AppError, isCandleInterval, TIME_ZONE } from "./candles.js";
import { createViewerHistory } from "./viewer-history.js";
import { createPasswordAuth, loginPage, readPassword, type AuthOptions } from "./auth.js";

const files: Record<string, { url: URL; type: string }> = {
  "/": { url: new URL("../../../public/candle-viewer/index.html", import.meta.url), type: "text/html; charset=utf-8" },
  "/app.js": { url: new URL("../../../public/candle-viewer/app.js", import.meta.url), type: "text/javascript; charset=utf-8" },
  "/volume-profile.js": { url: new URL("../../../public/candle-viewer/volume-profile.js", import.meta.url), type: "text/javascript; charset=utf-8" },
  "/profile-overlay.js": { url: new URL("../../../public/candle-viewer/profile-overlay.js", import.meta.url), type: "text/javascript; charset=utf-8" },
  "/style.css": { url: new URL("../../../public/candle-viewer/style.css", import.meta.url), type: "text/css; charset=utf-8" },
  "/vendor/lightweight-charts.js": { url: new URL("../../../node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.mjs", import.meta.url), type: "text/javascript; charset=utf-8" },
};

export function createApp(
  getCandles = createViewerHistory(),
  options: AuthOptions = {},
): Server {
  const auth = options.passwordHash ? createPasswordAuth(options.passwordHash, options) : undefined;
  return createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    };
    const redirect = (location: string) => { res.writeHead(303, { Location: location }); res.end(); };
    const login = (status = 200, error = "") => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
      res.end(loginPage(error));
    };
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/login" && (req.method === "GET" || req.method === "POST")) {
        if (!auth) { redirect("./" + url.search); return; }
        if (req.method === "GET") { login(); return; }
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
          json(403, { error: "Submit the login form from this website." }); return;
        }
        if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
          json(415, { error: "Submit the login form." }); return;
        }
        try {
          if (!await auth.verify(await readPassword(req))) { login(401, "Incorrect password. Try again."); return; }
        } catch (error) {
          if (error instanceof AppError && error.status === 429) {
            res.setHeader("Retry-After", "60"); login(429, error.message); return;
          }
          throw error;
        }
        res.setHeader("Set-Cookie", auth.cookie());
        redirect("./" + url.search); return;
      }
      if (req.method !== "GET") { res.setHeader("Allow", "GET"); json(405, { error: "Use GET for this endpoint." }); return; }
      if (url.pathname === "/healthz") { json(200, { status: "ok" }); return; }
      if (auth && url.pathname !== "/style.css" && !auth.authorized(req.headers.cookie)) {
        if (url.pathname.startsWith("/api/")) json(401, { error: "Sign in to load candles." });
        else {
          // A relative redirect also stays inside a proxy's mount point.
          const depth = url.pathname.split("/").length - 2;
          redirect(`${"../".repeat(depth)}login${url.pathname === "/" ? url.search : ""}`);
        }
        return;
      }
      if (url.pathname === "/api/candles") {
        const coin = url.searchParams.get("coin");
        const at = url.searchParams.get("at");
        if (!coin || !at) throw new AppError("Provide a coin and UTC+03:30 date/time (YYYY-MM-DDTHH:mm or YYYY-MM-DDTHH:mm:ss).", 400);
        const interval = url.searchParams.get("interval") ?? "1m";
        if (!isCandleInterval(interval)) throw new AppError("Choose a candle interval of 1s, 10s, 1m, 5m, 15m or 1h.", 400);
        const sourceMode = url.searchParams.get("sourceMode") ?? "multiple";
        if (sourceMode !== "single" && sourceMode !== "multiple") throw new AppError("Choose single or multiple candle sources.", 400);
        json(200, await getCandles(coin, at, interval, sourceMode));
        return;
      }
      if (url.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }
      const file = files[url.pathname];
      if (!file) { json(404, { error: "Not found." }); return; }
      let content: Buffer | string = await readFile(file.url);
      if (url.pathname === "/") {
        const now = Temporal.Instant.fromEpochMilliseconds(options.now?.() ?? Date.now()).toZonedDateTimeISO(TIME_ZONE);
        content = content.toString("utf8")
          .replace("{{localDate}}", now.toPlainDate().toString())
          .replace("{{localTime}}", now.toPlainTime().toString({ smallestUnit: "second" }));
      }
      res.writeHead(200, { "Content-Type": file.type });
      res.end(content);
    } catch (error) {
      json(error instanceof AppError ? error.status : 500, { error: error instanceof AppError ? error.message : "Unable to load the chart. Try again." });
    }
  });
}
