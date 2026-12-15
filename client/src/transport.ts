// Two ways to sync a room:
//  - "server": a WebSocket to the Node relay (works across devices)
//  - "local":  a BroadcastChannel between tabs of this browser, for when the
//              page is hosted somewhere static with no server behind it
// Both deliver the same ServerMsg shapes, so the app doesn't care which.
import type { Snapshot } from "../../shared/board";
import type { ClientMsg, Peer, ServerMsg } from "../../shared/protocol";

export type Status = "connecting" | "online" | "offline" | "local";

export interface Transport {
  send(msg: ClientMsg): void;
  close(): void;
}

export interface TransportEvents {
  message(msg: ServerMsg): void;
  status(s: Status): void;
}

export function wsUrl(): string | null {
  const param = new URLSearchParams(location.search).get("server");
  if (param) return param;
  const env = import.meta.env.VITE_WS_URL as string | undefined;
  if (env) return env;
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}

/** Try the server first; if it never answers, fall back to tab-to-tab sync. */
export function connect(hello: () => Extract<ClientMsg, { type: "hello" }>, ev: TransportEvents, snapshot: () => Snapshot): Transport {
  const url = wsUrl();
  let current: Transport | null = null;
  let everOnline = false;
  let closed = false;
  let attempt = 0;

  const fallBack = () => {
    if (closed || current instanceof LocalTransport) return;
    current?.close();
    current = new LocalTransport(hello(), ev, snapshot);
  };

  const open = () => {
    if (closed || !url) return fallBack();
    ev.status("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      return fallBack();
    }
    const giveUp = setTimeout(() => {
      if (!everOnline) { ws.close(); fallBack(); }
    }, 2500);
    ws.onopen = () => {
      clearTimeout(giveUp);
      everOnline = true;
      attempt = 0;
      ws.send(JSON.stringify(hello()));
      ev.status("online");
    };
    ws.onmessage = (e) => ev.message(JSON.parse(e.data));
    ws.onclose = () => {
      clearTimeout(giveUp);
      if (closed) return;
      if (!everOnline) return fallBack();
      ev.status("offline");
      // back off: 0.5s, 1s, 2s ... capped at 10s
      const wait = Math.min(10_000, 500 * 2 ** attempt++);
      setTimeout(open, wait);
    };
    current = {
      send: (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m)),
      close: () => ws.close(),
    };
  };
  open();

  return {
    send: (m) => current?.send(m),
    close: () => { closed = true; current?.close(); },
  };
}

type LocalMsg =
  | { kind: "join"; peer: Peer }
  | { kind: "here"; peer: Peer; to: string; snapshot: Snapshot }
  | { kind: "msg"; from: string; msg: ClientMsg }
  | { kind: "bye"; id: string };

class LocalTransport implements Transport {
  private ch: BroadcastChannel;
  private me: Peer;

  constructor(hello: Extract<ClientMsg, { type: "hello" }>, private ev: TransportEvents, private snapshot: () => Snapshot) {
    this.me = { id: hello.clientId, name: hello.name, color: hello.color };
    this.ch = new BroadcastChannel(`sketchroom:${hello.room}`);
    this.ch.onmessage = (e: MessageEvent<LocalMsg>) => this.receive(e.data);
    ev.status("local");
    // Pretend to be welcomed by an empty server, then ask other tabs for theirs.
    ev.message({ type: "welcome", you: this.me.id, snapshot: { strokes: [], erased: [] }, peers: [] });
    this.post({ kind: "join", peer: this.me });
    addEventListener("pagehide", () => this.post({ kind: "bye", id: this.me.id }));
  }

  private post(m: LocalMsg) {
    this.ch.postMessage(m);
  }

  private receive(m: LocalMsg) {
    switch (m.kind) {
      case "join":
        this.ev.message({ type: "peer", peer: m.peer });
        this.post({ kind: "here", peer: this.me, to: m.peer.id, snapshot: this.snapshot() });
        return;
      case "here":
        if (m.to !== this.me.id) return;
        this.ev.message({ type: "peer", peer: m.peer });
        this.ev.message({ type: "welcome", you: this.me.id, snapshot: m.snapshot, peers: [] });
        return;
      case "bye":
        this.ev.message({ type: "leave", id: m.id });
        return;
      case "msg": {
        const msg = m.msg;
        if (msg.type === "op") this.ev.message({ type: "op", op: msg.op, from: m.from });
        else if (msg.type === "cursor") this.ev.message({ type: "cursor", id: m.from, x: msg.x, y: msg.y });
        else if (msg.type === "rename") this.ev.message({ type: "peer", peer: { id: m.from, name: msg.name, color: "" } }); // app keeps the known color
        return;
      }
    }
  }

  send(msg: ClientMsg) {
    if (msg.type === "rename") this.me.name = msg.name;
    this.post({ kind: "msg", from: this.me.id, msg });
  }

  close() {
    this.post({ kind: "bye", id: this.me.id });
    this.ch.close();
  }
}
