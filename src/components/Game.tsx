import { useCallback, useEffect, useRef, useState } from "react";
import {
  BANDAGE_MS, GameEvent, GUNS, GunId, isGun, MELEE, MELEE_RANGE_M, MeleeId, RECON_KILLS, Snapshot, TEAM_NAMES, WeaponId, WEAPONS, Zone,
} from "@/lib/game/rules";
import { createVision, loadVision, Person, Vision, zoneAt } from "@/lib/client/vision";
import { PALETTE } from "@/lib/client/vision/tracker";
import { BLAST_RADIUS, BotInfo, createWorld, Difficulty, Drill, NadeKind, World } from "@/lib/client/world";
import { createViewmodel, Viewmodel } from "@/lib/client/viewmodel";
import { drawGhost, drawPerson, fx, toScreen, toVideo, View } from "@/lib/client/overlay";
import { bearingTo, openCamera, Sensors, startSensors } from "@/lib/client/sensors";
import { sfx, unlockAudio } from "@/lib/client/audio";
import { goImmersive } from "@/lib/client/device";
import type { Link } from "@/lib/client/net";
import Scoreboard from "./Scoreboard";

type Ammo = Record<GunId, { mag: number; reserve: number }>;
const relAngle = (a: number) => ((a + 540) % 360) - 180;
const DRILLS: Record<Drill, string> = { patrol: "PATROL", strafe: "STRAFE", range: "FIRING RANGE", surround: "360° SURROUND" };
const LEVELS: Difficulty[] = ["easy", "normal", "hard"];
const botColor = (index: number) => PALETTE[PALETTE.length - 1 - (index % PALETTE.length)];
const cycle = <T,>(list: T[], value: T) => list[(list.indexOf(value) + 1) % list.length];

