import { createApp } from "./server.js";

const host = process.env.CANDLE_VIEWER_HOST ?? "127.0.0.1";
const port = Number(process.env.CANDLE_VIEWER_PORT ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("CANDLE_VIEWER_PORT must be a port number from 0 through 65535.");
}

if (process.env.NODE_ENV === "production" && !process.env.CANDLE_VIEWER_PASSWORD_HASH) {
  throw new Error("CANDLE_VIEWER_PASSWORD_HASH is required in production.");
}
const server = createApp(undefined, {
  passwordHash: process.env.CANDLE_VIEWER_PASSWORD_HASH,
  secureCookie: process.env.CANDLE_VIEWER_SECURE_COOKIE === "true",
});
server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(error.code === "EADDRINUSE" ? `Port ${port} is already in use.` : "Could not start the candle viewer.");
  process.exitCode = 1;
});
function stop() {
  server.close();
  server.closeIdleConnections();
}
server.listen(port, host, () => {
  if (port === 0) {
    // Wirelog owns this process and closes stdin when the parent exits.
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing viewer TCP address.");
    console.log(`PORT=${address.port}`);
    process.stdin.once("end", stop);
    process.stdin.resume();
  } else {
    console.log(`Wirelog candle viewer listening on ${host}:${port}. All times use UTC+03:30.`);
  }
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
