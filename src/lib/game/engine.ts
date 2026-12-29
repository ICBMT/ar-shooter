// Authoritative game rules. Runs inside the Node server for multiplayer, and inside the browser
// for offline solo training when there is no server. Everything lives in memory: no database.
import {
  Action, BANDAGE_HEAL, BANDAGE_MS, FRAG_DAMAGE, GameEvent, GUNS, GunId, MATCH_MS, MAX_HP, MELEE, OFFLINE_MS, RECON_KILLS,
  RECON_MS, RESPAWN_MS, SMOKE_MS, Snapshot, SyncRequest, TEAM_NAMES, WEAPONS, WeaponId, ZONE_MULT, Zone, Gallery, lookAlike, validGallery,
} from "./rules";

export type CombatState = {
  hp: number; alive: boolean; respawnAt: number; ammo: Record<string, { mag: number; reserve: number }>;
  bandages: number; frags: number; smokes: number; liveFrags: number; reconCharge: number; reconUsed: boolean;
  reconUntil: number; nextShotAt: number; reloadUntil: number; healUntil: number; concealedUntil: number; botFireAt: number;
};
type Player = {
  id: number; token: string; name: string; team: number; isBot: boolean; kills: number; deaths: number;
  weapon: WeaponId; signature: Gallery | null; sigv: number; state: CombatState;
  lat: number | null; lon: number | null; heading: number | null; lastSeen: number;
};
type Room = {
  code: string; name: string; mode: "ffa" | "tdm" | "training"; status: "lobby" | "live" | "ended"; hostId: number | null;
  killLimit: number; winner: string | null; endsAt: number | null; updatedAt: number; players: Player[]; events: GameEvent[];
};

const rooms = new Map<string, Room>();
let nextPlayerId = 1;
let nextEventId = 1;

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const newToken = () => Array.from(random(24), (b) => b.toString(16).padStart(2, "0")).join("");

export class GameError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export const cleanName = (v: unknown, fallback: string) =>
  (typeof v === "string" ? v.replace(/[^\p{L}\p{N} _.-]/gu, "").trim().slice(0, 18) : "") || fallback;

export function freshState(): CombatState {
  return {
    hp: MAX_HP,
    alive: true,
    respawnAt: 0,
    ammo: Object.fromEntries(Object.entries(GUNS).map(([id, g]) => [id, { mag: g.mag, reserve: g.reserve }])),
    bandages: 3,
    frags: 2,
    smokes: 1,
    liveFrags: 0,
    reconCharge: 0,
    reconUsed: false,
    reconUntil: 0,
    nextShotAt: 0,
    reloadUntil: 0,
    healUntil: 0,
    concealedUntil: 0,
    botFireAt: 0,
  };
}

const BOT_NAMES = ["VIPER-BOT", "GHOST-BOT", "WRAITH-BOT", "COBRA-BOT", "TALON-BOT"];
const BOT_RESPAWN_MS = 3000;

function newPlayer(name: string, extra: Partial<Player> = {}): Player {
  return {
    id: nextPlayerId++, token: newToken(), name, team: 0, isBot: false, kills: 0, deaths: 0, weapon: "pistol",
    signature: null, sigv: 0, state: freshState(), lat: null, lon: null, heading: null, lastSeen: Date.now(), ...extra,
  };
}

export function createRoom(input: { roomName?: unknown; playerName?: unknown; mode?: unknown; killLimit?: unknown }) {
  const now = Date.now();
  // Housekeeping: drop rooms nobody has touched for a day.
  for (const [code, room] of rooms) if (now - room.updatedAt > 24 * 3600_000) rooms.delete(code);
  if (rooms.size >= 200) throw new GameError("Server is full, try again later", 503);
  const mode = input.mode === "tdm" || input.mode === "training" ? input.mode : "ffa";
  const killLimit = Math.min(50, Math.max(3, Math.round(Number(input.killLimit) || 10)));
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code: string;
  do code = Array.from(random(5), (b) => alphabet[b % alphabet.length]).join("");
  while (rooms.has(code));
  const playerName = cleanName(input.playerName, "Operator");
  const host = newPlayer(playerName);
  const players = [host];
  if (mode === "training") players.push(...BOT_NAMES.map((name) => newPlayer(name, { team: 1, isBot: true })));
  rooms.set(code, {
    code, name: cleanName(input.roomName, `${playerName}'s room`), mode, status: "lobby", hostId: host.id,
    killLimit, winner: null, endsAt: null, updatedAt: now, players, events: [],
  });
  return { code, token: host.token };
}

function findRoom(code: string): Room {
  const room = rooms.get(String(code).toUpperCase());
  if (!room) throw new GameError("Room not found. It may have closed, or the server restarted.", 404);
  return room;
}