export default function Game({ link, snap, melee, onLeave }: { link: Link; snap: Snapshot; melee: MeleeId; onLeave: () => void }) {
  const [deployed, setDeployed] = useState(false);
  const [loading, setLoading] = useState("");
  const [warning, setWarning] = useState("");
  const [weapon, setWeapon] = useState<WeaponId>("pistol");
  const [blade, setBlade] = useState<MeleeId>(melee);
  const [aiming, setAiming] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [, setTick] = useState(0);
  const [feed, setFeed] = useState<{ id: number; text: string }[]>([]);
  const [banner, setBanner] = useState("");
  const [marker, setMarker] = useState<{ n: number; head: boolean; dmg: number } | null>(null);
  const [hurt, setHurt] = useState(0);
  const [showScore, setShowScore] = useState(false);
  const [icons, setIcons] = useState<Partial<Record<WeaponId, string>>>({});

  const rootRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const arRef = useRef<HTMLCanvasElement>(null);
  const gunRef = useRef<HTMLCanvasElement>(null);
  const radarRef = useRef<HTMLCanvasElement>(null);
  const snapRef = useRef(snap);
  const weaponRef = useRef<WeaponId>("pistol");
  const aimRef = useRef(false);
  const ammoRef = useRef<Ammo>(structuredClone(snap.me.ammo));
  const lastShot = useRef(0);
  const nextAction = useRef(0);
  const vm = useRef<Viewmodel | null>(null);
  const sensors = useRef<Sensors | null>(null);
  const vision = useRef<Vision | null>(null);
  const world = useRef<World | null>(null);
  const worldRef = useRef<HTMLCanvasElement>(null);
  const people = useRef<Person[]>([]);
  const bots = useRef<BotInfo[]>([]);
  const cooking = useRef<NadeKind | null>(null);
  const dragFrom = useRef<{ x: number; y: number } | null>(null);
  /** Where each enemy last stood in the 3D world, so grenades hit them even while you look away. */
  const positions = useRef(new Map<number, { at: ReturnType<World["locate"]>; time: number }>());
  const training = snap.room.mode === "training";
  const [drill, setDrill] = useState<Drill>("patrol");
  const [level, setLevel] = useState<Difficulty>("normal");
  const [scanPeople, setScanPeople] = useState(true);
  const scanRef = useRef(true);
  scanRef.current = scanPeople;
  const stats = useRef({ shots: 0, hits: 0, heads: 0, streak: 0, best: 0, range: 0 });
  const tracker = useRef({ backend: "", count: 0, rate: 0 });
  const thumbs = useRef<Partial<Record<WeaponId, HTMLCanvasElement>>>({});
  const lastSeen = useRef(new Map<number, { x: number; y: number; h: number; heading: number | null; at: number; dist: number }>());
  const holdTimer = useRef<ReturnType<typeof setInterval>>(undefined);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const cleanup = useRef<(() => void)[]>([]);
  const mounted = useRef(true);

  snapRef.current = snap;
  // Server ammo wins, except while our own shots are still in flight.
  if (Date.now() - lastShot.current > 700) ammoRef.current = structuredClone(snap.me.ammo);

  const later = useCallback((ms: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.current.delete(t);
      fn();
    }, ms);
    timers.current.add(t);
  }, []);

  const view = useCallback((): View => {
    const el = rootRef.current!, v = videoRef.current!;
    const w = el.clientWidth, h = el.clientHeight;
    const gun = isGun(weaponRef.current) ? GUNS[weaponRef.current] : null;
    return { w, h, vw: v.videoWidth || w, vh: v.videoHeight || h, zoom: aimRef.current && gun ? gun.zoom : 1 };
  }, []);

  const isEnemy = useCallback((id?: number) => {
    const s = snapRef.current;
    const p = s.players.find((q) => q.id === id);
    return p && p.id !== s.me.id && p.alive && p.online && (s.room.mode !== "tdm" || p.team !== s.me.team) ? p : null;
  }, []);

  /** Enemy under the crosshair (nearest first): tracked people and training soldiers alike. */
  const aimTarget = useCallback((): { id: number; zone: Zone; distance: number } | null => {
    const v = view(), w = world.current;
    const c = toVideo(v, v.w / 2, v.h / 2);
    const person = people.current
      .filter((p) => isEnemy(p.playerId))
      .sort((a, b) => a.distance - b.distance)
      .map((p) => ({ id: p.playerId!, distance: p.distance, zone: zoneAt(p, c.x, c.y, v.vw / v.vh) }))
      .find((r): r is { id: number; distance: number; zone: Zone } => r.zone !== null && !w?.smoked(w.eye, w.locate(v.w / 2, v.h / 2, r.distance)));
    const bot = w?.hit();
    if (bot && isEnemy(bot.id) && (!person || bot.distance < person.distance)) return bot;
    return person ?? null;
  }, [view, isEnemy]);

  const canAct = () => snapRef.current.room.status === "live" && snapRef.current.me.alive;

  const equip = useCallback((id: WeaponId) => {
    if (weaponRef.current === id) return;
    weaponRef.current = id;
    link.presence.weapon = id;
    setWeapon(id);
    setAiming((aimRef.current = false));
    setReloading(false);
    nextAction.current = Date.now() + 450;
    void vm.current?.equip(id);
  }, [link]);

  const reload = useCallback(() => {
    const id = weaponRef.current;
    if (!canAct() || !isGun(id) || Date.now() < nextAction.current) return;
    const gun = GUNS[id], a = ammoRef.current[id];
    const take = Math.min(gun.mag - a.mag, a.reserve);
    if (take <= 0) return;
    nextAction.current = Date.now() + gun.reload;
    lastShot.current = Date.now();
    a.mag += take;
    a.reserve -= take;
    setReloading(true);
    setAiming((aimRef.current = false));
    vm.current?.play("reload", gun.reload / 1000);
    sfx.reload();
    link.send({ t: "reload", weapon: id });
    later(gun.reload, () => setReloading(false));
  }, [link, later]);

  const attack = useCallback(() => {
    const id = weaponRef.current;
    const now = Date.now();
    if (!canAct() || now < nextAction.current) return;
    const v = view();
    if (isGun(id)) {
      const a = ammoRef.current[id];
      if (a.mag <= 0) {
        if (a.reserve > 0) reload();
        else {
          sfx.empty();
          nextAction.current = now + 300;
          setBanner("OUT OF AMMO — switch weapon or go melee");
          later(1500, () => setBanner(""));
        }
        return;
      }
      a.mag -= 1;
      lastShot.current = now;
      nextAction.current = now + GUNS[id].interval;
      vm.current?.play("fire", id === "rifle" ? 0.4 : 0.14);
      if (id === "rifle") sfx.rifle();
      else sfx.pistol();
      navigator.vibrate?.(id === "rifle" ? 80 : 30);
      const hit = aimTarget();
      link.send({ t: "shot", weapon: id, target: hit?.id, zone: hit?.zone });
      const k = stats.current;
      k.shots += 1;
      if (hit && !isEnemy(hit.id)?.concealed) {
        k.hits += 1;
        k.streak += 1;
        k.best = Math.max(k.best, k.streak);
        k.range = hit.distance;
        if (hit.zone === "head") k.heads += 1;
        world.current?.flashBot(hit.id);
        fx.blood(v.w / 2, v.h / 2, hit.zone === "head");
      } else k.streak = 0;
      setTick((n) => n + 1);
    } else {
      nextAction.current = now + MELEE[id].interval;
      vm.current?.play("swing");
      sfx.swing();
      later(170, () => {
        const centre = v.w / 2;
        const inFront = [
          ...people.current
            .filter((p) => isEnemy(p.playerId))
            .map((p) => ({ id: p.playerId!, distance: p.distance, left: toScreen(v, p.box.x0, 0).x, right: toScreen(v, p.box.x1, 0).x })),
          ...bots.current.filter((b) => b.onScreen && isEnemy(b.id)).map((b) => ({ id: b.id, distance: b.distance, left: b.x - 50, right: b.x + 50 })),
        ];
        const hit = inFront
          .filter((t) => t.distance <= MELEE_RANGE_M && t.left < centre + 60 && t.right > centre - 60)
          .sort((a, b) => a.distance - b.distance)[0];
        link.send({ t: "melee", weapon: id, target: hit?.id, zone: aimTarget()?.zone ?? "torso" });
        if (hit) {
          sfx.slash();
          world.current?.flashBot(hit.id);
          fx.blood(centre, v.h / 2, true);
        }
      });
    }
  }, [view, reload, aimTarget, isEnemy, link, later]);

  const shake = (strength: number) =>
    rootRef.current?.animate(
      Array.from({ length: 10 }, (_, i) => ({ transform: `translate(${(Math.random() - 0.5) * strength * (1 - i / 10)}px, ${(Math.random() - 0.5) * strength * (1 - i / 10)}px)` })),
      { duration: 450 },
    );

  const detonate = useCallback((at: ReturnType<World["locate"]>) => {
    const w = world.current;
    if (!w) return;
    w.explode(at);
    sfx.boom();
    const near = Math.max(0, 1 - at.distanceTo(w.eye) / 14);
    navigator.vibrate?.([60 + near * 120, 40, 80 + near * 160]);
    shake(6 + near * 30);
    const where = new Map<number, ReturnType<World["locate"]>>();
    for (const [id, seen] of positions.current) if (performance.now() - seen.time < 5000) where.set(id, seen.at);
    for (const bot of w.botPositions()) where.set(bot.id, bot.position);
    const targets = [...where]
      .filter(([id]) => isEnemy(id))
      .map(([id, p]) => ({ id, factor: 1 - Math.hypot(p.x - at.x, p.z - at.z) / BLAST_RADIUS }))
      .filter((t) => t.factor > 0);
    targets.forEach((t) => w.flashBot(t.id));
    link.send({ t: "explode", targets });
  }, [link, isEnemy]);

  /** Press: pull the pin and show where it will land. */
  const cook = useCallback((kind: NadeKind) => {
    const me = snapRef.current.me;
    if (!canAct() || cooking.current || !world.current || Date.now() < nextAction.current) return;
    if ((kind === "frag" ? me.frags : me.smokes) <= 0) {
      sfx.empty();
      return;
    }
    clearInterval(holdTimer.current);
    cooking.current = kind;
    setAiming((aimRef.current = false));
    vm.current?.play(kind === "frag" ? "cook" : "cookSmoke");
    world.current.aim(kind);
    sfx.pin();
  }, []);

  const cancelThrow = useCallback(() => {
    if (!cooking.current) return;
    cooking.current = null;
    world.current?.aim(null);
    vm.current?.idle();
  }, []);

  /** Release: throw along the previewed arc. */
  const releaseThrow = useCallback(() => {
    const kind = cooking.current;
    if (!kind) return;
    if (!canAct()) return cancelThrow();
    cooking.current = null;
    nextAction.current = Date.now() + 700;
    world.current?.aim(null);
    vm.current?.play(kind === "frag" ? "throw" : "smoke");
    sfx.swing();
    link.send(kind === "frag" ? { t: "throw" } : { t: "smoke" });
    world.current?.throwNade(kind, (at) => {
      if (kind === "frag") return detonate(at);
      world.current?.smoke(at);
      sfx.smoke();
    });
  }, [link, detonate, cancelThrow]);

  const bandage = useCallback(() => {
    const me = snapRef.current.me;
    if (!canAct() || me.bandages <= 0 || me.hp >= 100 || me.healLeft > 0 || Date.now() < nextAction.current) return;
    nextAction.current = Date.now() + BANDAGE_MS;
    setAiming((aimRef.current = false));
    vm.current?.play("bandage");
    sfx.bandage();
    link.send({ t: "bandage" });
  }, [link]);

  const inspect = useCallback(() => {
    if (vm.current?.busy() || Date.now() < nextAction.current) return;
    setAiming((aimRef.current = false));
    vm.current?.play("inspect");
    sfx.empty();
  }, []);

  const recon = useCallback(() => {
    const me = snapRef.current.me;
    if (!canAct() || me.reconUsed || me.reconCharge < RECON_KILLS) return;
    sfx.recon();
    link.send({ t: "recon" });
  }, [link]);

  const toggleAim = useCallback(() => {
    if (isGun(weaponRef.current)) setAiming((aimRef.current = !aimRef.current));
  }, []);

  const release = () => clearInterval(holdTimer.current);
  const press = () => {
    release();
    attack();
    const id = weaponRef.current;
    if (isGun(id) && GUNS[id].auto) holdTimer.current = setInterval(attack, 30);
  };

  // ---- server events → effects ----
  useEffect(
    () =>
      link.subscribe((events: GameEvent[], s) => {
        const name = (id: number | null) => s.players.find((p) => p.id === id)?.name ?? "?";
        const v = view();
        for (const e of events) {
          const mine = e.actorId === s.me.id, onMe = e.targetId === s.me.id;
          if (e.type === "hit" && onMe) {
            sfx.hurt();
            navigator.vibrate?.(180);
            fx.screenBlood(v.w, v.h, Number(e.data.dmg));
            setHurt((n) => n + 1);
          } else if (e.type === "hit" && mine) {
            const head = e.data.zone === "head";
            if (head) sfx.headshot();
            else sfx.hit();
            setMarker({ n: e.id, head, dmg: Number(e.data.dmg) });
            later(500, () => setMarker((m) => (m?.n === e.id ? null : m)));
          } else if (e.type === "kill") {
            const w = String(e.data.weapon);
            const label = w === "frag" ? "Frag" : (WEAPONS[w as WeaponId]?.name ?? w);
            setFeed((f) => [...f.slice(-3), { id: e.id, text: `${name(e.actorId)}  ⟶ ${label}${e.data.zone === "head" ? " ☠HS" : ""} ⟶  ${name(e.targetId)}` }]);
            later(5000, () => setFeed((f) => f.filter((x) => x.id !== e.id)));
            if (mine) {
              sfx.kill();
              setBanner(`ELIMINATED ${name(e.targetId)} · AMMO RESUPPLIED`);
              later(2500, () => setBanner(""));
            }
          } else if (e.type === "smoke" && !mine) {
            const seen = e.actorId === null ? undefined : positions.current.get(e.actorId);
            if (seen && performance.now() - seen.time < 4000) {
              world.current?.smoke(seen.at);
              sfx.smoke();
            }
          } else if (e.type === "respawn" && mine) {
            ammoRef.current = structuredClone(s.me.ammo);
          } else if (e.type === "start") {
            fx.clear();
            world.current?.reset();
            positions.current.clear();
            lastSeen.current.clear();
          }
        }
      }),
    [link, view, later],
  );

  // ---- keyboard (laptop) ----
  useEffect(() => {
    if (!deployed) return;
    const down = (e: KeyboardEvent) => {
      const look: Record<string, [number, number]> = { ArrowLeft: [25, 0], ArrowRight: [-25, 0], ArrowUp: [0, 20], ArrowDown: [0, -20] };
      if (look[e.code]) {
        e.preventDefault();
        world.current?.drag(...look[e.code]);
        return;
      }
      if (e.repeat) return;
      const map: Record<string, () => void> = {
        Space: press, KeyR: reload, KeyQ: toggleAim, KeyG: () => cook("frag"), KeyT: () => cook("smoke"), KeyH: bandage, KeyF: inspect, KeyE: recon,
        Digit1: () => equip("rifle"), Digit2: () => equip("pistol"), Digit3: () => equip("auto"), Digit4: () => equip(blade),
        Tab: () => setShowScore(true),
      };
      if (map[e.code]) e.preventDefault(), map[e.code]();
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") release();
      if ((e.code === "KeyG" && cooking.current === "frag") || (e.code === "KeyT" && cooking.current === "smoke")) releaseThrow();
      if (e.code === "Tab") setShowScore(false);
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", release);
    };
  });

  useEffect(() => {
    const pending = timers.current;
    const stops = cleanup.current;
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearInterval(holdTimer.current);
      pending.forEach(clearTimeout);
      stops.splice(0).forEach((f) => f());
    };
  }, []);

  useEffect(() => {
    const stop = () => {
      clearInterval(holdTimer.current);
      cancelThrow();
    };
    const portrait = window.matchMedia("(orientation: portrait)");
    document.addEventListener("visibilitychange", stop);
    portrait.addEventListener?.("change", stop);
    return () => {
      document.removeEventListener("visibilitychange", stop);
      portrait.removeEventListener?.("change", stop);
    };
  }, [cancelThrow]);

  // ---- deploy: permissions, camera, models, render loop ----
  async function deploy() {
    unlockAudio();
    sensors.current = startSensors();
    cleanup.current.push(() => sensors.current?.stop());
    void goImmersive();
    navigator.wakeLock?.request("screen").then((l) => cleanup.current.push(() => void l.release())).catch(() => {});

    setLoading("Opening camera…");
    try {
      const stopCamera = await openCamera(videoRef.current!);
      if (!mounted.current) return stopCamera();
      cleanup.current.push(stopCamera);
    } catch (e) {
      setWarning(e instanceof Error && e.message.includes("HTTPS") ? e.message : "No camera access — running without a camera feed.");
    }
    setLoading("Loading photoscanned weapons…");
    try {
      const viewmodel = await createViewmodel(gunRef.current!);
      if (!mounted.current) return viewmodel.dispose();
      vm.current = viewmodel;
      cleanup.current.push(() => vm.current?.dispose());
      thumbs.current = await vm.current.thumbnails(["rifle", "pistol", "auto", "katana", "machete", "hatchet", "bat"]);
      setIcons(Object.fromEntries(Object.entries(thumbs.current).map(([k, c]) => [k, c.toDataURL()])));
      link.presence.weapon = weaponRef.current = "pistol";
    } catch (e) {
      console.error(e);
      setWarning("3D weapons unavailable: WebGL could not start on this device.");
    }
    try {
      const w = createWorld(worldRef.current!);
      world.current = w;
      cleanup.current.push(() => w.dispose());
    } catch (e) {
      console.error(e);
    }
    setLoading("Loading AI tracker (large download the first time)…");
    try {
      tracker.current.backend = await loadVision((m) => mounted.current && setLoading(m));
      if (!mounted.current) return;
      const session = createVision();
      vision.current = session;
      cleanup.current.push(() => session.close());
    } catch (e) {
      console.error(e);
      setWarning(`Body tracking failed to load — real players cannot be detected on this device. ${e instanceof Error ? e.message : ""}`);
    }
    if (!mounted.current) return;
    setLoading("");
    setDeployed(true);
    startLoop();
  }

  function startLoop() {
    const lum = document.createElement("canvas");
    lum.width = lum.height = 8;
    const lctx = lum.getContext("2d", { willReadFrequently: true })!;
    let raf = 0, prev = performance.now(), nextLight = 0;
    cleanup.current.push(() => cancelAnimationFrame(raf));

    const frame = (t: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, Math.max(0, (t - prev) / 1000));
      prev = t;
      const canvas = arRef.current, video = videoRef.current;
      if (!canvas || !video) return;
      const s = snapRef.current, v = view(), sen = sensors.current!, w = world.current;
      Object.assign(link.presence, { lat: sen.lat, lon: sen.lon, heading: sen.heading });
      if (cooking.current && !canAct()) cancelThrow();

      // 3D world first: everything else measures against the same camera.
      if (w) {
        w.orient(sen.orientation);
        w.syncBots(s.players.filter((p) => p.isBot).map((p, i) => ({ id: p.id, alive: p.alive, color: botColor(i) })));
        // Match the lens: a phone's long side covers about 66°.
        const focal = 0.77 * Math.max(v.vw, v.vh) * Math.max(v.w / v.vw, v.h / v.vh) * v.zoom;
        w.update(dt, (2 * Math.atan(v.h / 2 / focal) * 180) / Math.PI);
        bots.current = w.botInfo();
      }

      const humans = s.players.filter((p) => !p.isBot).sort((a, b) => a.id - b.id);
      if (vision.current && scanRef.current) {
        try {
          people.current = vision.current.update(video, humans, humans.filter((p) => p.id !== s.me.id && p.online));
        } catch (e) {
          console.error(e);
        }
      } else people.current = [];
      const trackingError = vision.current?.error();
      if (trackingError) {
        setWarning(`Body tracking failed — real players cannot be detected on this device. ${trackingError}`);
        vision.current = null;
      }
      tracker.current.count = people.current.length;
      tracker.current.rate = vision.current?.rate() ?? 0;

      if (t > nextLight && video.videoWidth) {
        nextLight = t + 700;
        lctx.drawImage(video, 0, 0, 8, 8);
        const d = lctx.getImageData(0, 0, 8, 8).data;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) sum += d[i] * 0.3 + d[i + 1] * 0.6 + d[i + 2] * 0.1;
        vm.current?.setLight(sum / 64 / 255);
      }

      const dpr = Math.min(1.5, window.devicePixelRatio);
      if (canvas.width !== Math.round(v.w * dpr)) canvas.width = Math.round(v.w * dpr);
      if (canvas.height !== Math.round(v.h * dpr)) canvas.height = Math.round(v.h * dpr);
      const ctx = canvas.getContext("2d")!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, v.w, v.h);
      video.style.transform = `scale(${v.zoom})`;

      const recon = s.me.reconLeft > 0;
      const centre = toVideo(v, v.w / 2, v.h / 2);
      const focused = people.current
        .filter((p) => centre.x > p.box.x0 && centre.x < p.box.x1 && centre.y > p.box.y0 && centre.y < p.box.y1)
        .sort((a, b) => a.distance - b.distance)[0];
      // Farthest first, so nearer people are drawn on top.
      for (const person of [...people.current].sort((a, b) => b.distance - a.distance)) {
        const player = s.players.find((p) => p.id === person.playerId);
        const ally = !!player && s.room.mode === "tdm" && player.team === s.me.team;
        drawPerson(ctx, v, person, { player, ally, recon, focused: person === focused, time: t, weapon: player ? thumbs.current[player.weapon] : undefined });
        if (player && person.alpha > 0.7) {
          const x = (person.box.x0 + person.box.x1) / 2;
          lastSeen.current.set(player.id, { x, y: person.box.y1, h: person.box.y1 - person.box.y0, heading: sen.heading, at: t, dist: person.distance });
          if (w) {
            const c = toScreen(v, x, (person.box.y0 + person.box.y1) / 2);
            positions.current.set(player.id, { at: w.locate(c.x, c.y, person.distance), time: t });
          }
        }
      }
      drawBots(ctx, s, v);

      if (recon) {
        const visible = new Set([...people.current.map((p) => p.playerId), ...bots.current.filter((b) => b.onScreen).map((b) => b.id)]);
        const lost: string[] = [];
        for (const p of s.players) {
          if (p.isBot || !isEnemy(p.id) || visible.has(p.id)) continue;
          const seen = lastSeen.current.get(p.id);
          if (p.lat !== null && p.lon !== null && sen.lat !== null && sen.lon !== null && sen.heading !== null) {
            const { bearing, meters } = bearingTo(sen.lat, sen.lon, p.lat, p.lon);
            const rel = relAngle(bearing - sen.heading);
            const x = Math.max(40, Math.min(v.w - 40, v.w / 2 + (rel / 35) * (v.w / 2)));
            const edge = Math.abs(rel) > 35 ? (rel > 0 ? " ▶▶" : " ◀◀") : "";
            drawGhost(ctx, x, v.h * 0.68, Math.max(60, Math.min(v.h * 0.4, (v.h * 1.6) / Math.max(3, meters))), p.name + edge, `GPS ≈ ${Math.round(meters)}m`);
          } else if (seen) {
            const c = toScreen(v, seen.x, seen.y);
            const shift = seen.heading !== null && sen.heading !== null ? (relAngle(seen.heading - sen.heading) / 70) * v.w : 0;
            const h = toScreen(v, 0, seen.h).y - toScreen(v, 0, 0).y;
            drawGhost(ctx, Math.max(40, Math.min(v.w - 40, c.x + shift)), c.y, h, p.name, `LAST SEEN ${Math.round((t - seen.at) / 1000)}s AGO`);
          } else lost.push(p.name);
        }
        // Scan sweep
        const y = (t / 6) % v.h;
        ctx.fillStyle = "rgba(251,146,60,0.25)";
        ctx.fillRect(0, y, v.w, 2);
        if (lost.length) {
          ctx.textAlign = "center";
          ctx.fillStyle = "#fdba74";
          ctx.font = "11px ui-monospace, monospace";
          ctx.fillText(`NO SIGNAL (no GPS / never sighted): ${lost.join(", ")}`, v.w / 2, 92);
        }
      }

      fx.step(ctx, dt);
      drawRadar(s, sen, t);
      const scoped = aimRef.current && weaponRef.current === "rifle";
      vm.current?.render(dt, t / 1000, sen.swayX, sen.swayY, aimRef.current, scoped || !s.me.alive);
    };
    raf = requestAnimationFrame(frame);
  }

  /** Name tags over training soldiers, and arrows to the ones outside your view. */
  function drawBots(ctx: CanvasRenderingContext2D, s: Snapshot, v: View) {
    ctx.textAlign = "center";
    ctx.font = "bold 11px ui-sans-serif, system-ui";
    for (const b of bots.current) {
      const p = s.players.find((q) => q.id === b.id);
      if (!p) continue;
      if (b.onScreen) {
        const y = Math.max(60, b.top - 8);
        ctx.fillStyle = "rgba(0,0,0,0.6)";
        ctx.fillRect(b.x - 34, y - 12, 68, 19);
        ctx.fillStyle = b.color;
        ctx.fillText(`${p.name.replace("-BOT", "")} ${Math.round(b.distance)}m`, b.x, y);
        ctx.fillRect(b.x - 30, y + 3, 0.6 * p.hp, 3);
      } else {
        const side = b.bearing > 0 ? 1 : -1;
        const x = v.w / 2 + side * (v.w / 2 - 26);
        const y = v.h * 0.42 + Math.min(1, Math.abs(b.bearing) / Math.PI) * v.h * 0.16;
        ctx.fillStyle = b.color;
        ctx.beginPath();
        ctx.moveTo(x + side * 14, y);
        ctx.lineTo(x - side * 6, y - 11);
        ctx.lineTo(x - side * 6, y + 11);
        ctx.fill();
      }
    }
  }

  function drawRadar(s: Snapshot, sen: Sensors, t: number) {
    const c = radarRef.current;
    if (!c) return;
    const g = c.getContext("2d")!;
    const r = c.width / 2;
    g.clearRect(0, 0, c.width, c.height);
    g.save();
    g.translate(r, r);
    g.fillStyle = "rgba(5,15,12,0.65)";
    g.strokeStyle = "rgba(110,255,190,0.5)";
    g.lineWidth = 2;
    for (const k of [0.96, 0.62, 0.3]) {
      g.beginPath();
      g.arc(0, 0, r * k, 0, Math.PI * 2);
      if (k > 0.9) g.fill();
      g.stroke();
    }
    const sweep = (t / 500) % (Math.PI * 2);
    g.beginPath();
    g.moveTo(0, 0);
    g.arc(0, 0, r * 0.95, sweep, sweep + 0.5);
    g.fillStyle = "rgba(110,255,190,0.18)";
    g.fill();
    const heading = sen.heading ?? 0;
    g.fillStyle = "#fff";
    g.font = "bold 16px ui-sans-serif";
    g.textAlign = "center";
    const north = (-heading * Math.PI) / 180;
    g.fillText("N", Math.sin(north) * r * 0.8, -Math.cos(north) * r * 0.8 + 6);
    for (const p of s.players) {
      if (p.id === s.me.id || !p.alive || p.lat === null || p.lon === null || sen.lat === null || sen.lon === null) continue;
      const { bearing, meters } = bearingTo(sen.lat, sen.lon, p.lat, p.lon);
      const a = ((bearing - heading) * Math.PI) / 180, d = Math.min(1, meters / 40) * r * 0.85;
      g.fillStyle = s.room.mode === "tdm" && p.team === s.me.team ? "#22d3ee" : "#fb923c";
      g.beginPath();
      g.arc(Math.sin(a) * d, -Math.cos(a) * d, 6, 0, Math.PI * 2);
      g.fill();
    }
    for (const b of bots.current) {
      const d = Math.min(1, b.distance / 16) * r * 0.85;
      g.fillStyle = b.color;
      g.beginPath();
      g.arc(Math.sin(b.bearing) * d, -Math.cos(b.bearing) * d, 7, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = "#fde047";
    g.beginPath();
    g.moveTo(0, -10);
    g.lineTo(7, 8);
    g.lineTo(-7, 8);
    g.fill();
    g.restore();
  }

  const { me, room } = snap;
  const gunId = isGun(weapon) ? weapon : null;
  const ammo = gunId ? ammoRef.current[gunId] : null;
  const alive = snap.players.filter((p) => p.alive && p.online).length;
  const scoped = aiming && weapon === "rifle";
  const mins = `${Math.floor(room.timeLeft / 60000)}:${String(Math.floor(room.timeLeft / 1000) % 60).padStart(2, "0")}`;
  const score =
    room.mode === "tdm"
      ? [0, 1].map((t) => `${TEAM_NAMES[t]} ${snap.players.filter((p) => p.team === t).reduce((a, p) => a + p.kills, 0)}`).join("  ·  ")
      : `GOAL ${room.killLimit}`;
  const reconReady = !me.reconUsed && me.reconCharge >= RECON_KILLS;
  const tap = (fn: () => void) => (e: React.PointerEvent) => {
    e.preventDefault();
    fn();
  };

  const slot = (id: WeaponId, label: string, count: string, onTap: () => void) => (
    <button key={label} onPointerDown={tap(onTap)} className={`hud-slot ${weapon === id ? "hud-slot-on" : ""}`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {icons[id] && <img src={icons[id]} alt="" className="h-[min(2.25rem,7vh)] w-full object-contain" />}
      <span className="flex justify-between gap-1 text-[9px] uppercase">
        <span className="truncate">{label}</span>
        <b>{count}</b>
      </span>
    </button>
  );

  return (
    <div ref={rootRef} onContextMenu={(e) => e.preventDefault()} className="fixed inset-0 touch-none select-none overflow-hidden bg-[radial-gradient(circle_at_50%_40%,#334155,#020617)] text-white">
      <video ref={videoRef} playsInline muted className="absolute inset-0 h-full w-full object-cover" />
      <canvas ref={worldRef} className="pointer-events-none absolute inset-0 h-full w-full" />
      <canvas
        ref={arRef}
        className="absolute inset-0 h-full w-full"
        onPointerDown={(e) => {
          dragFrom.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const from = dragFrom.current;
          if (!from) return;
          world.current?.drag(e.clientX - from.x, e.clientY - from.y);
          dragFrom.current = { x: e.clientX, y: e.clientY };
        }}
        onPointerUp={() => (dragFrom.current = null)}
        onPointerCancel={() => (dragFrom.current = null)}
      />
      <canvas ref={gunRef} className="pointer-events-none absolute inset-0 h-full w-full" />

      {!deployed && (
        <div className="safe-pad absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 overflow-y-auto bg-black/85 text-center">
          <h2 className="font-display text-3xl font-black tracking-widest text-amber-400">MATCH IS LIVE</h2>
          <p className="max-w-md text-sm text-zinc-300">Allow camera, motion and location. Hold the phone sideways, play in a clear area, watch your step, and never point at strangers or into traffic.</p>
          <button onClick={deploy} disabled={!!loading} className="btn-primary px-10 py-3 text-xl">{loading || "DEPLOY"}</button>
          <button onClick={onLeave} className="text-xs text-zinc-400 underline">Leave room</button>
        </div>
      )}

      {deployed && (
        <>
          {scoped && <div className="scope pointer-events-none absolute inset-0" />}
          {hurt > 0 && <div key={hurt} className="hurt pointer-events-none absolute inset-0" />}
          {me.alive && me.hp < 35 && <div className="lowhp pointer-events-none absolute inset-0" />}

          {/* crosshair + hit marker stay at the true screen centre */}
          <div className="pointer-events-none absolute left-1/2 top-1/2 h-0 w-0">
            {!scoped && <div className={gunId ? "crosshair" : "crosshair crosshair-melee"} />}
            {marker && (
              <>
                <div className={`hitmarker ${marker.head ? "hitmarker-head" : ""}`} />
                <div key={marker.n} className="dmg absolute left-5 top-[-34px] whitespace-nowrap text-sm font-black">{marker.head ? "HEADSHOT " : ""}-{marker.dmg}</div>
              </>
            )}
          </div>

          {/* everything else stays clear of notches and rounded corners */}
          <div className="hud-safe">
            <canvas ref={radarRef} width={220} height={220} className="absolute left-0 top-0 aspect-square w-[min(8rem,24vh)]" />
            <div className="absolute left-1/2 top-0 flex -translate-x-1/2 items-center gap-3 rounded bg-black/55 px-4 py-0.5 text-center">
              <div><b className="text-base text-amber-300">{alive}</b><div className="text-[9px] text-zinc-300">ALIVE</div></div>
              <div><b className="font-mono text-base">{training ? "∞" : mins}</b><div className="whitespace-nowrap text-[9px] text-zinc-300">{training ? "PRACTICE" : score}</div></div>
              <div><b className="text-base text-red-400">{me.kills}</b><div className="text-[9px] text-zinc-300">KILLS</div></div>
            </div>
            {training && (
              <div className="pointer-events-none absolute left-[min(8.5rem,26vh)] top-0 rounded bg-black/55 px-2 py-0.5 text-[10px] font-bold leading-tight text-zinc-200">
                ACC {stats.current.shots ? Math.round((stats.current.hits / stats.current.shots) * 100) : 0}% · HS {stats.current.heads}
                <br />
                STREAK {stats.current.streak} (best {stats.current.best})
                <br />
                LAST HIT {stats.current.range ? `${stats.current.range.toFixed(1)}m` : "—"}
              </div>
            )}
            <div className="absolute left-0 top-[min(8.4rem,25vh)] flex w-32 flex-col items-start gap-1 text-[10px] font-bold">
              {scanPeople && tracker.current.backend && (
                <div className="pointer-events-none whitespace-nowrap rounded bg-black/55 px-1.5 text-[9px] text-emerald-300">
                  ◎ {tracker.current.count} TRACKED · {tracker.current.backend} · {Math.round(tracker.current.rate)}/s
                </div>
              )}
              {training && (
                <>
                  <button className="hud-chip" onClick={() => { const next = cycle(Object.keys(DRILLS) as Drill[], drill); setDrill(next); world.current?.setDrill(next, level); }}>DRILL: {DRILLS[drill]} ▸</button>
                  <button className="hud-chip" onClick={() => { const next = cycle(LEVELS, level); setLevel(next); world.current?.setDrill(drill, next); }}>LEVEL: {level.toUpperCase()} ▸</button>
                  <button className="hud-chip" onClick={() => setScanPeople((on) => !on)}>PEOPLE SCAN: {scanPeople ? "ON" : "OFF"}</button>
                </>
              )}
            </div>
            <div className="absolute right-0 top-0 flex gap-1.5">
              <button className="hud-mini" onClick={() => void goImmersive()} aria-label="Fullscreen">⛶</button>
              <button className="hud-mini" onClick={() => setShowScore((v) => !v)}>SCORE</button>
              <button className="hud-mini" onClick={onLeave}>EXIT</button>
            </div>
            <div className="pointer-events-none absolute right-0 top-9 space-y-1 text-right text-[10px]">
              {feed.map((f) => <div key={f.id} className="rounded bg-black/55 px-2 py-0.5">{f.text}</div>)}
            </div>
            <div className="pointer-events-none absolute inset-x-0 top-[20%] text-center">
              {banner && <span className="rounded bg-black/60 px-3 py-1 text-sm font-black tracking-wider text-amber-300">{banner}</span>}
              {warning && <p className="mx-auto mt-1 max-w-md text-[11px] text-amber-200/90">{warning}</p>}
              {!link.online && <p className="text-sm font-bold text-red-400">RECONNECTING…</p>}
            </div>

            {/* left thumb: consumables + ability */}
            <div className="absolute bottom-0 left-0 grid grid-cols-2 gap-2">
              <button className="hud-round" onPointerDown={tap(bandage)}>✚<small>HEAL {me.bandages}</small></button>
              {(["frag", "smoke"] as const).map((kind) => (
                <button
                  key={kind}
                  className="hud-round"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    cook(kind);
                  }}
                  onPointerUp={releaseThrow}
                  onPointerCancel={cancelThrow}
                >
                  {kind === "frag" ? "✹" : "☁"}
                  <small>{kind === "frag" ? `FRAG ${me.frags}` : `SMOKE ${me.smokes}`}</small>
                </button>
              ))}
              <button className={`hud-round ${reconReady ? "recon-ready" : ""} ${me.reconUsed && !me.reconLeft ? "opacity-35" : ""}`} onPointerDown={tap(recon)}>
                ◉<small>{me.reconLeft ? `${Math.ceil(me.reconLeft / 1000)}s` : me.reconUsed ? "SPENT" : reconReady ? "RECON!" : `RECON ${me.reconCharge}/${RECON_KILLS}`}</small>
              </button>
            </div>

            {/* right thumb: fire cluster */}
            <div className="absolute bottom-0 right-0 h-40 w-40">
              <button className="hud-round absolute bottom-0 left-0" onPointerDown={tap(reload)}>↻<small>RELOAD</small></button>
              <button className={`hud-round absolute left-2 top-4 ${aiming ? "!border-amber-300 !bg-amber-400/30" : ""}`} onPointerDown={tap(toggleAim)}>⌖<small>AIM</small></button>
              <button className="hud-round absolute right-2 top-0" onPointerDown={tap(inspect)}>⟳<small>INSPECT</small></button>
              <button className="fire-btn absolute bottom-0 right-0" onPointerDown={tap(press)} onPointerUp={release} onPointerLeave={release} onPointerCancel={release}>
                {gunId ? "FIRE" : "STRIKE"}
              </button>
            </div>

            {/* bottom centre: health + weapons, fitted between the two thumbs */}
            <div className="absolute bottom-0 left-[7.5rem] right-[10.5rem] flex justify-center">
              <div className="w-full max-w-md">
                {me.healLeft > 0 && <div className="mb-1 text-center text-xs font-bold text-emerald-300">APPLYING BANDAGE {(me.healLeft / 1000).toFixed(1)}s</div>}
                <div className="flex items-end justify-between text-xs font-bold [text-shadow:0_1px_3px_#000]">
                  <span>HP {me.hp}</span>
                  <span className="font-mono text-xl">
                    {reloading ? <span className="text-sm text-amber-300">RELOADING</span> : ammo ? <>{ammo.mag}<span className="text-sm text-zinc-300"> / {ammo.reserve}</span></> : "∞"}
                  </span>
                </div>
                <div className="mb-1 h-2 -skew-x-12 overflow-hidden border border-white/40 bg-black/60">
                  <div className={`h-full transition-all ${me.hp > 35 ? "bg-gradient-to-r from-lime-300 to-white" : "bg-red-500"}`} style={{ width: `${me.hp}%` }} />
                </div>
                <div className="grid grid-cols-4 gap-1">
                  {(["rifle", "pistol", "auto"] as const).map((id) => slot(id, GUNS[id].name, `${ammoRef.current[id].mag + ammoRef.current[id].reserve}`, () => equip(id)))}
                  {slot(isGun(weapon) ? blade : weapon, MELEE[blade].name, "⇆", () => {
                    if (isGun(weaponRef.current)) return equip(blade);
                    const ids = Object.keys(MELEE) as MeleeId[];
                    const next = ids[(ids.indexOf(blade) + 1) % ids.length];
                    setBlade(next);
                    equip(next);
                  })}
                </div>
              </div>
            </div>
          </div>

          {!me.alive && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-red-950/60">
              <div className="font-display text-4xl font-black tracking-widest text-red-400">YOU ARE DOWN</div>
              <div className="mt-2 text-lg">Lower your phone · respawn in {Math.ceil(me.respawnIn / 1000)}s</div>
            </div>
          )}
        </>
      )}
      {showScore && <Scoreboard snap={snap} onClose={() => setShowScore(false)} />}
    </div>
  );
}
