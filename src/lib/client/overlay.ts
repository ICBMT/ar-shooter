// 2D AR layer: neon outlines and tactical armour on tracked people, ghosts and blood.
import type { Person, Pt } from "./vision";
import type { PublicPlayer } from "@/lib/game/rules";

export type View = { w: number; h: number; vw: number; vh: number; zoom: number };

export function toScreen(v: View, x: number, y: number) {
  const s = Math.max(v.w / v.vw, v.h / v.vh);
  const px = x * v.vw * s + (v.w - v.vw * s) / 2;
  const py = y * v.vh * s + (v.h - v.vh * s) / 2;
  return { x: (px - v.w / 2) * v.zoom + v.w / 2, y: (py - v.h / 2) * v.zoom + v.h / 2 };
}
export function toVideo(v: View, sx: number, sy: number) {
  const s = Math.max(v.w / v.vw, v.h / v.vh);
  const px = (sx - v.w / 2) / v.zoom + v.w / 2;
  const py = (sy - v.h / 2) / v.zoom + v.h / 2;
  return { x: (px - (v.w - v.vw * s) / 2) / (v.vw * s), y: (py - (v.h - v.vh * s) / 2) / (v.vh * s) };
}

type P2 = { x: number; y: number };

/** Smooth closed path through the midpoints of a polygon. */
function smoothPath(pts: P2[]) {
  const path = new Path2D();
  const n = pts.length;
  path.moveTo((pts[n - 1].x + pts[0].x) / 2, (pts[n - 1].y + pts[0].y) / 2);
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    path.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
  }
  path.closePath();
  return path;
}

/** Neon tube: wide faint strokes under a bright core. Far cheaper on phones than canvas shadows. */
function neon(ctx: CanvasRenderingContext2D, path: Path2D, color: string, alpha: number, scale: number, t: number) {
  ctx.save();
  ctx.lineJoin = ctx.lineCap = "round";
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha * 0.07;
  ctx.fill(path);
  ctx.globalCompositeOperation = "lighter";
  for (const [width, a] of [[14, 0.1], [8, 0.2], [4, 0.55]]) {
    ctx.globalAlpha = alpha * a;
    ctx.lineWidth = width * scale;
    ctx.stroke(path);
  }
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = alpha;
  ctx.lineWidth = 2.2 * scale;
  ctx.stroke(path);
  // A pulse of light running round the outline.
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.4 * scale;
  ctx.setLineDash([22, 210]);
  ctx.lineDashOffset = -t / 4;
  ctx.stroke(path);
  ctx.restore();
}

const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28]];

function skeleton(ctx: CanvasRenderingContext2D, pts: (P2 & { v: number })[], color: string, alpha: number, width: number) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.beginPath();
  for (const [a, b] of BONES) {
    if (pts[a].v < 0.5 || pts[b].v < 0.5) continue;
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
  ctx.stroke();
  for (let i = 11; i <= 28; i++) if (pts[i].v >= 0.5) ctx.fillRect(pts[i].x - width, pts[i].y - width, width * 2, width * 2);
  ctx.restore();
}

function plate(ctx: CanvasRenderingContext2D, points: { x: number; y: number }[], color: string) {
  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
  ctx.fillStyle = "rgba(14,19,24,0.62)";
  ctx.fill();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}

