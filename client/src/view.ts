// Draws the board onto a canvas: a green cutting mat with a ruled grid,
// strokes on top, other people's cursors on top of that.
import type { Board, Stroke } from "../../shared/board";

export interface Camera {
  x: number; // world coordinate at the screen's left edge
  y: number; // world coordinate at the screen's top edge
  zoom: number;
}

export interface RemoteCursor {
  name: string;
  color: string;
  x: number;
  y: number;
  seen: number;
}

const MAT = "#2f5e4e";
const MINOR = "rgba(214, 233, 220, 0.10)";
const MAJOR = "rgba(214, 233, 220, 0.24)";
const LABEL = "rgba(214, 233, 220, 0.55)";
const FONT = '"Avenir Next Condensed", "Arial Narrow", "Roboto Condensed", "Helvetica Neue", sans-serif';

export function screenToWorld(cam: Camera, sx: number, sy: number) {
  return { x: cam.x + sx / cam.zoom, y: cam.y + sy / cam.zoom };
}

export function drawMat(g: CanvasRenderingContext2D, cam: Camera, w: number, h: number) {
  g.fillStyle = MAT;
  g.fillRect(0, 0, w, h);

  const step = cam.zoom < 0.5 ? 100 : 20;
  const x0 = Math.floor(cam.x / step) * step;
  const y0 = Math.floor(cam.y / step) * step;
  const x1 = cam.x + w / cam.zoom;
  const y1 = cam.y + h / cam.zoom;

  g.lineWidth = 1;
  for (let x = x0; x <= x1; x += step) {
    g.strokeStyle = x % 100 === 0 ? MAJOR : MINOR;
    const sx = Math.round((x - cam.x) * cam.zoom) + 0.5;
    g.beginPath(); g.moveTo(sx, 0); g.lineTo(sx, h); g.stroke();
  }
  for (let y = y0; y <= y1; y += step) {
    g.strokeStyle = y % 100 === 0 ? MAJOR : MINOR;
    const sy = Math.round((y - cam.y) * cam.zoom) + 0.5;
    g.beginPath(); g.moveTo(0, sy); g.lineTo(w, sy); g.stroke();
  }

  // the 45° and 60° guide lines real cutting mats have, through the origin
  g.strokeStyle = "rgba(214, 233, 220, 0.13)";
  for (const slope of [1, -1, Math.sqrt(3), -Math.sqrt(3)]) {
    const ax = cam.x, bx = x1;
    g.beginPath();
    g.moveTo((ax - cam.x) * cam.zoom, (ax * slope - cam.y) * cam.zoom);
    g.lineTo((bx - cam.x) * cam.zoom, (bx * slope - cam.y) * cam.zoom);
    g.stroke();
  }

  // ruler numbers along the top and left edges, in "centimetres" (100 units)
  g.fillStyle = LABEL;
  g.font = `600 11px ${FONT}`;
  const big = cam.zoom < 0.5 ? 500 : 100;
  for (let x = Math.ceil(cam.x / big) * big; x <= x1; x += big) {
    g.fillText(String(x / 100), (x - cam.x) * cam.zoom + 3, 12);
  }
  for (let y = Math.ceil(cam.y / big) * big; y <= y1; y += big) {
    if (y !== 0 || cam.x > 0) g.fillText(String(y / 100), 3, (y - cam.y) * cam.zoom - 3);
  }
}

export function drawStroke(g: CanvasRenderingContext2D, s: Pick<Stroke, "points" | "color" | "size" | "tool">) {
  const p = s.points;
  if (p.length === 0) return;
  g.save();
  g.strokeStyle = s.color;
  g.fillStyle = s.color;
  if (s.tool === "marker") {
    g.globalAlpha = 0.7;
    g.lineCap = "square";
    g.lineJoin = "bevel";
    g.lineWidth = s.size * 3;
  } else {
    g.lineCap = "round";
    g.lineJoin = "round";
    g.lineWidth = s.size;
  }
  if (p.length === 2) {
    g.beginPath();
    g.arc(p[0], p[1], g.lineWidth / 2, 0, Math.PI * 2);
    g.fill();
    g.restore();
    return;
  }
  // smooth through midpoints with quadratic curves
  g.beginPath();
  g.moveTo(p[0], p[1]);
  for (let i = 2; i < p.length - 2; i += 2) {
    const mx = (p[i] + p[i + 2]) / 2;
    const my = (p[i + 1] + p[i + 3]) / 2;
    g.quadraticCurveTo(p[i], p[i + 1], mx, my);
  }
  g.lineTo(p[p.length - 2], p[p.length - 1]);
  g.stroke();
  g.restore();
}

export function drawBoard(g: CanvasRenderingContext2D, board: Board, cam: Camera, w: number, h: number, dpr: number) {
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawMat(g, cam, w, h);
  g.setTransform(dpr * cam.zoom, 0, 0, dpr * cam.zoom, -cam.x * cam.zoom * dpr, -cam.y * cam.zoom * dpr);
  const vx1 = cam.x + w / cam.zoom, vy1 = cam.y + h / cam.zoom;
  for (const s of board.strokes.values()) {
    const b = s.bounds;
    const pad = s.size * 2;
    if (b.x1 + pad < cam.x || b.x0 - pad > vx1 || b.y1 + pad < cam.y || b.y0 - pad > vy1) continue;
    drawStroke(g, s);
  }
}

export function drawCursors(g: CanvasRenderingContext2D, cursors: Iterable<RemoteCursor>, cam: Camera, dpr: number, now: number) {
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (const c of cursors) {
    const age = now - c.seen;
    if (age > 8000) continue;
    const alpha = age > 5000 ? 1 - (age - 5000) / 3000 : 1;
    const x = (c.x - cam.x) * cam.zoom;
    const y = (c.y - cam.y) * cam.zoom;
    g.globalAlpha = alpha;
    // a small pen nib instead of the usual arrow
    g.fillStyle = c.color;
    g.strokeStyle = "#1d1d1b";
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + 5, y + 13);
    g.lineTo(x + 13, y + 5);
    g.closePath();
    g.fill();
    g.stroke();
    if (!c.name) continue;
    // name on a little paper tag
    g.font = `600 12px ${FONT}`;
    const tw = g.measureText(c.name).width;
    g.fillStyle = "#f4efe2";
    g.fillRect(x + 12, y + 12, tw + 10, 17);
    g.strokeRect(x + 12.5, y + 12.5, tw + 9, 16);
    g.fillStyle = "#1d1d1b";
    g.fillText(c.name, x + 17, y + 25);
    g.fillStyle = c.color;
    g.fillRect(x + 12, y + 12, 3, 17);
  }
  g.globalAlpha = 1;
}
