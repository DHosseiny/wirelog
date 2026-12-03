import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { AppError } from "./candles.js";

const COOKIE = "candle_viewer_session";
const MAX_AGE = 12 * 60 * 60;

export interface AuthOptions {
  passwordHash?: string;
  secureCookie?: boolean;
  now?: () => number;
}

export function createPasswordAuth(hash: string, options: AuthOptions) {
  const match = /^([a-f\d]{32}):([a-f\d]{64})$/i.exec(hash);
  if (!match) throw new Error("CANDLE_VIEWER_PASSWORD_HASH has an invalid format.");
  const salt = Buffer.from(match[1]!, "hex");
  const expected = Buffer.from(match[2]!, "hex");
  const secret = randomBytes(32);
  const now = options.now ?? Date.now;
  const sign = (value: string) => createHmac("sha256", secret).update(value).digest("hex");
  let attempts = 0;
  let windowEnd = 0;
  let pending = 0;

  return {
    authorized(cookie: string | undefined): boolean {
      const token = cookie?.split(";").map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
      const parts = token && /^(\d{10,12})\.([a-f\d]{32})\.([a-f\d]{64})$/.exec(token);
      if (!parts || Number(parts[1]) <= Math.floor(now() / 1000)) return false;
      return timingSafeEqual(Buffer.from(parts[3]!, "hex"), Buffer.from(sign(`${parts[1]}.${parts[2]}`), "hex"));
    },
    async verify(password: string): Promise<boolean> {
      if (now() >= windowEnd) { attempts = 0; windowEnd = now() + 60_000; }
      // Bound public password attempts and concurrent scrypt memory use.
      if (attempts >= 10 || pending >= 2) throw new AppError("Too many login attempts. Please wait a minute.", 429);
      attempts++;
      if (!password || Buffer.byteLength(password) > 1024) return false;
      pending++;
      try {
        const actual = await new Promise<Buffer>((resolve, reject) => {
          scrypt(password, salt, 32, (error, key) => error ? reject(error) : resolve(key));
        });
        return timingSafeEqual(actual, expected);
      } finally { pending--; }
    },
    cookie(): string {
      const value = `${Math.floor(now() / 1000) + MAX_AGE}.${randomBytes(16).toString("hex")}`;
      return `${COOKIE}=${value}.${sign(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE}${options.secureCookie ? "; Secure" : ""}`;
    },
  };
}

export function readPassword(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let length = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 4096) { reject(new AppError("Login request is too large.", 413)); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8")).get("password") ?? ""));
    req.on("error", reject);
    req.on("aborted", () => reject(new AppError("Login request was interrupted.", 400)));
  });
}

export function loginPage(error = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>Sign in · Wirelog candle viewer</title><link rel="stylesheet" href="./style.css"></head>
<body><main class="shell login-shell"><section class="intro"><p class="eyebrow">WIRELOG CANDLE VIEWER</p><h1>Enter your password.</h1><p class="subtitle">Sign in to explore the candle history.</p></section>
<form class="login-panel" action="./login" method="post"><div class="field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" maxlength="1024" autofocus required></div>${error ? `<p class="message error" role="alert">${error}</p>` : ""}<button id="load-button" type="submit">Sign in</button></form></main></body></html>`;
}