const lerp = (a: { x: number; y: number }, b: { x: number; y: number }, t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Delta-force style loadout anchored to body landmarks: helmet, NVG visor, plate carrier, pads, weapon. */
function armour(ctx: CanvasRenderingContext2D, p: (Pt)[], color: string, weapon?: HTMLCanvasElement) {
  const ok = (...ids: number[]) => ids.every((i) => p[i].v > 0.5);
  const sw = Math.hypot(p[11].x - p[12].x, p[11].y - p[12].y);
  const torso = Math.hypot((p[11].x + p[12].x - p[23].x - p[24].x) / 2, (p[11].y + p[12].y - p[23].y - p[24].y) / 2);
  const u = Math.max(sw, torso * 0.6, 8);
  ctx.save();
  if (ok(11, 12, 23, 24)) {
    const [ls, rs, lh, rh] = [p[11], p[12], p[23], p[24]];
    plate(ctx, [lerp(ls, rs, 0.16), lerp(ls, rs, 0.84), lerp(lerp(rs, rh, 0.72), lerp(ls, lh, 0.72), 0.12), lerp(lerp(ls, lh, 0.72), lerp(rs, rh, 0.72), 0.12)], color);
    // Magazine pouches and core light
    for (let i = 0; i < 3; i++) {
      const top = lerp(lerp(ls, lh, 0.45), lerp(rs, rh, 0.45), 0.24 + i * 0.2);
      plate(ctx, [top, { x: top.x + u * 0.14, y: top.y }, { x: top.x + u * 0.14, y: top.y + u * 0.24 }, { x: top.x, y: top.y + u * 0.24 }], color);
    }
    const core = lerp(lerp(ls, rs, 0.5), lerp(lh, rh, 0.5), 0.22);
    ctx.fillStyle = color;
    ctx.fillRect(core.x - u * 0.08, core.y, u * 0.16, u * 0.035);
  }
  for (const [s, e] of [[11, 13], [12, 14]]) {
    if (!ok(s)) continue;
    const c = p[s];
    plate(ctx, [{ x: c.x - u * 0.17, y: c.y }, { x: c.x, y: c.y - u * 0.13 }, { x: c.x + u * 0.17, y: c.y }, { x: c.x, y: c.y + u * 0.2 }], color);
    if (ok(e, e + 2)) limbPad(ctx, lerp(p[e], p[e + 2], 0.15), lerp(p[e], p[e + 2], 0.75), u * 0.1, color);
  }
  for (const k of [25, 26]) {
    if (ok(k)) limbPad(ctx, { x: p[k].x, y: p[k].y - u * 0.12 }, { x: p[k].x, y: p[k].y + u * 0.14 }, u * 0.11, color);
  }
  if (p[0].v > 0.4) {
    const n = p[0], r = u * 0.3;
    ctx.beginPath();
    ctx.ellipse(n.x, n.y - r * 0.35, r, r * 0.85, 0, Math.PI * 1.02, Math.PI * 1.98);
    ctx.closePath();
    ctx.fillStyle = "rgba(20,26,28,0.95)";
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(n.x - r * 0.7, n.y - r * 0.28, r * 1.4, r * 0.17);
    ctx.globalAlpha = 1;
  }
  if (weapon && ok(15) && ok(16)) {
    const hand = lerp(p[15], p[16], 0.5);
    const facing = p[11].x > p[12].x ? 1 : -1;
    ctx.translate(hand.x, hand.y);
    ctx.scale(facing, 1);
    ctx.rotate(0.2);
    const w = u * 1.7, h = (w * weapon.height) / weapon.width;
    ctx.drawImage(weapon, -w * 0.35, -h / 2, w, h);
  }
  ctx.restore();
}

function limbPad(ctx: CanvasRenderingContext2D, a: { x: number; y: number }, b: { x: number; y: number }, r: number, color: string) {
  const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const nx = (-(b.y - a.y) / d) * r, ny = ((b.x - a.x) / d) * r;
  plate(ctx, [{ x: a.x + nx, y: a.y + ny }, { x: a.x - nx, y: a.y - ny }, { x: b.x - nx * 0.7, y: b.y - ny * 0.7 }, { x: b.x + nx * 0.7, y: b.y + ny * 0.7 }], color);
}

export type DrawInfo = {
  player?: PublicPlayer;
  ally: boolean;
  recon: boolean;
  focused: boolean;
  weapon?: HTMLCanvasElement;
  time: number;
};

export function drawPerson(ctx: CanvasRenderingContext2D, v: View, person: Person, info: DrawInfo) {
  const pts = person.points.map((q) => ({ ...toScreen(v, q.x, q.y), v: q.v }));
  const { player, ally, recon, focused } = info;
  const color = person.color;
  const down = player && !player.alive;
  const a = toScreen(v, person.box.x0, person.box.y0), b = toScreen(v, person.box.x1, person.box.y1);
  const scale = Math.max(0.6, Math.min(1.25, (b.y - a.y) / (v.h * 0.6)));
  const alpha = person.alpha * (down ? 0.35 : 1);

  if (person.contour) {
    const outline: P2[] = [];
    for (let i = 0; i < person.contour.length; i += 2) outline.push(toScreen(v, person.contour[i], person.contour[i + 1]));
    neon(ctx, smoothPath(outline), color, alpha, scale, info.time);
  }
  skeleton(ctx, pts, color, alpha * (recon && !ally ? 0.95 : 0.4), recon && !ally ? 3 : 1.4);
  if (player && !down) {
    ctx.save();
    ctx.globalAlpha = person.alpha;
    armour(ctx, pts, color, info.weapon);
    ctx.restore();
  }

  // Name tag
  const cx = (a.x + b.x) / 2, top = Math.max(64, a.y - 30);
  const title = player
    ? `${ally ? "▲" : "◆"} ${player.name}${down ? " · DOWN" : player.concealed ? " · SHIELDED" : ""}`
    : `UNKNOWN #${person.individual}`;
  ctx.save();
  ctx.globalAlpha = person.alpha;
  ctx.textAlign = "center";
  ctx.font = "bold 12px ui-sans-serif, system-ui";
  const width = ctx.measureText(title).width + 14;
  ctx.fillStyle = "rgba(0,0,0,0.62)";
  ctx.fillRect(cx - width / 2, top - 13, width, 17);
  ctx.fillStyle = color;
  ctx.fillRect(cx - width / 2, top + 4, width, 2);
  ctx.fillText(title, cx, top);
  if (player && !down) {
    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.fillRect(cx - 40, top + 8, 80, 5);
    ctx.fillStyle = ally ? "#22d3ee" : "#ff3b5c";
    ctx.fillRect(cx - 40, top + 8, 0.8 * player.hp, 5);
  }
  ctx.font = "10px ui-monospace, monospace";
  ctx.fillStyle = "#f3f4f6";
  ctx.shadowColor = "#000";
  ctx.shadowBlur = 3;
  const detail = `${person.distance.toFixed(1)}m` + (player ? ` · ${Math.round(person.match * 100)}% ID` : "");
  // Full readout only for whoever is under the crosshair, so labels stay legible in a crowd.
  ctx.fillText(focused ? `${detail} · ${person.posture}` : detail, cx, top + 24);
  if (recon && !ally) {
    const exposed = Object.entries(person.parts).filter(([, on]) => on).map(([n]) => n.toUpperCase());
    ctx.fillText(`EXPOSED: ${exposed.join(" ") || "NONE"}`, cx, top + 36);
  }
  ctx.restore();
}

/** Holographic marker for an enemy that is out of view (behind a wall): last sighting or GPS bearing. */
export function drawGhost(ctx: CanvasRenderingContext2D, x: number, y: number, h: number, label: string, sub: string) {
  ctx.save();
  ctx.translate(x, y - h / 2);
  ctx.scale(h / 100, h / 100);
  ctx.strokeStyle = "#fb923c";
  ctx.fillStyle = "rgba(251,146,60,0.18)";
  ctx.shadowColor = "#fb923c";
  ctx.shadowBlur = 16;
  ctx.lineWidth = 1.6;
  ctx.setLineDash([5, 3]);
  const path = new Path2D(
    "M0 0 a9 9 0 1 1 -0.1 0 M-7 18 L7 18 L19 24 L24 52 L17 54 L12 34 L11 56 L14 100 L5 100 L0 66 L-5 100 L-14 100 L-11 56 L-12 34 L-17 54 L-24 52 L-19 24 Z",
  );
  ctx.fill(path);
  ctx.stroke(path);
  ctx.restore();
  ctx.textAlign = "center";
  ctx.fillStyle = "#fdba74";
  ctx.font = "bold 12px ui-sans-serif, system-ui";
  ctx.fillText(label, x, y - h / 2 - 16);
  ctx.font = "10px ui-monospace, monospace";
  ctx.fillText(sub, x, y - h / 2 - 4);
}

// ---------------- particles ----------------
type Particle = { x: number; y: number; vx: number; vy: number; r: number; life: number; max: number; kind: "blood" | "mist" | "screen" };
let particles: Particle[] = [];
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

const dots = new Map<string, HTMLCanvasElement>();
function softDot(rgb: string) {
  let c = dots.get(rgb);
  if (!c) {
    c = document.createElement("canvas");
    c.width = c.height = 64;
    const x = c.getContext("2d")!;
    const g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, `rgba(${rgb},1)`);
    g.addColorStop(1, `rgba(${rgb},0)`);
    x.fillStyle = g;
    x.fillRect(0, 0, 64, 64);
    dots.set(rgb, c);
  }
  return c;
}