export function joinRoom(code: string, name: unknown) {
  const room = findRoom(code);
  if (room.mode === "training") throw new GameError("Training rooms are solo");
  const list = room.players;
  if (list.length >= 12) throw new GameError("Room is full (12 max)");
  const base = cleanName(name, "Operator");
  let finalName = base;
  for (let i = 2; list.some((p) => p.name === finalName); i++) finalName = `${base} ${i}`;
  const team = room.mode === "tdm" && list.filter((p) => p.team === 0).length > list.filter((p) => p.team === 1).length ? 1 : 0;
  const player = newPlayer(finalName, { team });
  list.push(player);
  return { code: room.code, token: player.token };
}

export function listRooms() {
  const since = Date.now() - 60_000;
  return [...rooms.values()]
    .filter((r) => r.mode !== "training" && r.updatedAt > since)
    .map((r) => ({ code: r.code, name: r.name, mode: r.mode, status: r.status, count: r.players.filter((p) => p.lastSeen > since).length }))
    .filter((r) => r.count > 0)
    .reverse()
    .slice(0, 30);
}

type Ctx = { room: Room; list: Player[]; now: number };

function emit(ctx: Ctx, type: string, actorId: number | null, targetId: number | null, data: Record<string, unknown> = {}) {
  ctx.room.events.push({ id: nextEventId++, type, actorId, targetId, data });
  if (ctx.room.events.length > 200) ctx.room.events.shift();
}

const isOnline = (p: Player, now: number) => p.isBot || now - p.lastSeen < OFFLINE_MS;
const hostile = (room: Room, a: Player, b: Player) => a.id !== b.id && (room.mode !== "tdm" || a.team !== b.team);

function damage(ctx: Ctx, attacker: Player, victim: Player, amount: number, weapon: string, zone: Zone) {
  const v = victim.state;
  if (ctx.room.status !== "live" || !v.alive || !hostile(ctx.room, attacker, victim)) return;
  if (!isOnline(victim, ctx.now) || v.concealedUntil > ctx.now) return;
  const dmg = Math.round(amount);
  v.hp = Math.max(0, v.hp - dmg);
  v.healUntil = 0; // damage interrupts bandaging
  emit(ctx, "hit", attacker.id, victim.id, { dmg, zone, weapon });
  if (v.hp > 0) return;

  v.alive = false;
  v.respawnAt = ctx.now + (victim.isBot ? BOT_RESPAWN_MS : RESPAWN_MS);
  victim.deaths += 1;
  attacker.kills += 1;
  const a = attacker.state;
  for (const [id, gun] of Object.entries(GUNS)) a.ammo[id].reserve = Math.min(gun.reserve + gun.mag * 2, a.ammo[id].reserve + gun.killAmmo);
  a.bandages = Math.min(5, a.bandages + 1);
  if (attacker.kills % 2 === 0) a.frags = Math.min(3, a.frags + 1);
  if (!a.reconUsed) a.reconCharge = Math.min(RECON_KILLS, a.reconCharge + 1);
  emit(ctx, "kill", attacker.id, victim.id, { weapon, zone });
  checkWin(ctx);
}

function checkWin(ctx: Ctx) {
  const { room, list } = ctx;
  if (room.status !== "live" || room.mode === "training") return; // the range never closes on its own
  const timeUp = room.endsAt !== null && room.endsAt <= ctx.now;
  let winner: string | null = null;
  if (room.mode === "tdm") {
    const score = [0, 1].map((t) => list.filter((p) => p.team === t).reduce((s, p) => s + p.kills, 0));
    if (timeUp || Math.max(...score) >= room.killLimit) winner = score[0] === score[1] ? "DRAW" : `TEAM ${TEAM_NAMES[score[0] > score[1] ? 0 : 1]}`;
  } else {
    const best = [...list].sort((a, b) => b.kills - a.kills);
    if (timeUp || best[0].kills >= room.killLimit) winner = best[1] && best[0].kills === best[1].kills ? "DRAW" : best[0].name;
  }
  if (!winner) return;
  room.status = "ended";
  room.winner = winner;
  emit(ctx, "end", null, null, { winner });
}

