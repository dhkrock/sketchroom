import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import { Board, type Op } from "../shared/board";
import { LIMITS, parseClientMsg, type Peer, type ServerMsg } from "../shared/protocol";

interface Client {
  peer: Peer;
  socket: WebSocket;
  room: Room | null;
  /** token bucket for messages, refilled over time */
  tokens: number;
  last: number;
}

const BUCKET = 400; // burst
const REFILL = 240; // messages per second (a fast stroke sends ~60/s, cursors ~30/s)
const ROOM_IDLE_MS = 6 * 60 * 60 * 1000;
const MAX_ROOMS = 5_000; // each holds up to LIMITS.strokesPerRoom strokes in memory

export class Room {
  readonly board = new Board();
  readonly clients = new Set<Client>();
  lastActive = Date.now();
  constructor(readonly id: string) {}

  broadcast(msg: ServerMsg, except?: Client) {
    const data = JSON.stringify(msg);
    for (const c of this.clients) {
      if (c !== except && c.socket.readyState === c.socket.OPEN) c.socket.send(data);
    }
  }
}

export class RoomServer {
  readonly rooms = new Map<string, Room>();
  /** Boards only live in memory; clients compare this to notice a restart wiped them. */
  readonly boot = randomBytes(4).toString("hex");
  private sweeper: ReturnType<typeof setInterval>;

  constructor(private readonly maxRooms = MAX_ROOMS) {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  close() {
    clearInterval(this.sweeper);
  }

  /** Drop rooms nobody has touched in a while so memory doesn't grow forever. */
  sweep(now = Date.now(), idleMs = ROOM_IDLE_MS) {
    for (const [id, room] of this.rooms) {
      if (room.clients.size === 0 && now - room.lastActive > idleMs) this.rooms.delete(id);
    }
  }

  connect(socket: WebSocket) {
    const client: Client = {
      peer: { id: randomBytes(4).toString("hex"), name: "someone", color: "#f4efe2" },
      socket,
      room: null,
      tokens: BUCKET,
      last: Date.now(),
    };
    const send = (msg: ServerMsg) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(msg));

    // ws emits "error" for protocol problems such as a message over maxPayload,
    // then closes the socket itself. Without a listener Node treats it as
    // unhandled and the whole server goes down.
    socket.on("error", () => {});

    socket.on("message", (data) => {
      // rate limit
      const now = Date.now();
      client.tokens = Math.min(BUCKET, client.tokens + ((now - client.last) / 1000) * REFILL);
      client.last = now;
      if (client.tokens < 1) return; // drop silently; the client will be told nothing, it's misbehaving
      client.tokens--;

      const msg = parseClientMsg(data.toString());
      if (!msg) {
        send({ type: "error", message: "bad message" });
        return;
      }

      if (msg.type === "hello") {
        if (client.room) return;
        let room = this.rooms.get(msg.room);
        if (!room && this.rooms.size >= this.maxRooms) {
          this.sweep(Date.now(), 10 * 60_000); // rooms left empty for 10 minutes make way first
          if (this.rooms.size >= this.maxRooms) {
            send({ type: "error", message: "the server is full right now; try again later" });
            socket.close(1013, "full"); // 1013: try again later
            return;
          }
        }
        if (!room) {
          room = new Room(msg.room);
          this.rooms.set(msg.room, room);
        }
        // Clients pick their own id so they can resend their strokes after a
        // reconnect. If it's already taken in this room, they get a fresh one.
        const taken = [...room.clients].some((c) => c.peer.id === msg.clientId);
        if (!taken) client.peer.id = msg.clientId;
        client.peer.name = msg.name;
        client.peer.color = msg.color;
        client.room = room;
        room.clients.add(client);
        room.lastActive = now;
        send({
          type: "welcome",
          you: client.peer.id,
          snapshot: room.board.snapshot(),
          peers: [...room.clients].filter((c) => c !== client).map((c) => c.peer),
          boot: this.boot,
        });
        room.broadcast({ type: "peer", peer: client.peer }, client);
        return;
      }

      const room = client.room;
      if (!room) return;
      room.lastActive = now;

      switch (msg.type) {
        case "op": {
          if (!this.allowed(client, room, msg.op)) {
            send({ type: "error", message: "op rejected" });
            return;
          }
          room.board.apply(msg.op);
          room.broadcast({ type: "op", op: msg.op, from: client.peer.id }, client);
          return;
        }
        case "cursor":
          room.broadcast({ type: "cursor", id: client.peer.id, x: msg.x, y: msg.y }, client);
          return;
        case "rename":
          client.peer.name = msg.name;
          room.broadcast({ type: "peer", peer: client.peer }, client);
          return;
      }
    });

    socket.on("close", () => {
      const room = client.room;
      if (!room) return;
      room.clients.delete(client);
      room.lastActive = Date.now();
      room.broadcast({ type: "leave", id: client.peer.id });
    });
  }

  private allowed(client: Client, room: Room, op: Op): boolean {
    // You can only create or extend strokes under your own id prefix,
    // so nobody can draw into someone else's stroke.
    if (op.t !== "erase" && !op.id.startsWith(client.peer.id + "-")) return false;
    if (op.t === "begin" && room.board.strokes.size >= LIMITS.strokesPerRoom) return false;
    return true;
  }
}
