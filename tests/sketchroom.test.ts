import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { Board, type Op } from "../shared/board";
import { parseClientMsg, parseOp, type ServerMsg } from "../shared/protocol";
import { RoomServer } from "../server/rooms";
import { describe, expect, it } from "./harness";

// deterministic shuffle so failures are reproducible
function shuffle<T>(arr: T[], seed: number): T[] {
  const a = [...arr];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function strokeOps(id: string, n: number, offset = 0): Op[] {
  const ops: Op[] = [{ t: "begin", id, color: "#f2d14b", size: 5, tool: "pen" }];
  const chunks = 4;
  for (let c = 0; c < chunks; c++) {
    const pts: number[] = [];
    for (let i = 0; i < n; i++) pts.push(offset + c * n + i, offset + Math.sin(c * n + i) * 10);
    ops.push({ t: "points", id, seq: c, pts });
  }
  ops.push({ t: "end", id, chunks });
  return ops;
}

describe("board", () => {
  it("converges no matter what order operations arrive in", () => {
    const ops: Op[] = [
      ...strokeOps("a-1", 5),
      ...strokeOps("a-2", 3, 100),
      ...strokeOps("b-1", 7, 200),
      { t: "erase", ids: ["a-2"] },
      ...strokeOps("b-2", 2, 300),
      { t: "erase", ids: ["b-2", "does-not-exist"] },
    ];
    const reference = new Board();
    ops.forEach((op) => reference.apply(op));
    for (let seed = 1; seed <= 200; seed++) {
      const b = new Board();
      shuffle(ops, seed).forEach((op) => b.apply(op));
      expect(b.fingerprint()).toBe(reference.fingerprint());
    }
    expect(reference.strokes.size).toBe(2);
  });

  it("ignores duplicate deliveries", () => {
    const ops = strokeOps("a-1", 5);
    const once = new Board(), twice = new Board();
    ops.forEach((op) => once.apply(op));
    [...ops, ...ops].forEach((op) => twice.apply(op));
    expect(twice.fingerprint()).toBe(once.fingerprint());
  });

  it("keeps an erased stroke erased even if its begin arrives late", () => {
    const b = new Board();
    b.apply({ t: "erase", ids: ["x-1"] });
    strokeOps("x-1", 4).forEach((op) => b.apply(op));
    expect(b.strokes.size).toBe(0);
  });

  it("doesn't draw across a gap while a chunk is missing", () => {
    const b = new Board();
    const [begin, c0, c1, c2] = strokeOps("a-1", 2);
    b.apply(begin); b.apply(c0); b.apply(c2);
    expect(b.strokes.get("a-1")!.points.length).toBe(4);
    b.apply(c1);
    expect(b.strokes.get("a-1")!.points.length).toBe(12);
  });

  it("rejects chunks after a stroke is finished", () => {
    const b = new Board();
    strokeOps("a-1", 2).forEach((op) => b.apply(op));
    expect(b.apply({ t: "points", id: "a-1", seq: 9, pts: [0, 0] })).toBe(false);
  });

  it("round-trips through a snapshot", () => {
    const a = new Board();
    [...strokeOps("a-1", 5), ...strokeOps("b-1", 3, 50), { t: "erase", ids: ["a-1"] } as Op].forEach((op) => a.apply(op));
    const b = new Board();
    b.load(JSON.parse(JSON.stringify(a.snapshot())));
    expect(b.fingerprint()).toBe(a.fingerprint());
    expect(b.erased.has("a-1")).toBe(true);
  });

  it("finds strokes under the eraser", () => {
    const b = new Board();
    b.apply({ t: "begin", id: "a-1", color: "#f2d14b", size: 4, tool: "pen" });
    b.apply({ t: "points", id: "a-1", seq: 0, pts: [0, 0, 100, 0] });
    expect(b.hitTest(50, 3, 2).length).toBe(1);
    expect(b.hitTest(50, 30, 2).length).toBe(0);
  });
});

describe("protocol validation", () => {
  it("accepts well-formed ops", () => {
    expect(parseOp({ t: "begin", id: "abc-1", color: "#ffffff", size: 5, tool: "pen" }) !== null).toBe(true);
    expect(parseOp({ t: "points", id: "abc-1", seq: 0, pts: [1, 2, 3, 4] }) !== null).toBe(true);
  });

  it("rejects junk", () => {
    expect(parseOp({ t: "begin", id: "abc 1", color: "#ffffff", size: 5, tool: "pen" })).toBe(null);
    expect(parseOp({ t: "begin", id: "a-1", color: "red", size: 5, tool: "pen" })).toBe(null);
    expect(parseOp({ t: "points", id: "a-1", seq: 0, pts: [1, 2, 3] })).toBe(null);
    expect(parseOp({ t: "points", id: "a-1", seq: 0, pts: [1, Infinity] })).toBe(null);
    expect(parseOp({ t: "points", id: "a-1", seq: -1, pts: [] })).toBe(null);
    expect(parseOp({ t: "nope" })).toBe(null);
    expect(parseClientMsg("{not json")).toBe(null);
    expect(parseClientMsg(JSON.stringify({ type: "hello", room: "../etc", name: "x", color: "#ffffff", clientId: "abcd" }))).toBe(null);
  });

  it("cleans names", () => {
    const m = parseClientMsg(JSON.stringify({ type: "rename", name: "  a\u0000very long name that keeps going on and on " }));
    expect(m && m.type === "rename" ? m.name : "").toBe("avery long name that kee");
  });
});

// ---------- end-to-end through a real server ----------

async function startServer(maxRooms?: number) {
  const http = createServer();
  const rooms = new RoomServer(maxRooms);
  const wss = new WebSocketServer({ server: http, path: "/ws", maxPayload: 64 * 1024 });
  wss.on("connection", (s) => rooms.connect(s));
  await new Promise<void>((r) => http.listen(0, r));
  const port = (http.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/ws`,
    boot: rooms.boot,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      rooms.close();
      await new Promise((r) => wss.close(r));
      await new Promise((r) => http.close(r));
    },
  };
}

class TestClient {
  board = new Board();
  inbox: ServerMsg[] = [];
  id = "";
  private ws: WebSocket;
  private waiters: Array<() => void> = [];

  constructor(url: string, readonly clientId: string, room: string) {
    this.ws = new WebSocket(url);
    this.ws.on("open", () => this.ws.send(JSON.stringify({ type: "hello", room, name: clientId, color: "#f2d14b", clientId })));
    this.ws.on("message", (d) => {
      const msg = JSON.parse(d.toString()) as ServerMsg;
      this.inbox.push(msg);
      if (msg.type === "welcome") { this.id = msg.you; this.board.load(msg.snapshot); }
      if (msg.type === "op") this.board.apply(msg.op);
      this.waiters.splice(0).forEach((w) => w());
    });
  }

  send(op: Op) {
    this.board.apply(op);
    this.ws.send(JSON.stringify({ type: "op", op }));
  }

  async until(pred: () => boolean, ms = 2000) {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error("timed out waiting");
      await new Promise<void>((r) => { this.waiters.push(r); setTimeout(r, 25); });
    }
  }

  close() {
    this.ws.close();
  }
}

describe("server", () => {
  it("syncs strokes between two people in a room, and catches up a late joiner", async () => {
    const srv = await startServer();
    try {
      const ana = new TestClient(srv.url, "ana00001", "test-room");
      const ben = new TestClient(srv.url, "ben00001", "test-room");
      await ana.until(() => ana.id !== "");
      await ben.until(() => ben.id !== "");

      strokeOps(`${ana.id}-1`, 5).forEach((op) => ana.send(op));
      strokeOps(`${ben.id}-1`, 5, 100).forEach((op) => ben.send(op));
      await ana.until(() => ana.board.strokes.size === 2);
      await ben.until(() => ben.board.strokes.size === 2);

      ben.send({ t: "erase", ids: [`${ana.id}-1`] });
      await ana.until(() => ana.board.strokes.size === 1);
      expect(ana.board.fingerprint()).toBe(ben.board.fingerprint());

      const cat = new TestClient(srv.url, "cat00001", "test-room");
      await cat.until(() => cat.id !== "");
      expect(cat.board.fingerprint()).toBe(ana.board.fingerprint());
      expect(cat.board.erased.has(`${ana.id}-1`)).toBe(true);

      // people in other rooms see nothing
      const dan = new TestClient(srv.url, "dan00001", "other-room");
      await dan.until(() => dan.id !== "");
      expect(dan.board.strokes.size).toBe(0);

      [ana, ben, cat, dan].forEach((c) => c.close());
    } finally {
      await srv.close();
    }
  });

  it("won't let you draw into someone else's stroke", async () => {
    const srv = await startServer();
    try {
      const ana = new TestClient(srv.url, "ana00002", "room-2");
      const eve = new TestClient(srv.url, "eve00002", "room-2");
      await ana.until(() => ana.id !== "");
      await eve.until(() => eve.id !== "");
      eve.send({ t: "begin", id: `${ana.id}-forged`, color: "#ffffff", size: 5, tool: "pen" });
      await eve.until(() => eve.inbox.some((m) => m.type === "error"));
      await new Promise((r) => setTimeout(r, 100));
      expect(ana.board.strokes.size).toBe(0);
      [ana, eve].forEach((c) => c.close());
    } finally {
      await srv.close();
    }
  });

  it("gives a fresh id if yours is already in use in the room", async () => {
    const srv = await startServer();
    try {
      const a = new TestClient(srv.url, "same0001", "room-3");
      await a.until(() => a.id !== "");
      const b = new TestClient(srv.url, "same0001", "room-3");
      await b.until(() => b.id !== "");
      expect(a.id).toBe("same0001");
      expect(b.id !== "same0001").toBe(true);
      [a, b].forEach((c) => c.close());
    } finally {
      await srv.close();
    }
  });

  it("drops a connection that sends a message over the size limit, and keeps serving everyone else", async () => {
    const srv = await startServer();
    try {
      const ana = new TestClient(srv.url, "ana00004", "room-4");
      await ana.until(() => ana.id !== "");
      const big = new WebSocket(srv.url);
      await new Promise((r) => big.on("open", r));
      const code = await new Promise<number>((r) => {
        big.on("close", (c) => r(c));
        big.on("error", () => {});
        big.send("x".repeat(80 * 1024));
      });
      expect(code).toBe(1009);
      const ben = new TestClient(srv.url, "ben00004", "room-4");
      await ben.until(() => ben.id !== "");
      strokeOps(`${ana.id}-1`, 3).forEach((op) => ana.send(op));
      await ben.until(() => ben.board.strokes.size === 1);
      [ana, ben].forEach((c) => c.close());
    } finally {
      await srv.close();
    }
  });

  it("tells clients which run of the server they reached, and turns people away with 1013 when full", async () => {
    const one = await startServer(1);
    const two = await startServer(1);
    try {
      expect(one.boot === two.boot).toBe(false); // a restart looks different to clients
      const ana = new TestClient(one.url, "ana00005", "room-5");
      await ana.until(() => ana.id !== "");
      const welcome = ana.inbox.find((m) => m.type === "welcome");
      expect(welcome && welcome.type === "welcome" ? welcome.boot : "").toBe(one.boot);

      const ben = new TestClient(one.url, "ben00005", "room-6"); // a second room doesn't fit
      const code = await new Promise<number>((r) => (ben as unknown as { ws: WebSocket }).ws.on("close", (c) => r(c)));
      expect(code).toBe(1013);
      expect(ben.inbox.some((m) => m.type === "error" && /full/.test(m.message))).toBe(true);

      const cat = new TestClient(one.url, "cat00005", "room-5"); // an existing room still has space
      await cat.until(() => cat.id !== "");
      [ana, cat].forEach((c) => c.close());
    } finally {
      await one.close();
      await two.close();
    }
  });
});
