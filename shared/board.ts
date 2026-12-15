// The shared drawing. Every client and the server hold one of these and apply
// the same operations to it. The design goal is that the order operations
// arrive in never matters, so nobody needs a lock or a central sequencer:
//
// - a stroke is created once, by one author, under a globally unique id
// - its points arrive as numbered chunks, which are reassembled by number
// - erasing is a tombstone: once an id is erased it stays erased, even if the
//   stroke's own "begin" shows up later
//
// That makes the board a simple op-based CRDT: any two replicas that have seen
// the same set of operations, in any order, draw the same picture.

export type Tool = "pen" | "marker";

export type Op =
  | { t: "begin"; id: string; color: string; size: number; tool: Tool }
  | { t: "points"; id: string; seq: number; pts: number[] }
  | { t: "end"; id: string; chunks: number }
  | { t: "erase"; ids: string[] };

export interface Stroke {
  id: string;
  color: string;
  size: number;
  tool: Tool;
  chunks: number[][]; // sparse until every chunk has arrived
  total: number | null; // chunk count, known once "end" arrives
  /** Cached flat [x0, y0, x1, y1, ...]; rebuilt when chunks change. */
  points: number[];
  bounds: { x0: number; y0: number; x1: number; y1: number };
}

export interface Snapshot {
  strokes: Array<Pick<Stroke, "id" | "color" | "size" | "tool" | "chunks" | "total">>;
  erased: string[];
}

export class Board {
  readonly strokes = new Map<string, Stroke>();
  readonly erased = new Set<string>();
  /** Points that arrived before their stroke's "begin". */
  private orphans = new Map<string, Op[]>();
  /** Bumped on every visible change; renderers use it to skip redundant redraws. */
  version = 0;

  apply(op: Op): boolean {
    switch (op.t) {
      case "begin": {
        if (this.erased.has(op.id) || this.strokes.has(op.id)) return false;
        this.strokes.set(op.id, {
          id: op.id, color: op.color, size: op.size, tool: op.tool,
          chunks: [], total: null, points: [],
          bounds: { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity },
        });
        const waiting = this.orphans.get(op.id);
        if (waiting) {
          this.orphans.delete(op.id);
          for (const w of waiting) this.apply(w);
        }
        this.version++;
        return true;
      }
      case "points":
      case "end": {
        if (this.erased.has(op.id)) return false;
        const s = this.strokes.get(op.id);
        if (!s) {
          // Bounded, so a misbehaving client can't grow this forever.
          if (!this.orphans.has(op.id) && this.orphans.size >= 1000) return false;
          const list = this.orphans.get(op.id) ?? [];
          if (list.length >= 2000) return false;
          list.push(op);
          this.orphans.set(op.id, list);
          return false;
        }
        if (op.t === "end") {
          s.total = op.chunks;
          return true;
        }
        if (s.chunks[op.seq]) return false; // duplicate delivery
        if (s.total !== null && op.seq >= s.total) return false; // stroke already finished
        s.chunks[op.seq] = op.pts;
        rebuild(s);
        this.version++;
        return true;
      }
      case "erase": {
        let changed = false;
        for (const id of op.ids) {
          if (this.erased.has(id)) continue;
          this.erased.add(id);
          this.orphans.delete(id);
          if (this.strokes.delete(id)) changed = true;
        }
        if (changed) this.version++;
        return changed;
      }
    }
  }

  snapshot(): Snapshot {
    return {
      strokes: [...this.strokes.values()].map(({ id, color, size, tool, chunks, total }) => ({
        id, color, size, tool, chunks: [...chunks], total,
      })),
      erased: [...this.erased],
    };
  }

  /** Merge a snapshot in. Safe to call on a board that already has data. */
  load(snap: Snapshot) {
    this.apply({ t: "erase", ids: snap.erased });
    for (const s of snap.strokes) {
      this.apply({ t: "begin", id: s.id, color: s.color, size: s.size, tool: s.tool });
      s.chunks.forEach((pts, seq) => pts && this.apply({ t: "points", id: s.id, seq, pts }));
      if (s.total !== null) this.apply({ t: "end", id: s.id, chunks: s.total });
    }
  }

  /** A stable fingerprint of what's visible, for convergence tests. */
  fingerprint(): string {
    return [...this.strokes.values()]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((s) => `${s.id}:${s.color}:${s.size}:${s.points.join(",")}`)
      .join("|");
  }

  /** Ids of strokes that pass within `radius` of (x, y). Used by the eraser. */
  hitTest(x: number, y: number, radius: number): string[] {
    const hits: string[] = [];
    for (const s of this.strokes.values()) {
      const r = radius + s.size / 2;
      const b = s.bounds;
      if (x < b.x0 - r || x > b.x1 + r || y < b.y0 - r || y > b.y1 + r) continue;
      const p = s.points;
      if (p.length === 2 && Math.hypot(p[0] - x, p[1] - y) <= r) { hits.push(s.id); continue; }
      for (let i = 2; i < p.length; i += 2) {
        if (segDist(x, y, p[i - 2], p[i - 1], p[i], p[i + 1]) <= r) { hits.push(s.id); break; }
      }
    }
    return hits;
  }
}

function rebuild(s: Stroke) {
  const pts: number[] = [];
  // Only use the contiguous prefix of chunks, so a late chunk never draws a
  // line across a gap.
  for (let i = 0; i < s.chunks.length && s.chunks[i]; i++) pts.push(...s.chunks[i]);
  s.points = pts;
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (let i = 0; i < pts.length; i += 2) {
    if (pts[i] < b.x0) b.x0 = pts[i];
    if (pts[i] > b.x1) b.x1 = pts[i];
    if (pts[i + 1] < b.y0) b.y0 = pts[i + 1];
    if (pts[i + 1] > b.y1) b.y1 = pts[i + 1];
  }
  s.bounds = b;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
