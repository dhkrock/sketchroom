import type { Op, Snapshot } from "./board";

export interface Peer {
  id: string;
  name: string;
  color: string;
}

export type ClientMsg =
  | { type: "hello"; room: string; name: string; color: string; clientId: string }
  | { type: "op"; op: Op }
  | { type: "cursor"; x: number; y: number }
  | { type: "rename"; name: string };

export type ServerMsg =
  // boot changes whenever the server process starts over (and its boards with it)
  | { type: "welcome"; you: string; snapshot: Snapshot; peers: Peer[]; boot?: string }
  | { type: "op"; op: Op; from: string }
  | { type: "peer"; peer: Peer }
  | { type: "cursor"; id: string; x: number; y: number }
  | { type: "leave"; id: string }
  | { type: "error"; message: string };

export const PALETTE = ["#f4efe2", "#f2d14b", "#f07c5a", "#8cc9e8", "#b4d67a", "#1d1d1b"];
export const SIZES = [2, 5, 12];
export const LIMITS = {
  pointsPerChunk: 400,
  chunksPerStroke: 2000,
  strokesPerRoom: 6000,
  idsPerErase: 2000,
  nameLength: 24,
  roomLength: 40,
  coord: 1e6,
};

const ID = /^[A-Za-z0-9_-]{1,40}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const num = (v: unknown, lim = LIMITS.coord): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= lim;

/** Server-side validation. Anything from a socket is untrusted. Returns null if invalid. */
export function parseOp(v: unknown): Op | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  switch (o.t) {
    case "begin":
      if (typeof o.id !== "string" || !ID.test(o.id)) return null;
      if (typeof o.color !== "string" || !COLOR.test(o.color)) return null;
      if (!num(o.size, 64) || (o.size as number) <= 0) return null;
      if (o.tool !== "pen" && o.tool !== "marker") return null;
      return { t: "begin", id: o.id, color: o.color, size: o.size as number, tool: o.tool };
    case "points": {
      if (typeof o.id !== "string" || !ID.test(o.id)) return null;
      if (!Number.isInteger(o.seq) || (o.seq as number) < 0 || (o.seq as number) >= LIMITS.chunksPerStroke) return null;
      if (!Array.isArray(o.pts) || o.pts.length % 2 !== 0 || o.pts.length > LIMITS.pointsPerChunk * 2) return null;
      if (!o.pts.every((p) => num(p))) return null;
      return { t: "points", id: o.id, seq: o.seq as number, pts: o.pts as number[] };
    }
    case "end":
      if (typeof o.id !== "string" || !ID.test(o.id)) return null;
      if (!Number.isInteger(o.chunks) || (o.chunks as number) < 0 || (o.chunks as number) > LIMITS.chunksPerStroke) return null;
      return { t: "end", id: o.id, chunks: o.chunks as number };
    case "erase":
      if (!Array.isArray(o.ids) || o.ids.length > LIMITS.idsPerErase) return null;
      if (!o.ids.every((id) => typeof id === "string" && ID.test(id))) return null;
      return { t: "erase", ids: o.ids as string[] };
  }
  return null;
}

export function parseClientMsg(raw: string): ClientMsg | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const m = v as Record<string, unknown>;
  switch (m.type) {
    case "hello":
      if (typeof m.room !== "string" || !/^[a-z0-9-]{1,40}$/.test(m.room)) return null;
      if (typeof m.name !== "string" || typeof m.color !== "string" || !COLOR.test(m.color)) return null;
      if (typeof m.clientId !== "string" || !/^[a-z0-9]{4,16}$/.test(m.clientId)) return null;
      return { type: "hello", room: m.room, name: cleanName(m.name), color: m.color, clientId: m.clientId };
    case "op": {
      const op = parseOp(m.op);
      return op ? { type: "op", op } : null;
    }
    case "cursor":
      if (!num(m.x) || !num(m.y)) return null;
      return { type: "cursor", x: m.x as number, y: m.y as number };
    case "rename":
      if (typeof m.name !== "string") return null;
      return { type: "rename", name: cleanName(m.name) };
  }
  return null;
}

export function cleanName(s: string): string {
  return s.replace(/[\u0000-\u001f]/g, "").trim().slice(0, LIMITS.nameLength) || "someone";
}

/** Strokes are owned by whoever made them: ids are "<clientId>-<counter>". */
export function makeId(clientId: string, n: number): string {
  return `${clientId}-${n.toString(36)}`;
}
