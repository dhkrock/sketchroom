import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Board, type Op, type Tool } from "../../shared/board";
import { PALETTE, SIZES, makeId, type Peer, type ServerMsg } from "../../shared/protocol";
import { randomId, randomName, randomRoom } from "./names";
import { connect, type Status, type Transport } from "./transport";
import { drawBoard, drawCursors, drawStroke, screenToWorld, type Camera, type RemoteCursor } from "./view";

type Mode = Tool | "eraser";

const FLUSH_MS = 40;
const FLUSH_POINTS = 24;

function roomFromHash(): string {
  const h = location.hash.slice(1).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);
  if (h) return h;
  const r = randomRoom();
  history.replaceState(null, "", `#${r}`);
  return r;
}

// Storage can be switched off (blocked cookies, some private modes); then every
// read or write throws. The board still works, it just forgets your name.
function storage(kind: "local" | "session"): Storage | null {
  try { return kind === "local" ? localStorage : sessionStorage; } catch { return null; }
}
function remember(kind: "local" | "session", key: string, value: string) {
  try { storage(kind)?.setItem(key, value); } catch { /* full or blocked */ }
}
function stored(key: string, make: () => string, kind: "local" | "session" = "local"): string {
  let v: string | null = null;
  try { v = storage(kind)?.getItem(key) ?? null; } catch { /* blocked */ }
  if (!v) { v = make(); remember(kind, key, v); }
  return v;
}