function apply(ctx: Ctx, me: Player, action: Action): string | void {
  const { room, list, now } = ctx;
  const s = me.state;
  const find = (id: unknown) => list.find((p) => p.id === id);
  const live = room.status === "live" && s.alive;

  switch (action.t) {
    case "shot": {
      const gun = GUNS[action.weapon];
      if (!live || !gun) return;
      const ammo = s.ammo[action.weapon];
      // Small token bucket: tolerates batched packets but not faster-than-weapon fire.
      const ready = Math.max(s.nextShotAt, now - 400);
      if (ammo.mag <= 0 || ready > now + 150 || s.reloadUntil > now) return;
      ammo.mag -= 1;
      s.nextShotAt = ready + gun.interval * 0.85;
      s.healUntil = 0;
      s.concealedUntil = 0;
      emit(ctx, "fire", me.id, null, { weapon: action.weapon });
      const victim = find(action.target);
      const zone: Zone = action.zone && action.zone in ZONE_MULT ? action.zone : "torso";
      if (victim) damage(ctx, me, victim, gun.damage * ZONE_MULT[zone], action.weapon, zone);
      return;
    }
    case "melee": {
      const blade = MELEE[action.weapon];
      if (!live || !blade || s.nextShotAt > now + 300) return;
      s.nextShotAt = now + blade.interval * 0.8;
      s.healUntil = 0;
      const victim = find(action.target);
      const zone: Zone = action.zone && action.zone in ZONE_MULT ? action.zone : "torso";
      if (victim) damage(ctx, me, victim, blade.damage * (zone === "head" ? 1.5 : 1), action.weapon, zone);
      return;
    }
    case "reload": {
      const gun = GUNS[action.weapon];
      if (!live || !gun) return;
      const ammo = s.ammo[action.weapon];
      const take = Math.min(gun.mag - ammo.mag, ammo.reserve);
      if (take <= 0) return;
      ammo.mag += take;
      ammo.reserve -= take;
      s.reloadUntil = now + gun.reload * 0.85;
      s.healUntil = 0;
      return;
    }
    case "throw":
      if (!live || s.frags <= 0) return;
      s.frags -= 1;
      s.liveFrags += 1;
      s.healUntil = 0;
      emit(ctx, "frag", me.id, null);
      return;
    case "explode": {
      if (room.status !== "live" || s.liveFrags <= 0) return;
      s.liveFrags -= 1;
      emit(ctx, "boom", me.id, null);
      const seen = new Set<number>();
      for (const hit of (action.targets ?? []).slice(0, 12)) {
        const victim = find(hit.id);
        if (!victim || seen.has(victim.id)) continue;
        seen.add(victim.id);
        damage(ctx, me, victim, FRAG_DAMAGE * Math.min(1, Math.max(0.2, Number(hit.factor) || 0)), "frag", "torso");
      }
      return;
    }
    case "smoke":
      if (!live || s.smokes <= 0) return;
      s.smokes -= 1;
      s.concealedUntil = now + SMOKE_MS;
      emit(ctx, "smoke", me.id, null);
      return;
    case "bandage":
      if (!live || s.bandages <= 0 || s.healUntil > 0 || s.hp >= MAX_HP) return;
      s.healUntil = now + BANDAGE_MS;
      return;
    case "recon":
      if (!live || s.reconUsed || s.reconCharge < RECON_KILLS) return;
      s.reconUsed = true;
      s.reconUntil = now + RECON_MS;
      emit(ctx, "recon", me.id, null);
      return;
    case "start": {
      if (me.id !== room.hostId) return "Only the host can start";
      if (list.length < 2) return "Need at least 2 players (or create a Training room)";
      for (const p of list) {
        p.kills = 0;
        p.deaths = 0;
        p.state = freshState();
      }
      room.status = "live";
      room.winner = null;
      room.endsAt = now + MATCH_MS;
      emit(ctx, "start", me.id, null);
      return;
    }
    case "lobby":
      if (me.id !== room.hostId) return "Only the host can do that";
      room.status = "lobby";
      return;
    case "team":
      if (room.mode === "tdm" && room.status === "lobby") me.team = action.team === 1 ? 1 : 0;
      return;
    case "scan": {
      const target = find(action.target);
      const gallery = action.signature;
      if (!target || !validGallery(gallery)) return;
      target.signature = gallery.map((v) => ({ e: v.e, c: [...v.c] }));
      target.sigv = nextEventId++;
      if (list.some((p) => p.id !== target.id && p.signature && lookAlike(p.signature, gallery)))
        return `Saved, but ${target.name} looks very similar to someone in this room. Add a bright hat, scarf or vest.`;
      return `${target.name} scanned ✓ (${gallery.length} views)`;
    }
    case "leave":
      return;
  }
}

