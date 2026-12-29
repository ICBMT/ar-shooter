// Shared between server (authoritative) and client (prediction + HUD).
export type Zone = "head" | "torso" | "limb";
export type GunId = "rifle" | "pistol" | "auto";
export type MeleeId = "katana" | "machete" | "hatchet" | "bat";
export type WeaponId = GunId | MeleeId;

export type Gun = {
  kind: "gun";
  name: string;
  model: string;
  damage: number;
  mag: number;
  reserve: number;
  interval: number;
  reload: number;
  auto: boolean;
  zoom: number;
  killAmmo: number;
};
export type Melee = { kind: "melee"; name: string; model: string; damage: number; interval: number };

export const GUNS: Record<GunId, Gun> = {
  rifle: { kind: "gun", name: "7.62 Marksman", model: "bolt_action_rifle_7_62", damage: 70, mag: 5, reserve: 10, interval: 1200, reload: 2800, auto: false, zoom: 2.5, killAmmo: 5 },
  pistol: { kind: "gun", name: "Service Pistol", model: "service_pistol", damage: 24, mag: 8, reserve: 32, interval: 260, reload: 1600, auto: false, zoom: 1.35, killAmmo: 8 },
  auto: { kind: "gun", name: "Auto Sidearm", model: "service_pistol", damage: 13, mag: 20, reserve: 40, interval: 110, reload: 2000, auto: true, zoom: 1.25, killAmmo: 15 },
};

export const MELEE: Record<MeleeId, Melee> = {
  katana: { kind: "melee", name: "Katana", model: "antique_katana_01", damage: 55, interval: 750 },
  machete: { kind: "melee", name: "Machete", model: "machete", damage: 45, interval: 580 },
  hatchet: { kind: "melee", name: "Hatchet", model: "hatchet", damage: 62, interval: 900 },
  bat: { kind: "melee", name: "Bat", model: "baseball_bat", damage: 34, interval: 600 },
};

export const WEAPONS: Record<WeaponId, Gun | Melee> = { ...GUNS, ...MELEE };
export const isGun = (w: WeaponId): w is GunId => w in GUNS;

export const ZONE_MULT: Record<Zone, number> = { head: 2, torso: 1, limb: 0.7 };
export const MAX_HP = 100;
export const RESPAWN_MS = 8000;
export const BANDAGE_MS = 3000;
export const BANDAGE_HEAL = 35;
export const FRAG_DAMAGE = 90;
export const SMOKE_MS = 7000;
export const RECON_KILLS = 3;
export const RECON_MS = 10000;
export const MATCH_MS = 10 * 60 * 1000;
export const MELEE_RANGE_M = 2.8;
export const OFFLINE_MS = 8000;
export const TEAM_NAMES = ["ALPHA", "BRAVO"];

export type Action =
  | { t: "shot"; weapon: GunId; target?: number; zone?: Zone }
  | { t: "melee"; weapon: MeleeId; target?: number; zone?: Zone }
  | { t: "reload"; weapon: GunId }
  | { t: "throw" }
  | { t: "explode"; targets: { id: number; factor: number }[] }
  | { t: "smoke" }
  | { t: "bandage" }
  | { t: "recon" }
  | { t: "start" }
  | { t: "lobby" }
  | { t: "leave" }
  | { t: "team"; team: number }
  | { t: "scan"; target: number; signature: Gallery };

export type SyncRequest = {
  token: string;
  since: number;
  weapon: WeaponId;
  lat?: number | null;
  lon?: number | null;
  heading?: number | null;
  /** Gallery versions this phone already holds, so large galleries are sent only once. */
  sigs?: Record<string, number>;
  actions: Action[];
};

export type PublicPlayer = {
  id: number;
  name: string;
  team: number;
  isBot: boolean;
  kills: number;
  deaths: number;
  hp: number;
  alive: boolean;
  online: boolean;
  concealed: boolean;
  weapon: WeaponId;
  signature: Gallery | null;
  /** 0 until scanned; changes on every rescan. */
  sigv: number;
  lat: number | null;
  lon: number | null;
};