export const fx = {
  clear() {
    particles = [];
  },
  /** Blood burst at the point of impact on an enemy. */
  blood(x: number, y: number, heavy: boolean) {
    for (let i = 0; i < (heavy ? 55 : 26); i++) {
      const a = rnd(0, Math.PI * 2), s = rnd(20, heavy ? 320 : 200);
      particles.push({ x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s - 60, r: rnd(1, 4.5), life: 0.7, max: 0.7, kind: "blood" });
    }
    for (let i = 0; i < 5; i++) particles.push({ x: x + rnd(-10, 10), y: y + rnd(-10, 10), vx: rnd(-20, 20), vy: rnd(-25, 5), r: rnd(12, 28), life: 0.5, max: 0.5, kind: "mist" });
  },
  /** Splatter on your own "visor" when you are hit. */
  screenBlood(w: number, h: number, amount: number) {
    for (let s = 0; s < Math.min(4, Math.ceil(amount / 25)); s++) {
      const left = Math.random() < 0.5;
      const x = left ? rnd(0, w * 0.18) : rnd(w * 0.82, w), y = rnd(0, h);
      const life = rnd(1.2, 2.2);
      particles.push({ x, y, vx: 0, vy: rnd(4, 18), r: rnd(10, 24), life, max: life, kind: "screen" });
      for (let i = 0; i < 9; i++) particles.push({ x: x + rnd(-45, 45), y: y + rnd(-45, 45), vx: 0, vy: rnd(2, 30), r: rnd(1.5, 4.5), life, max: life, kind: "screen" });
    }
  },
  step(ctx: CanvasRenderingContext2D, dt: number) {
    particles = particles.filter((p) => (p.life -= dt) > 0);
    for (const p of particles) {
      const k = p.life / p.max;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.kind === "blood") {
        p.vy += 600 * dt;
        ctx.fillStyle = `rgba(${120 + p.r * 14},0,4,${Math.min(1, k * 2)})`;
        ctx.beginPath();
        ctx.ellipse(p.x, p.y, p.r, p.r * (1 + Math.min(2, Math.abs(p.vy) / 250)), Math.atan2(-p.vx, p.vy), 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      if (p.kind === "screen") {
        ctx.fillStyle = `rgba(110,0,6,${Math.min(0.72, k * 1.4)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillRect(p.x - p.r * 0.16, p.y, p.r * 0.32, p.r * (1 - k) * 4);
        continue;
      }
      const r = p.r;
      const rgb = "140,0,0";
      const alpha = k * 0.7;
      ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      ctx.drawImage(softDot(rgb), p.x - r, p.y - r, r * 2, r * 2);
      ctx.globalAlpha = 1;
    }
  },
};