/** Heal completion, respawns, training bots and match timer. */
function tick(ctx: Ctx, me: Player) {
  const { room, list, now } = ctx;
  if (room.mode === "training" && room.status === "live") {
    // Practice range: never run out of anything.
    const s = me.state;
    for (const [id, gun] of Object.entries(GUNS)) s.ammo[id].reserve = gun.reserve;
    s.frags = Math.max(s.frags, 3);
    s.smokes = Math.max(s.smokes, 2);
    s.bandages = Math.max(s.bandages, 3);
    room.endsAt = now + MATCH_MS;
  }
  for (const p of list) {
    const s = p.state;
    if (s.healUntil && s.healUntil <= now && s.alive && s.bandages > 0) {
      s.hp = Math.min(MAX_HP, s.hp + BANDAGE_HEAL);
      s.bandages -= 1;
      s.healUntil = 0;
      emit(ctx, "healed", p.id, null);
    }
    if (!s.alive && s.respawnAt <= now) {
      s.alive = true;
      s.hp = MAX_HP;
      s.healUntil = 0;
      s.concealedUntil = now + 3000; // spawn protection
      // Ammo carries over; never respawn completely dry.
      s.ammo.pistol.reserve = Math.max(s.ammo.pistol.reserve, GUNS.pistol.mag);
      emit(ctx, "respawn", p.id, null);
    }
  }
  if (room.mode === "training" && room.status === "live" && !me.isBot && me.state.alive) {
    for (const bot of list.filter((p) => p.isBot && p.state.alive)) {
      const s = bot.state;
      if (s.botFireAt > now) continue;
      const first = s.botFireAt === 0;
      s.botFireAt = now + 20000 + Math.random() * 25000;
      if (!first && Math.random() < 0.45 && me.state.alive) damage(ctx, bot, me, 6 + Math.random() * 8, "pistol", "torso");
    }
  }
  checkWin(ctx);
}

export function sync(code: string, body: SyncRequest): Snapshot | { left: true } {
  const room = findRoom(code);
  const list = room.players;
  const me = list.find((p) => p.token === body.token);
  if (!me) throw new GameError("You are not in this room", 401);
  const now = Date.now();
  const ctx: Ctx = { room, list, now };

  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  me.lastSeen = now;
  me.lat = num(body.lat);
  me.lon = num(body.lon);
  me.heading = num(body.heading);
  if (Object.prototype.hasOwnProperty.call(WEAPONS, body.weapon)) me.weapon = body.weapon;
  room.updatedAt = now;

  let notice: string | undefined;
  for (const action of (Array.isArray(body.actions) ? body.actions : []).slice(0, 30)) {
    if (action?.t === "leave") {
      room.players = list.filter((p) => p !== me);
      const rest = room.players.filter((p) => !p.isBot);
      if (!rest.length) rooms.delete(room.code);
      else if (room.hostId === me.id) room.hostId = rest[0].id;
      return { left: true };
    }
    if (action) notice = apply(ctx, me, action) ?? notice;
  }

  // Hand the host role on if the host vanished.
  const host = list.find((p) => p.id === room.hostId);
  if (!host || now - host.lastSeen > 20_000) room.hostId = me.id;
  tick(ctx, me);

  let cursor = Number.isInteger(body.since) ? body.since : -1;
  let fresh: GameEvent[] = [];
  if (cursor < 0) cursor = room.events.at(-1)?.id ?? 0;
  else {
    fresh = room.events.filter((e) => e.id > cursor).slice(0, 100);
    cursor = fresh.at(-1)?.id ?? cursor;
  }

  const s = me.state;
  const recon = s.reconUntil > now;
  return {
    room: {
      code: room.code,
      name: room.name,
      mode: room.mode,
      status: room.status,
      hostId: room.hostId,
      killLimit: room.killLimit,
      winner: room.winner,
      timeLeft: Math.max(0, (room.endsAt ?? now) - now),
    },
    me: {
      id: me.id,
      team: me.team,
      hp: s.hp,
      alive: s.alive,
      respawnIn: s.alive ? 0 : Math.max(0, s.respawnAt - now),
      kills: me.kills,
      deaths: me.deaths,
      ammo: structuredClone(s.ammo) as Record<GunId, { mag: number; reserve: number }>,
      bandages: s.bandages,
      frags: s.frags,
      smokes: s.smokes,
      reconCharge: s.reconCharge,
      reconUsed: s.reconUsed,
      reconLeft: Math.max(0, s.reconUntil - now),
      healLeft: s.healUntil ? Math.max(0, s.healUntil - now) : 0,
    },
    players: list.map((p) => {
      // Positions are only disclosed to teammates, or while your recon pulse is active.
      const visible = recon || p.id === me.id || (room.mode === "tdm" && p.team === me.team);
      return {
        id: p.id,
        name: p.name,
        team: p.team,
        isBot: p.isBot,
        kills: p.kills,
        deaths: p.deaths,
        hp: p.state.hp,
        alive: p.state.alive,
        online: isOnline(p, now),
        concealed: p.state.concealedUntil > now,
        weapon: p.weapon,
        signature: body.sigs?.[p.id] === p.sigv ? null : p.signature,
        sigv: p.sigv,
        lat: visible ? p.lat : null,
        lon: visible ? p.lon : null,
      };
    }),
    events: fresh,
    cursor,
    notice,
  };
}
