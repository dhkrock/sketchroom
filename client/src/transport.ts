// Two ways to sync a room:
//  - "server": a WebSocket to the Node relay (works across devices)
//  - "local":  a BroadcastChannel between tabs of this browser, for when the
//              page is hosted somewhere static with no server behind it
// Both deliver the same ServerMsg shapes, so the app doesn't care which.
import type { Snapshot } from "../../shared/board";
import type { ClientMsg, Peer, ServerMsg } from "../../shared/protocol";

/**
 * connecting:  first try at the server
 * waking:      the server didn't answer straight away (free hosting sleeps when idle);
 *              tabs sync with each other meanwhile, and we keep trying
 * online:      live through the server
 * offline:     was live, lost it, reconnecting
 * unreachable: a server is set up but hasn't answered for minutes; still trying
 * paused:      not trying while nobody's at this tab, so an idle server can sleep;
 *              any key, click or mouse move here starts again
 * full:        the server turned us away (too many rooms); trying again now and then
 * local:       no server for this copy of the page; tab-to-tab only
 */
export type Status = "connecting" | "waking" | "online" | "offline" | "unreachable" | "paused" | "full" | "local";

export interface Transport {
  send(msg: ClientMsg): void;
  close(): void;
}

export interface TransportEvents {
  message(msg: ServerMsg): void;
  status(s: Status): void;
}

/**
 * Where the sync server is. `configured` is false only for the guess made on a
 * static host (GitHub Pages), where there's nothing to keep waiting for.
 */
export function wsUrl(): { url: string; configured: boolean } {
  const param = new URLSearchParams(location.search).get("server");
  if (param) return { url: param, configured: true };
  const env = import.meta.env.VITE_WS_URL as string | undefined;
  if (env) return { url: env, configured: true };
  return {
    url: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
    configured: !location.hostname.endsWith("github.io"),
  };
}

const FIRST_WAIT = 2_500; // then start drawing tab-to-tab while the server wakes
const HUNG = 45_000; // an attempt still connecting after this is dropped and tried again
const GIVE_UP_SAYING = 3 * 60_000; // after this, say the server isn't answering (but keep trying)
const AWAY = 10 * 60_000; // no input for this long and nobody's here: stop knocking
const FULL_WAIT = 60_000;
export const TRY_AGAIN_LATER = 1013; // close code the server uses when it's full

/** Try the server; while it doesn't answer, sync between tabs and keep trying. */
export function connect(hello: () => Extract<ClientMsg, { type: "hello" }>, ev: TransportEvents, snapshot: () => Snapshot): Transport {
  const server = wsUrl();
  let current: Transport | null = null; // where sends go right now
  let local: LocalTransport | null = null;
  let everOnline = false;
  let closed = false;
  let attempt = 0;
  let waitingSince = 0;
  let trying = false; // an attempt is open or connecting
  let timer: ReturnType<typeof setTimeout> | undefined;
  let parked = false;
  let lastInput = Date.now();

  const goLocal = (status: Status) => {
    if (!local) {
      local = new LocalTransport(hello(), ev, snapshot);
      current = local;
      waitingSince = Date.now();
    }
    ev.status(status);
  };

  // Every reconnect wakes a sleeping server, and free hosting has a monthly
  // allowance of awake hours, so a tab left open overnight shouldn't keep it up.
  const here = () => document.visibilityState !== "hidden" && Date.now() - lastInput < AWAY;

  const retry = (wait = Math.min(10_000, 500 * 2 ** attempt++)) => {
    // 0.5 s, 1 s, 2 s ... capped at 10 s
    if (closed) return;
    if (!here()) {
      parked = true;
      return ev.status("paused");
    }
    clearTimeout(timer);
    timer = setTimeout(open, wait);
  };

  // someone's here again: try now instead of waiting out the backoff
  const nudge = () => {
    lastInput = Date.now();
    if (closed || trying || !parked && !timer) return;
    if (document.visibilityState === "hidden") return;
    clearTimeout(timer);
    timer = undefined;
    attempt = 0;
    if (parked) {
      parked = false;
      waitingSince = Date.now();
      ev.status(everOnline ? "offline" : local ? "waking" : "connecting");
    }
    open();
  };
  const seen = () => { lastInput = Date.now(); if (parked) nudge(); };
  const onVisible = () => { if (document.visibilityState === "visible") nudge(); };
  const INPUT = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
  for (const t of INPUT) addEventListener(t, seen, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onVisible);
  addEventListener("online", nudge); // the network came back

  const open = () => {
    timer = undefined;
    if (closed) return;
    if (!local && !everOnline) ev.status("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(server.url);
    } catch {
      return goLocal("local");
    }
    trying = true;
    const wsTransport: Transport = {
      send: (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m)),
      close: () => ws.close(),
    };
    // Until it opens, sends go to the other tabs if we're syncing with them,
    // or nowhere (the welcome handler re-sends everything once we're in).
    if (!local) current = wsTransport;

    const slow = !everOnline && !local
      ? setTimeout(() => {
          if (!server.configured) ws.close(); // nothing will ever answer here
          else goLocal("waking"); // keep this attempt going: it may be the one that wakes the server
        }, FIRST_WAIT)
      : undefined;
    const hung = setTimeout(() => { if (ws.readyState === WebSocket.CONNECTING) ws.close(); }, HUNG);

    ws.onopen = () => {
      clearTimeout(slow);
      clearTimeout(hung);
      if (closed) return ws.close();
      if (local) { local.close(); local = null; }
      everOnline = true;
      attempt = 0;
      current = wsTransport;
      ws.send(JSON.stringify(hello()));
      ev.status("online");
    };
    ws.onmessage = (e) => ev.message(JSON.parse(e.data));
    ws.onclose = (e) => {
      clearTimeout(slow);
      clearTimeout(hung);
      trying = false;
      if (closed) return;
      if (e.code === TRY_AGAIN_LATER) {
        if (!everOnline && !local) goLocal("full");
        else ev.status("full");
        return retry(FULL_WAIT);
      }
      if (everOnline) {
        ev.status("offline");
        return retry();
      }
      if (!server.configured) return goLocal("local");
      goLocal(Date.now() - waitingSince > GIVE_UP_SAYING ? "unreachable" : "waking");
      retry();
    };
  };
  open();

  return {
    send: (m) => current?.send(m),
    close: () => {
      closed = true;
      clearTimeout(timer);
      for (const t of INPUT) removeEventListener(t, seen, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
      removeEventListener("online", nudge);
      current?.close();
      local?.close();
    },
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
  private closed = false;

  constructor(hello: Extract<ClientMsg, { type: "hello" }>, private ev: TransportEvents, private snapshot: () => Snapshot) {
    this.me = { id: hello.clientId, name: hello.name, color: hello.color };
    this.ch = new BroadcastChannel(`sketchroom:${hello.room}`);
    this.ch.onmessage = (e: MessageEvent<LocalMsg>) => this.receive(e.data);
    // Pretend to be welcomed by an empty server, then ask other tabs for theirs.
    ev.message({ type: "welcome", you: this.me.id, snapshot: { strokes: [], erased: [] }, peers: [] });
    this.post({ kind: "join", peer: this.me });
    addEventListener("pagehide", () => this.post({ kind: "bye", id: this.me.id }));
  }

  private post(m: LocalMsg) {
    if (!this.closed) this.ch.postMessage(m); // a closed channel throws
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
    if (this.closed) return;
    this.post({ kind: "bye", id: this.me.id });
    this.closed = true;
    this.ch.close();
  }
}