export function App() {
  const room = useMemo(roomFromHash, []);
  // another room's link pasted into the address bar only changes the hash: start over in that room
  useEffect(() => {
    const go = () => {
      const next = location.hash.slice(1).toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);
      if (next && next !== room) location.reload();
    };
    addEventListener("hashchange", go);
    return () => removeEventListener("hashchange", go);
  }, [room]);
  const clientId = useMemo(() => stored("sketchroom.id", randomId, "session"), []);
  const myColor = useMemo(() => stored("sketchroom.color", () => PALETTE[1 + Math.floor(Math.random() * 4)]), []);

  const [name, setName] = useState(() => stored("sketchroom.name", randomName));
  const [mode, setMode] = useState<Mode>("pen");
  const [color, setColor] = useState(PALETTE[0]);
  const [sizeIdx, setSizeIdx] = useState(1);
  const [status, setStatus] = useState<Status>("connecting");
  const [peers, setPeers] = useState<Map<string, Peer>>(new Map());
  const [confirmClear, setConfirmClear] = useState(false);
  const [note, setNote] = useState("");
  const [alert, setAlert] = useState(""); // something worth acting on; stays until dismissed
  const [banner, setBanner] = useState<Status | null>(null); // which status the bottom banner is showing
  const [zoomPct, setZoomPct] = useState(100);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const board = useRef(new Board()).current;
  const transport = useRef<Transport | null>(null);
  const me = useRef(clientId); // the server may hand us a different id
  const counter = useRef(0);
  const cam = useRef<Camera>({ x: -40, y: -40, zoom: 1 });
  const cursors = useRef(new Map<string, RemoteCursor>());
  const dirty = useRef(true);
  const mine = useRef<string[]>([]); // my strokes, oldest first, for undo
  const redo = useRef<Array<{ color: string; size: number; tool: Tool; points: number[] }>>([]);
  const live = useRef<{ id: string; seq: number; pending: number[]; last: number; color: string; size: number; tool: Tool } | null>(null);
  const nameRef = useRef(name);
  nameRef.current = name;
  const statusRef = useRef<Status>("connecting");
  const boot = useRef<string | null>(null); // which run of the server we last saw
  const wasOnline = useRef(false);
  const leftOnline = useRef(0); // when we last stopped being live
  const peersRef = useRef(peers);
  peersRef.current = peers;
  const settings = useRef({ mode, color, size: SIZES[sizeIdx] });
  settings.current = { mode, color, size: SIZES[sizeIdx] };

  // ---------- networking ----------
  const send = useCallback((op: Op) => {
    board.apply(op);
    dirty.current = true;
    transport.current?.send({ type: "op", op });
  }, [board]);

  useEffect(() => {
    const onMessage = (msg: ServerMsg) => {
      switch (msg.type) {
        case "welcome": {
          const before = me.current;
          me.current = msg.you;
          if (msg.you !== clientId) remember("session", "sketchroom.id", msg.you);
          board.load(msg.snapshot);
          // Push everything we have back up. After a reconnect the server may be
          // missing strokes we drew while offline; for ops it already has this
          // is a no-op, because applying an op twice changes nothing.
          const snap = board.snapshot();
          if (snap.erased.length) transport.current?.send({ type: "op", op: { t: "erase", ids: snap.erased } });
          const onServer = new Set(msg.snapshot.strokes.map((s) => s.id));
          for (const s of snap.strokes) {
            let id = s.id;
            if (!id.startsWith(me.current + "-")) {
              // Drawn under an id the server gave someone else, or one it no
              // longer recognises as ours (it handed us a fresh id because the
              // old connection hadn't timed out yet). Re-file it under our id.
              if (before === me.current || !id.startsWith(before + "-") || onServer.has(id)) continue;
              id = makeId(me.current, Date.now() * 10 + (counter.current++ % 10));
              board.apply({ t: "erase", ids: [s.id] });
              board.apply({ t: "begin", id, color: s.color, size: s.size, tool: s.tool });
              s.chunks.forEach((pts, seq) => pts && board.apply({ t: "points", id, seq, pts }));
              const total = s.total ?? s.chunks.length;
              board.apply({ t: "end", id, chunks: total });
              mine.current = mine.current.map((m) => (m === s.id ? id : m));
              if (live.current?.id === s.id) live.current = null;
              s.total = total;
            }
            transport.current?.send({ type: "op", op: { t: "begin", id, color: s.color, size: s.size, tool: s.tool } });
            s.chunks.forEach((pts, seq) => pts && transport.current?.send({ type: "op", op: { t: "points", id, seq, pts } }));
            if (s.total !== null) transport.current?.send({ type: "op", op: { t: "end", id, chunks: s.total } });
          }
          // A different boot id means the server started over with empty boards
          // (free hosting puts it to sleep when nobody's drawing). Everyone still
          // connected sends their strokes back up; strokes by anyone who isn't
          // are only on the screens of people who had them.
          if (msg.boot) {
            if (boot.current && boot.current !== msg.boot) {
              const connected = new Set([me.current, before, ...msg.peers.map((p) => p.id)]);
              let stranded = 0;
              for (const id of board.strokes.keys()) {
                if (!onServer.has(id) && !connected.has(id.slice(0, id.lastIndexOf("-")))) stranded++;
              }
              if (stranded) {
                alertRef.current(
                  `The server restarted and its copy of the board was wiped. Your drawing has been sent back, but ` +
                  (stranded === 1 ? "1 stroke by someone who isn't connected right now is" : `${stranded.toLocaleString()} strokes by people who aren't connected right now are`) +
                  " only on your screen until they come back. Save a .png to keep a copy.",
                );
              }
            }
            boot.current = msg.boot;
          }
          // The server's list is the whole truth; anyone who left while we were
          // away is gone. Tab-to-tab mode only ever learns about people one by one.
          setPeers((prev) => {
            const next = statusRef.current !== "online" ? new Map(prev) : new Map<string, Peer>();
            for (const p of msg.peers) next.set(p.id, p);
            return next;
          });
          dirty.current = true;
          return;
        }
        case "op":
          board.apply(msg.op);
          dirty.current = true;
          return;
        case "peer":
          setPeers((prev) => {
            const next = new Map(prev);
            const old = next.get(msg.peer.id);
            next.set(msg.peer.id, { ...msg.peer, color: msg.peer.color || old?.color || "#f4efe2" });
            return next;
          });
          return;
        case "leave":
          setPeers((prev) => {
            const next = new Map(prev);
            next.delete(msg.id);
            return next;
          });
          cursors.current.delete(msg.id);
          dirty.current = true;
          return;
        case "cursor": {
          const p = peersRef.current.get(msg.id);
          cursors.current.set(msg.id, {
            name: p?.name ?? "", color: p?.color ?? "#f4efe2", x: msg.x, y: msg.y, seen: performance.now(),
          });
          dirty.current = true;
          return;
        }
        case "error":
          console.warn("server:", msg.message); // "full" also closes the socket, and the banner says so
      }
    };
    transport.current = connect(
      // read fresh on every (re)connect, so a rename or a new id isn't lost
      () => ({ type: "hello", room, name: nameRef.current, color: myColor, clientId: me.current }),
      {
        message: onMessage,
        status: (st) => {
          const prev = statusRef.current;
          if (st === prev) return;
          statusRef.current = st;
          setStatus(st);
          if (prev === "online") leftOnline.current = Date.now();
          if (st !== "online") return;
          if (!wasOnline.current) {
            // only worth saying if we'd told them we were waiting
            if (prev !== "connecting") flashRef.current("The server's awake and you're live: anyone with the link sees this board now.");
          } else if (Date.now() - leftOnline.current > 3000) {
            flashRef.current("Back online. Anything you drew meanwhile has been sent.");
          }
          wasOnline.current = true;
        },
      },
      () => board.snapshot(),
    );
    return () => transport.current?.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);

  // keep cursor labels in sync with the peer list
  useEffect(() => {
    for (const [id, c] of cursors.current) {
      const p = peers.get(id);
      if (p) { c.name = p.name; c.color = p.color; }
    }
    dirty.current = true;
  }, [peers]);

  useEffect(() => {
    remember("local", "sketchroom.name", name);
    const t = setTimeout(() => transport.current?.send({ type: "rename", name }), 400);
    return () => clearTimeout(t);
  }, [name]);

  // ---------- drawing ----------
  const flush = useCallback((final: boolean) => {
    const s = live.current;
    if (!s) return;
    if (s.pending.length) {
      send({ t: "points", id: s.id, seq: s.seq++, pts: s.pending });
      s.pending = [];
      s.last = performance.now();
    }
    if (final) {
      send({ t: "end", id: s.id, chunks: s.seq });
      mine.current.push(s.id);
      redo.current = [];
      live.current = null;
    }
  }, [send]);

  const startStroke = useCallback((x: number, y: number) => {
    const { color, size, mode } = settings.current;
    const tool: Tool = mode === "marker" ? "marker" : "pen";
    const id = makeId(me.current, Date.now() * 10 + (counter.current++ % 10));
    send({ t: "begin", id, color, size, tool });
    live.current = { id, seq: 0, pending: [round(x), round(y)], last: performance.now(), color, size, tool };
    dirty.current = true;
  }, [send]);

  const extendStroke = useCallback((x: number, y: number) => {
    const s = live.current;
    if (!s) return;
    const n = s.pending.length;
    // skip points closer than half a pixel apart
    const lx = n ? s.pending[n - 2] : NaN, ly = n ? s.pending[n - 1] : NaN;
    if (n && Math.hypot(x - lx, y - ly) < 0.5 / cam.current.zoom) return;
    s.pending.push(round(x), round(y));
    if (s.pending.length >= FLUSH_POINTS * 2 || performance.now() - s.last > FLUSH_MS) flush(false);
    dirty.current = true;
  }, [flush]);

  const eraseAt = useCallback((x: number, y: number) => {
    const ids = board.hitTest(x, y, 8 / cam.current.zoom);
    if (ids.length) send({ t: "erase", ids });
  }, [board, send]);

  const undo = useCallback(() => {
    while (mine.current.length) {
      const id = mine.current.pop()!;
      const s = board.strokes.get(id);
      if (!s) continue; // someone already erased it
      redo.current.push({ color: s.color, size: s.size, tool: s.tool, points: [...s.points] });
      send({ t: "erase", ids: [id] });
      return;
    }
  }, [board, send]);

  const redoLast = useCallback(() => {
    const r = redo.current.pop();
    if (!r) return;
    // erased ids stay erased, so a redo is a fresh copy under a new id
    const id = makeId(me.current, Date.now() * 10 + (counter.current++ % 10));
    send({ t: "begin", id, color: r.color, size: r.size, tool: r.tool });
    for (let i = 0, seq = 0; i < r.points.length; i += 400, seq++) {
      send({ t: "points", id, seq, pts: r.points.slice(i, i + 400) });
    }
    send({ t: "end", id, chunks: Math.ceil(r.points.length / 400) });
    mine.current.push(id);
  }, [send]);

  const clearBoard = useCallback(() => {
    if (!confirmClear) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    setConfirmClear(false);
    const ids = [...board.strokes.keys()];
    for (let i = 0; i < ids.length; i += 1000) send({ t: "erase", ids: ids.slice(i, i + 1000) });
  }, [board, confirmClear, send]);

  const exportPng = useCallback(() => {
    if (board.strokes.size === 0) { flash("Nothing to export yet."); return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of board.strokes.values()) {
      x0 = Math.min(x0, s.bounds.x0 - s.size * 2); y0 = Math.min(y0, s.bounds.y0 - s.size * 2);
      x1 = Math.max(x1, s.bounds.x1 + s.size * 2); y1 = Math.max(y1, s.bounds.y1 + s.size * 2);
    }
    const pad = 40, scale = 2;
    const w = Math.min(8000, (x1 - x0 + pad * 2) * scale), h = Math.min(8000, (y1 - y0 + pad * 2) * scale);
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d")!;
    drawBoard(g, board, { x: x0 - pad, y: y0 - pad, zoom: 1 }, w / scale, h / scale, scale);
    c.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `sketchroom-${room}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  }, [board, room]);

  const noteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flash = (text: string) => {
    setNote(text);
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(""), Math.max(2200, text.length * 60)); // time to read it
  };
  const flashRef = useRef(flash);
  flashRef.current = flash;
  const alertRef = useRef(setAlert);

  // Status banners. A short drop shouldn't flash one up, so "offline" waits a few
  // seconds; a closed banner stays closed until the status changes.
  useEffect(() => {
    setBanner(null);
    const t = setTimeout(() => setBanner(status), status === "offline" ? 3000 : 0);
    return () => clearTimeout(t);
  }, [status]);

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      flash("Invite link copied.");
    } catch {
      flash("Copy the address bar to invite people.");
    }
  };

  // ---------- pointer input ----------
  useEffect(() => {
    const canvas = canvasRef.current!;
    const pointers = new Map<number, { x: number; y: number }>();
    let panning = false;
    let spaceDown = false;
    let pinch: { dist: number; cx: number; cy: number } | null = null;
    let lastCursor = 0;
    let trailing: ReturnType<typeof setTimeout> | undefined;

    const local = (e: PointerEvent | WheelEvent) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    const zoomAt = (sx: number, sy: number, factor: number) => {
      const c = cam.current;
      const z = Math.min(4, Math.max(0.2, c.zoom * factor));
      const w = screenToWorld(c, sx, sy);
      c.zoom = z;
      c.x = w.x - sx / z;
      c.y = w.y - sy / z;
      setZoomPct(Math.round(z * 100));
      dirty.current = true;
    };

    const down = (e: PointerEvent) => {
      canvas.setPointerCapture(e.pointerId);
      const p = local(e);
      pointers.set(e.pointerId, p);
      if (pointers.size === 2) {
        // second finger: stop drawing, start pinch-pan
        if (live.current) flush(true);
        const [a, b] = [...pointers.values()];
        pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
        return;
      }
      if (e.button === 1 || e.button === 2 || spaceDown) {
        panning = true;
        canvas.style.cursor = "grabbing";
        return;
      }
      const w = screenToWorld(cam.current, p.x, p.y);
      if (settings.current.mode === "eraser") eraseAt(w.x, w.y);
      else startStroke(w.x, w.y);
    };

    const move = (e: PointerEvent) => {
      const p = local(e);
      const prev = pointers.get(e.pointerId);
      const w = screenToWorld(cam.current, p.x, p.y);

      // throttle cursor updates to ~30/s, but always send the final position
      const now = performance.now();
      clearTimeout(trailing);
      const sendCursor = () => {
        lastCursor = performance.now();
        transport.current?.send({ type: "cursor", x: round(w.x), y: round(w.y) });
      };
      if (now - lastCursor > 33) sendCursor();
      else trailing = setTimeout(sendCursor, 40);

      if (!prev) return;
      pointers.set(e.pointerId, p);

      if (pinch && pointers.size >= 2) {
        const [a, b] = [...pointers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
        cam.current.x -= (cx - pinch.cx) / cam.current.zoom;
        cam.current.y -= (cy - pinch.cy) / cam.current.zoom;
        zoomAt(cx, cy, dist / pinch.dist);
        pinch = { dist, cx, cy };
        return;
      }
      if (panning) {
        cam.current.x -= (p.x - prev.x) / cam.current.zoom;
        cam.current.y -= (p.y - prev.y) / cam.current.zoom;
        dirty.current = true;
        return;
      }
      if (settings.current.mode === "eraser") {
        eraseAt(w.x, w.y);
        return;
      }
      // use coalesced events for smoother lines on fast strokes
      const events = e.getCoalescedEvents?.() ?? [e];
      for (const ce of events.length ? events : [e]) {
        const cp = local(ce);
        const cw = screenToWorld(cam.current, cp.x, cp.y);
        extendStroke(cw.x, cw.y);
      }
    };

    const up = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (panning && pointers.size === 0) {
        panning = false;
        canvas.style.cursor = "";
      }
      if (live.current && pointers.size === 0) flush(true);
    };

    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = local(e);
      if (e.ctrlKey || e.metaKey || !e.shiftKey) zoomAt(p.x, p.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
      else {
        cam.current.x += e.deltaY / cam.current.zoom;
        dirty.current = true;
      }
    };

    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === "INPUT") return;
      const k = e.key.toLowerCase();
      if (k === " ") { spaceDown = e.type === "keydown"; canvas.style.cursor = spaceDown ? "grab" : ""; e.preventDefault(); return; }
      if (e.type !== "keydown") return;
      if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); if (e.shiftKey) redoLast(); else undo(); return; }
      if ((e.ctrlKey || e.metaKey) && k === "y") { e.preventDefault(); redoLast(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (k === "p") setMode("pen");
      else if (k === "m") setMode("marker");
      else if (k === "e") setMode("eraser");
      else if (k === "0") { cam.current = { x: -40, y: -40, zoom: 1 }; setZoomPct(100); dirty.current = true; }
      else if (/^[1-6]$/.test(k)) setColor(PALETTE[Number(k) - 1]);
      else if (k === "[") setSizeIdx((i) => Math.max(0, i - 1));
      else if (k === "]") setSizeIdx((i) => Math.min(SIZES.length - 1, i + 1));
    };

    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);
    canvas.addEventListener("wheel", wheel, { passive: false });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", key);
    return () => {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", up);
      canvas.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", key);
      window.removeEventListener("keyup", key);
    };
  }, [eraseAt, extendStroke, flush, redoLast, startStroke, undo]);

  // ---------- render loop ----------
  useEffect(() => {
    const canvas = canvasRef.current!;
    const g = canvas.getContext("2d")!;
    let raf = 0;
    let lastVersion = -1;
    let size = { w: 0, h: 0, dpr: 1 };

    const resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      size = { w: r.width, h: r.height, dpr };
      canvas.width = Math.round(r.width * dpr);
      canvas.height = Math.round(r.height * dpr);
      dirty.current = true;
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    resize();

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      // flush slow strokes even if the pointer stopped moving
      if (live.current && live.current.pending.length && now - live.current.last > FLUSH_MS) flush(false);
      const fading = [...cursors.current.values()].some((c) => now - c.seen < 8200);
      if (!dirty.current && board.version === lastVersion && !fading) return;
      dirty.current = false;
      lastVersion = board.version;
      const c = cam.current;
      drawBoard(g, board, c, size.w, size.h, size.dpr);
      const s = live.current;
      if (s && s.pending.length) {
        // the bit of the current stroke that hasn't been flushed yet
        const committed = board.strokes.get(s.id)?.points ?? [];
        const tail = committed.slice(-2).concat(s.pending);
        drawStroke(g, { points: tail, color: s.color, size: s.size, tool: s.tool });
      }
      drawCursors(g, cursors.current.values(), c, size.dpr, now);
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [board, flush]);

  // ---------- UI ----------
  const people = [...peers.values()];
  const statusText: Record<Status, string> = {
    connecting: "connecting…",
    waking: "waking the server…",
    online: "live",
    offline: "reconnecting… (keep drawing, it'll sync)",
    unreachable: "server not answering, still trying",
    paused: "paused while you're away",
    full: "server full, tabs only",
    local: "tab-to-tab mode",
  };
  const repo = <a href="https://github.com/dhkrock/sketchroom">repo</a>;
  const banners: Partial<Record<Status, ReactNode>> = {
    waking: <>
      Waking up the sync server. It sleeps when nobody's drawing and takes about a minute to start. Go ahead
      and draw: other tabs in this browser see it now, and everyone will once the server's up.
    </>,
    unreachable: <>
      The sync server still isn't answering, so for now this room only syncs between tabs in this browser.
      It keeps trying in the background, and what you draw is sent as soon as it answers.
    </>,
    offline: <>
      Lost the connection to the sync server. Keep drawing; it'll be sent when the connection's back. If the
      server fell asleep, waking it takes about a minute.
    </>,
    paused: wasOnline.current ? <>
      Disconnected while you were away, and not reconnecting until you're back so the server can sleep. Move
      the mouse or press a key to reconnect.
    </> : <>
      Stopped waiting for the sync server while you were away. Move the mouse or press a key to try again.
    </>,
    full: <>
      The sync server is full right now, so this room only syncs between tabs in this browser. It'll try
      again every minute.
    </>,
    local: <>
      There's no sync server behind this copy of the page, so this room only syncs between tabs in
      this browser. Open the same link in a second tab to see it. For drawing across devices, run the
      server from the {repo}.
    </>,
  };

  return (
    <div className="shell">
      <aside className="tray" aria-label="Tools">
        <div className="brand">
          sketch<br />room
        </div>

        <fieldset>
          <legend>tool</legend>
          {(["pen", "marker", "eraser"] as Mode[]).map((m) => (
            <button key={m} className={`tool ${mode === m ? "on" : ""}`} onClick={() => setMode(m)} title={`${m} (${m[0].toUpperCase()})`}>
              {m}
            </button>
          ))}
        </fieldset>

        <fieldset>
          <legend>ink</legend>
          <div className="swatches">
            {PALETTE.map((c, i) => (
              <button
                key={c}
                className={`swatch ${color === c ? "on" : ""}`}
                style={{ background: c }}
                onClick={() => { setColor(c); if (mode === "eraser") setMode("pen"); }}
                title={`color ${i + 1}`}
                aria-label={`color ${i + 1}`}
              />
            ))}
          </div>
        </fieldset>

        <fieldset>
          <legend>nib</legend>
          <div className="sizes">
            {SIZES.map((s, i) => (
              <button key={s} className={`size ${sizeIdx === i ? "on" : ""}`} onClick={() => setSizeIdx(i)} aria-label={`size ${s}`}>
                <span style={{ width: Math.max(3, s), height: Math.max(3, s) }} />
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="actions">
          <legend>board</legend>
          <button onClick={undo} title="Ctrl+Z">undo</button>
          <button onClick={redoLast} title="Ctrl+Shift+Z">redo</button>
          <button onClick={exportPng}>save .png</button>
          <button className={confirmClear ? "danger" : ""} onClick={clearBoard}>
            {confirmClear ? "really clear?" : "clear"}
          </button>
        </fieldset>

        <p className="tiny">
          scroll to zoom ({zoomPct}%) · space-drag or right-drag to pan · 0 resets
        </p>
        {status === "online" && (
          <p className="tiny">the server keeps boards in memory, so a restart wipes its copy: save a .png to keep one</p>
        )}
      </aside>

      <main className="desk">
        <canvas ref={canvasRef} className={`board mode-${mode}`} />

        <header className="topline">
          <div className="room">
            <span className="label">room</span> <strong>{room}</strong>
            <button className="link" onClick={copyInvite}>copy invite link</button>
            <span className={`dot ${status}`} /> <span className="status">{statusText[status]}</span>
          </div>
          <div className="people">
            <label className="me" style={{ borderColor: myColor }}>
              <span className="label">you</span>
              <input value={name} onChange={(e) => setName(e.target.value.slice(0, 24))} aria-label="Your name" />
            </label>
            {people.map((p) => (
              <span key={p.id} className="person" style={{ borderColor: p.color }}>{p.name}</span>
            ))}
          </div>
        </header>

        <div className="notices" role="status" aria-live="polite">
          {note && <p className="note">{note}</p>}
          {alert && (
            <p className="banner alert">
              {alert}
              <span className="banner-actions">
                <button className="link" onClick={exportPng}>save .png</button>
                <button className="close" onClick={() => setAlert("")} aria-label="Close this notice">×</button>
              </span>
            </p>
          )}
          {banner === status && banners[status] && (
            <p className="banner">
              {banners[status]}
              <button className="close" onClick={() => setBanner(null)} aria-label="Close this notice">×</button>
            </p>
          )}
        </div>
      </main>
    </div>
  );
}

function round(n: number) {
  return Math.round(n * 10) / 10;
}
