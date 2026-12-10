import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { scryptSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/candle-viewer/server.js";
import { AppError, type CandleWindow } from "../src/candle-viewer/candles.js";
import { createPasswordAuth } from "../src/candle-viewer/auth.js";

const testPassword = "synthetic-viewer-password";
const salt = Buffer.alloc(16, 7);
const passwordHash = `${salt.toString("hex")}:${scryptSync(testPassword, salt, 32).toString("hex")}`;
const sampleWindow: CandleWindow = {
  coin: "BTC", symbol: "BTCUSDT", market: "futures", multiplier: 1, interval: "1m",
  timeZone: "+03:30", from: 60, targetTime: 60, to: 60, candles: [],
  missingMinutes: [60], targetAvailable: false, fallbackReason: null, fetchedAt: "1970-01-01T00:02:00.000Z",
};
const mfi = { period: 14, points: [{ time: 60, value: null }] };

test("candle HTTP interface serves assets, health, validated inputs and safe errors", async () => {
  const requestedIntervals: string[] = [];
  let now = Date.parse("2026-11-22T20:29:59.990Z");
  const server = createApp(async (coin, at, interval = "1m", sourceMode) => {
    if (coin === "FAIL") throw new AppError("LBank history unavailable.", 502);
    requestedIntervals.push(interval);
    return { ...sampleWindow, coin, fetchedAt: at, interval, sourceMode, mfi };
  }, { now: () => now });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const [date, time] of [["2026-11-22", "23:59:59"], ["2026-11-23", "00:00:00"]]) {
      const page = await fetch(base);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, new RegExp(`<input id="date"[^>]*value="${date}"`));
      assert.match(html, new RegExp(`<input id="time"[^>]*value="${time}"`));
      now += 10;
    }
    for (const path of ["/app.js", "/volume-profile.js", "/profile-overlay.js", "/style.css", "/vendor/lightweight-charts.js"]) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200, path);
      assert.ok((await response.text()).length > 100);
    }
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    const api = `${base}/api/candles?coin=BTC&at=2026-11-09T13:30`;
    const data = await fetch(api);
    assert.equal(data.status, 200);
    assert.deepEqual(await data.json(), { ...sampleWindow, fetchedAt: "2026-11-09T13:30", sourceMode: "multiple", mfi });
    const seconds = await fetch(`${api}:37&interval=1s&sourceMode=single`);
    assert.equal(seconds.status, 200);
    assert.deepEqual(await seconds.json(), { ...sampleWindow, fetchedAt: "2026-11-09T13:30:37", interval: "1s", sourceMode: "single", mfi });
    for (const interval of ["10s", "5m", "15m", "1h"]) {
      const response = await fetch(`${api}&interval=${interval}&sourceMode=multiple`);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).interval, interval);
    }
    for (const interval of ["30m", ""]) {
      assert.equal((await fetch(`${api}&interval=${interval}`)).status, 400);
    }
    for (const mode of ["unknown", ""]) {
      assert.equal((await fetch(`${api}&sourceMode=${mode}`)).status, 400);
    }
    assert.deepEqual(requestedIntervals, ["1m", "1s", "10s", "5m", "15m", "1h"]);
    assert.equal((await fetch(`${base}/api/candles?coin=BTC`)).status, 400);
    const error = await fetch(`${base}/api/candles?coin=FAIL&at=2026-11-09T13:30`);
    assert.equal(error.status, 502);
    assert.equal((await error.json()).error, "LBank history unavailable.");
    for (const path of ["/package.json", "/.env", "/.local/telegram-session", "/src/index.ts", "/api/trade"]) {
      assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    }
    assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 405);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("password gate protects candles and assets, accepts a secure cookie and expires it", async () => {
  let now = Date.UTC(2026, 10, 10);
  let requests = 0;
  const server = createApp(async (coin) => {
    requests++;
    return { ...sampleWindow, coin, mfi };
  }, { passwordHash, secureCookie: true, now: () => now });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = `${base}/api/candles?coin=BTC&at=2026-11-09T13:30`;
  const login = (password: string, search = "") => fetch(`${base}/login${search}`, {
    method: "POST", body: new URLSearchParams({ password }), redirect: "manual",
  });
  try {
    for (const path of ["/", "/app.js", "/vendor/lightweight-charts.js"]) {
      const response = await fetch(`${base}${path}`, { redirect: "manual" });
      assert.equal(response.status, 303);
      const location = response.headers.get("location")!;
      for (const mount of ["/", "/candles/"]) {
        assert.equal(new URL(location, base + mount + path.slice(1)).pathname, mount + "login");
      }
    }
    const gate = await fetch(api);
    assert.equal(gate.status, 401);
    assert.equal((await gate.json()).error, "Sign in to load candles.");
    assert.equal(requests, 0);
    for (const path of ["/healthz", "/style.css", "/login"]) assert.equal((await fetch(`${base}${path}`)).status, 200);
    const search = "?coin=DNA&at=2026-11-08T23%3A00%3A17&interval=10s";
    const linked = await fetch(base + "/" + search, { redirect: "manual" });
    assert.equal(linked.headers.get("location"), "login" + search);
    const form = await (await fetch(`${base}/login${search}`)).text();
    assert.match(form, /type="password"/);
    assert.doesNotMatch(form.match(/<form[^>]*>/)![0], /action=/);
    assert.doesNotMatch(form, /synthetic-viewer-password|CANDLE_VIEWER_PASSWORD_HASH/);
    const incorrect = await login("wrong-synthetic-password");
    assert.equal(incorrect.status, 401);
    assert.equal(incorrect.headers.get("set-cookie"), null);
    assert.doesNotMatch(await incorrect.text(), /wrong-synthetic-password/);
    const success = await login(testPassword, search);
    assert.equal(success.status, 303);
    const location = success.headers.get("location")!;
    for (const mount of ["/", "/candles/"]) {
      assert.equal(new URL(location, base + mount + "login").pathname, mount);
      assert.equal(new URL(location, base + mount + "login").search, search);
    }
    const setCookie = success.headers.get("set-cookie")!;
    assert.match(setCookie, /; HttpOnly; SameSite=Strict; Max-Age=43200; Secure$/);
    assert.ok(!setCookie.includes(testPassword) && !setCookie.includes(passwordHash));
    const cookie = setCookie.split(";")[0]!;
    const data = await fetch(api, { headers: { cookie } });
    assert.equal(data.status, 200);
    assert.equal((await data.json()).coin, "BTC");
    assert.equal(requests, 1);
    assert.equal((await fetch(`${base}/app.js`, { headers: { cookie } })).status, 200);
    const tampered = cookie.slice(0, -1) + (cookie.endsWith("0") ? "1" : "0");
    assert.equal((await fetch(api, { headers: { cookie: tampered } })).status, 401);
    now += 12 * 60 * 60 * 1000;
    assert.equal((await fetch(api, { headers: { cookie } })).status, 401);
    assert.equal(requests, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("password checks bound concurrent work and repeated attempts; sessions do not survive restart", async () => {
  let now = Date.UTC(2026, 10, 10);
  const auth = createPasswordAuth(passwordHash, { now: () => now });
  const checks = await Promise.allSettled([auth.verify(testPassword), auth.verify("wrong"), auth.verify(testPassword)]);
  assert.deepEqual(checks[0], { status: "fulfilled", value: true });
  assert.deepEqual(checks[1], { status: "fulfilled", value: false });
  assert.equal(checks[2]?.status, "rejected");
  if (checks[2]?.status === "rejected") assert.equal(checks[2].reason.status, 429);
  for (let attempt = 0; attempt < 8; attempt++) assert.equal(await auth.verify(""), false);
  await assert.rejects(auth.verify(testPassword), error => error instanceof AppError && error.status === 429);
  now += 60_000;
  assert.equal(await auth.verify(testPassword), true);
  const cookie = auth.cookie();
  assert.equal(auth.authorized(cookie), true);
  assert.equal(createPasswordAuth(passwordHash, { now: () => now }).authorized(cookie), false);
});

test("production viewer refuses missing or malformed password configuration without echoing it", () => {
  const entry = fileURLToPath(new URL("../src/candle-viewer/index.js", import.meta.url));
  for (const hash of ["", "invalid-synthetic-secret"]) {
    const result = spawnSync(process.execPath, [entry], {
      env: { ...process.env, NODE_ENV: "production", CANDLE_VIEWER_PASSWORD_HASH: hash },
      encoding: "utf8", timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /CANDLE_VIEWER_PASSWORD_HASH/);
    assert.doesNotMatch(result.stderr, /invalid-synthetic-secret/);
  }
});