export type Me = {
  id: number;
  team: number;
  hp: number;
  alive: boolean;
  respawnIn: number;
  kills: number;
  deaths: number;
  ammo: Record<GunId, { mag: number; reserve: number }>;
  bandages: number;
  frags: number;
  smokes: number;
  reconCharge: number;
  reconUsed: boolean;
  reconLeft: number;
  healLeft: number;
};

export type GameEvent = {
  id: number;
  type: string;
  actorId: number | null;
  targetId: number | null;
  data: Record<string, unknown>;
};

export type Snapshot = {
  room: {
    code: string;
    name: string;
    mode: "ffa" | "tdm" | "training";
    status: "lobby" | "live" | "ended";
    hostId: number | null;
    killLimit: number;
    winner: string | null;
    timeLeft: number;
  };
  me: Me;
  players: PublicPlayer[];
  events: GameEvent[];
  cursor: number;
  notice?: string;
};

/** One scanned view of a player: appearance vector (int8, base64) + outfit colour histogram. */
export type GalleryView = { e: string; c: number[] };
export type Gallery = GalleryView[];
export const MAX_VIEWS = 8;
export const EMBEDDING_SIZE = 512;
const EMBEDDING_SCALE = 360;

export function encodeEmbedding(v: Float32Array) {
  let s = "";
  for (const x of v) s += String.fromCharCode(Math.max(-127, Math.min(127, Math.round(x * EMBEDDING_SCALE))) & 255);
  return btoa(s);
}

const decoded = new Map<string, Float32Array>();
export function decodeEmbedding(e: string) {
  let v = decoded.get(e);
  if (!v) {
    const s = atob(e);
    v = new Float32Array(s.length);
    let len = 0;
    for (let i = 0; i < s.length; i++) {
      v[i] = (s.charCodeAt(i) << 24) >> 24;
      len += v[i] * v[i];
    }
    len = Math.sqrt(len) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= len;
    if (decoded.size > 2000) decoded.clear();
    decoded.set(e, v);
  }
  return v;
}

export function cosine(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** Overlap (0..1) of two outfit histograms (two L1-normalised blocks: torso + legs). */
export function colorSimilarity(a: number[], b: number[]) {
  if (!a?.length || a.length !== b?.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.sqrt(a[i] * b[i]);
  return Math.min(1, sum / 2);
}

export type Observation = { emb: Float32Array; color: number[] | null };

/** How strongly (0..1) a sighting matches a player: mostly the neural network, partly outfit colour. */
export function galleryScore(seen: Observation, gallery: Gallery) {
  let best = 0, second = 0;
  for (const view of gallery) {
    const network = Math.max(0, Math.min(1, (cosine(seen.emb, decodeEmbedding(view.e)) - 0.45) / 0.35));
    const color = seen.color ? colorSimilarity(seen.color, view.c) : 0.5;
    const score = network * 0.75 + color * 0.25;
    if (score > best) (second = best), (best = score);
    else if (score > second) second = score;
  }
  return gallery.length > 1 ? best * 0.7 + second * 0.3 : best;
}

export function validGallery(g: unknown): g is Gallery {
  return (
    Array.isArray(g) && g.length >= 1 && g.length <= MAX_VIEWS &&
    g.every((v) => typeof v?.e === "string" && v.e.length === Math.ceil(EMBEDDING_SIZE / 3) * 4 && /^[A-Za-z0-9+/]+=*$/.test(v.e) &&
      Array.isArray(v.c) && v.c.length === 32 && v.c.every((n: unknown) => typeof n === "number" && n >= 0 && n <= 1))
  );
}

/** Would two scanned players be easy to confuse? */
export function lookAlike(a: Gallery, b: Gallery) {
  return a.some((x) => b.some((y) => cosine(decodeEmbedding(x.e), decodeEmbedding(y.e)) > 0.72 && colorSimilarity(x.c, y.c) > 0.75));
}
