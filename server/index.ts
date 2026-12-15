// Serves the built client from ./dist and runs the WebSocket relay on /ws,
// so one process (and one port) is all a deployment needs.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { WebSocketServer } from "ws";
import { RoomServer } from "./rooms";

const PORT = Number(process.env.PORT ?? 8787);
const STATIC_DIR = resolve(process.env.STATIC_DIR ?? "dist");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

const http = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.rooms.size }));
    return;
  }
  // static files, with no way to climb out of STATIC_DIR
  let path = normalize(join(STATIC_DIR, decodeURIComponent(url.pathname)));
  if (path !== STATIC_DIR && !path.startsWith(STATIC_DIR + sep)) {
    res.writeHead(403).end();
    return;
  }
  if (!existsSync(path) || statSync(path).isDirectory()) path = join(STATIC_DIR, "index.html");
  if (!existsSync(path)) {
    res.writeHead(404, { "content-type": "text/plain" }).end("Client not built. Run `npm run build` first.");
    return;
  }
  res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" });
  createReadStream(path).pipe(res);
});

const rooms = new RoomServer();
const wss = new WebSocketServer({ server: http, path: "/ws", maxPayload: 64 * 1024 });
wss.on("connection", (socket) => rooms.connect(socket));

// Drop dead connections (laptops closing, phones losing signal).
const alive = new WeakSet<object>();
wss.on("connection", (s) => {
  alive.add(s);
  s.on("pong", () => alive.add(s));
});
setInterval(() => {
  for (const s of wss.clients) {
    if (!alive.has(s)) { s.terminate(); continue; }
    alive.delete(s);
    s.ping();
  }
}, 30_000).unref();

http.listen(PORT, () => {
  console.log(`sketchroom listening on http://localhost:${PORT} (static: ${STATIC_DIR})`);
});
