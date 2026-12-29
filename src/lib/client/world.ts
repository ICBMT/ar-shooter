// The 3D world laid over the camera: training soldiers, thrown grenades, smoke and explosions.
// Everything is anchored in space using the phone's gyroscope (or mouse/touch dragging without one),
// so what you drop stays where it landed while you look around.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { asset } from "./device";
import type { Zone } from "@/lib/game/rules";

export const EYE = 1.5; // metres above the floor
export const BLAST_RADIUS = 6;
const SMOKE_RADIUS = 2.4;
const SMOKE_LIFE = 8;
const FUSE = { frag: 2.6, smoke: 1.3 };

export type Drill = "patrol" | "strafe" | "range" | "surround";
export type Difficulty = "easy" | "normal" | "hard";
export type NadeKind = "frag" | "smoke";
export type BotInfo = { id: number; x: number; top: number; distance: number; onScreen: boolean; bearing: number; color: string };

type Bot = {
  id: number;
  color: string;
  root: THREE.Group;
  body: THREE.Group;
  legs: { hip: THREE.Group; knee: THREE.Group }[];
  material: THREE.ShaderMaterial;
  edge: THREE.ShaderMaterial;
  hitboxes: THREE.Mesh[];
  alive: boolean;
  fall: number; // 0 standing → 1 down
  spawn: number; // 0 → 1 materialising
  flash: number;
  goal: THREE.Vector3;
  wait: number;
  phase: number;
  crouch: number;
  crouching: boolean;
};

const DEG = Math.PI / 180;
const rand = (a: number, b: number) => a + Math.random() * (b - a);

function softTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const x = c.getContext("2d")!;
  for (let i = 0; i < 26; i++) {
    const px = 64 + rand(-26, 26), py = 64 + rand(-26, 26), r = rand(16, 36);
    const g = x.createRadialGradient(px, py, 0, px, py, r);
    g.addColorStop(0, "rgba(255,255,255,0.35)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    x.fillStyle = g;
    x.fillRect(px - r, py - r, r * 2, r * 2);
  }
  return new THREE.CanvasTexture(c);
}

/** Translucent hologram with a bright rim; `grow` pushes back faces out to make the neon edge. */
function hologram(color: string, edge: boolean) {
  return new THREE.ShaderMaterial({
    uniforms: { color: { value: new THREE.Color(color) }, opacity: { value: 1 }, flash: { value: 0 }, grow: { value: edge ? 0.022 : 0 } },
    vertexShader: `uniform float grow; varying vec3 n; varying vec3 v; varying float h;
      void main(){ vec3 p = position + normal * grow; vec4 mv = modelViewMatrix * vec4(p,1.0);
        n = normalize(normalMatrix * normal); v = -mv.xyz; h = (modelMatrix * vec4(p,1.0)).y; gl_Position = projectionMatrix * mv; }`,
    fragmentShader: edge
      ? `uniform vec3 color; uniform float opacity; uniform float flash; varying vec3 n; varying vec3 v; varying float h;
         void main(){ gl_FragColor = vec4(mix(color, vec3(1.0), flash), opacity); }`
      : `uniform vec3 color; uniform float opacity; uniform float flash; varying vec3 n; varying vec3 v; varying float h;
         void main(){ float rim = pow(1.0 - abs(dot(normalize(n), normalize(v))), 1.6);
           float scan = 0.85 + 0.15 * step(0.5, fract(h * 22.0));
           vec3 c = mix(vec3(0.03,0.05,0.08), color, 0.22 + rim * 0.9) * scan;
           gl_FragColor = vec4(mix(c, vec3(1.0), flash), (0.82 + rim * 0.18) * opacity); }`,
    side: edge ? THREE.BackSide : THREE.FrontSide,
    transparent: true,
  });
}

export function createWorld(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio));
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 2.2));
  const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 80);
  camera.position.set(0, EYE, 0);
  camera.rotation.order = "YXZ";
  const soft = softTexture();

  let drill: Drill = "patrol";
  let difficulty: Difficulty = "normal";
  let gyro = false, yawOffset: number | null = null;
  let lookYaw = 0, lookPitch = 0;
  let width = 0, height = 0, dirty = true;

  // ---------------- orientation ----------------
  const q = new THREE.Quaternion(), qx = new THREE.Quaternion(-Math.SQRT1_2, 0, 0, Math.SQRT1_2), qz = new THREE.Quaternion();
  const euler = new THREE.Euler(), zAxis = new THREE.Vector3(0, 0, 1), up = new THREE.Vector3(0, 1, 0);
  function orient(o: { alpha: number; beta: number; gamma: number } | null) {
    if (!o) {
      camera.rotation.set(lookPitch, lookYaw, 0);
      return;
    }
    euler.set(o.beta * DEG, o.alpha * DEG, -o.gamma * DEG, "YXZ");
    q.setFromEuler(euler).multiply(qx).multiply(qz.setFromAxisAngle(zAxis, -(screen.orientation?.angle ?? 0) * DEG));
    if (yawOffset === null) {
      const f = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
      yawOffset = -Math.atan2(-f.x, -f.z); // whatever you face at deploy becomes "forward"
    }
    gyro = true;
    camera.quaternion.setFromAxisAngle(up, yawOffset + lookYaw).multiply(q);
  }
  function drag(dx: number, dy: number) {
    if (gyro) return; // with a gyroscope, you look around by moving the phone
    lookYaw += dx * 0.004;
    lookPitch = Math.max(-1.3, Math.min(1.3, lookPitch + dy * 0.004));
  }

  // ---------------- soldiers ----------------
  const bots = new Map<number, Bot>();
  const capsule = (r: number, len: number) => new THREE.CapsuleGeometry(r, len, 4, 10);
  const geo = {
    head: new THREE.SphereGeometry(0.125, 16, 12),
    helmet: new THREE.SphereGeometry(0.148, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.55),
    chest: capsule(0.19, 0.3),
    hips: capsule(0.15, 0.08),
    thigh: capsule(0.085, 0.32),
    shin: capsule(0.07, 0.34),
    arm: capsule(0.062, 0.22),
    fore: capsule(0.052, 0.24),
    gun: new THREE.BoxGeometry(0.07, 0.09, 0.72),
    ring: new THREE.RingGeometry(0.34, 0.4, 32),
  };

  function makeBot(id: number, color: string): Bot {
    const root = new THREE.Group(), body = new THREE.Group();
    root.add(body);
    const material = hologram(color, false), edge = hologram(color, true);
    const hitboxes: THREE.Mesh[] = [];
    const part = (parent: THREE.Object3D, g: THREE.BufferGeometry, zone: Zone, x: number, y: number, z: number, rx = 0, rz = 0) => {
      const mesh = new THREE.Mesh(g, material);
      mesh.position.set(x, y, z);
      mesh.rotation.set(rx, 0, rz);
      mesh.userData = { zone, bot: id };
      mesh.add(new THREE.Mesh(g, edge));
      parent.add(mesh);
      hitboxes.push(mesh);
      return mesh;
    };
    // The soldier faces +Z.
    const torso = part(body, geo.chest, "torso", 0, 1.27, 0);
    torso.scale.set(1, 1, 0.68);
    part(body, geo.hips, "torso", 0, 0.96, 0, 0, Math.PI / 2);
    part(body, geo.head, "head", 0, 1.68, 0.01);
    part(body, geo.helmet, "head", 0, 1.71, 0);
    part(body, geo.arm, "limb", -0.25, 1.33, 0.06, -0.5, -0.18);
    part(body, geo.arm, "limb", 0.25, 1.33, 0.06, -0.5, 0.18);
    part(body, geo.fore, "limb", -0.17, 1.18, 0.27, -1.35, 0.55);
    part(body, geo.fore, "limb", 0.2, 1.14, 0.2, -1.45, -0.25);
    part(body, geo.gun, "limb", 0.04, 1.19, 0.38, 0.02, 0).rotation.y = -0.18;
    const legs = [-0.11, 0.11].map((x) => {
      const hip = new THREE.Group(), knee = new THREE.Group();
      hip.position.set(x, 0.93, 0);
      knee.position.y = -0.45;
      part(hip, geo.thigh, "limb", 0, -0.22, 0);
      part(knee, geo.shin, "limb", 0, -0.24, 0);
      hip.add(knee);
      body.add(hip);
      return { hip, knee };
    });
    const ring = new THREE.Mesh(geo.ring, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.7, side: THREE.DoubleSide, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.01;
    root.add(ring);
    scene.add(root);
    const bot: Bot = { id, color, root, body, legs, material, edge, hitboxes, alive: true, fall: 0, spawn: 0, flash: 0, goal: new THREE.Vector3(), wait: 0, phase: rand(0, 6), crouch: 0, crouching: false };
    place(bot);
    return bot;
  }

  /** A spot on the floor for the current drill, relative to the player. */
  function spot(bot: Bot) {
    const index = [...bots.keys()].indexOf(bot.id);
    const slot = index < 0 ? bots.size : index;
    let angle: number, dist: number;
    if (drill === "range") {
      angle = (slot - 2) * 0.24;
      dist = [6, 10, 5, 14, 8][slot % 5];
    } else if (drill === "surround") {
      angle = rand(-Math.PI, Math.PI);
      dist = rand(4, 9);
    } else if (drill === "strafe") {
      angle = rand(-0.7, 0.7);
      dist = 5 + slot * 2;
    } else {
      angle = rand(-1.1, 1.1);
      dist = rand(4.5, 13);
    }
    return new THREE.Vector3(Math.sin(angle) * dist, 0, -Math.cos(angle) * dist);
  }

  function place(bot: Bot) {
    bot.root.position.copy(spot(bot));
    bot.goal.copy(spot(bot));
    bot.wait = rand(0.3, 1.5);
    bot.spawn = 0;
    bot.fall = 0;
    bot.crouching = false;
  }

  function moveBot(bot: Bot, dt: number) {
    const pace = { easy: 0.55, normal: 1, hard: 1.7 }[difficulty];
    let speed = 0;
    const p = bot.root.position;
    if (bot.alive && drill !== "range" && bot.spawn >= 1) {
      const to = bot.goal.clone().sub(p);
      const left = to.length();
      if (bot.wait > 0) bot.wait -= dt;
      else if (left < 0.15) {
        bot.wait = drill === "strafe" ? rand(0, 0.3) : rand(0.6, 2.4) / pace;
        bot.crouching = difficulty !== "easy" && Math.random() < 0.35;
        if (drill === "strafe") {
          const dist = Math.hypot(p.x, p.z), a = Math.atan2(p.x, -p.z);
          const next = a > 0 ? rand(-0.7, -0.15) : rand(0.15, 0.7);
          bot.goal.set(Math.sin(next) * dist, 0, -Math.cos(next) * dist);
        } else if (Math.random() < 0.2) bot.goal.copy(spot(bot).setLength(rand(2.1, 2.6))); // rush in: blade practice
        else bot.goal.copy(spot(bot));
      } else {
        speed = (drill === "strafe" ? 2.1 : 1.2) * pace * (bot.crouching ? 0.6 : 1);
        p.addScaledVector(to.normalize(), Math.min(left, speed * dt));
        if (Math.hypot(p.x, p.z) < 2) p.setLength(2);
      }
    }
    // Face the way you walk (so you see them side-on), otherwise face the player.
    const heading = speed > 0 && drill !== "strafe" ? Math.atan2(bot.goal.x - p.x, bot.goal.z - p.z) : Math.atan2(-p.x, -p.z);
    const delta = Math.atan2(Math.sin(heading - bot.root.rotation.y), Math.cos(heading - bot.root.rotation.y));
    bot.root.rotation.y += delta * Math.min(1, dt * 8);

    bot.phase += dt * speed * 3.6;
    bot.crouch += ((bot.crouching && bot.alive ? 1 : 0) - bot.crouch) * Math.min(1, dt * 6);
    const stride = speed > 0 ? 0.55 : 0;
    bot.legs.forEach(({ hip, knee }, i) => {
      const s = Math.sin(bot.phase + i * Math.PI);
      hip.rotation.x = -s * stride - bot.crouch * 1.1;
      knee.rotation.x = Math.max(0, Math.cos(bot.phase + i * Math.PI)) * stride * 1.4 + bot.crouch * 2;
    });
    bot.body.position.y = -bot.crouch * 0.42 + (stride ? Math.abs(Math.cos(bot.phase)) * 0.04 : 0);

    bot.spawn = Math.min(1, bot.spawn + dt * 2.5);
    bot.fall = bot.alive ? 0 : Math.min(1, bot.fall + dt * 2.2);
    bot.body.rotation.x = -bot.fall * bot.fall * (Math.PI / 2);
    bot.root.scale.set(1, bot.spawn, 1);
    bot.flash = Math.max(0, bot.flash - dt * 6);
    const opacity = bot.alive ? bot.spawn : Math.max(0, 1 - Math.max(0, bot.fall - 0.6) * 2.5);
    for (const m of [bot.material, bot.edge]) {
      m.uniforms.opacity.value = opacity;
      m.uniforms.flash.value = bot.flash;
    }
    bot.root.visible = bot.alive || opacity > 0.01;
  }

  // ---------------- grenades, smoke, explosions ----------------
  const loader = new GLTFLoader();
  let grenade: THREE.Object3D | null = null;
  void loader
    .loadAsync(asset("models/stick_grenade/model.gltf"))
    .then((g) => (grenade = g.scene))
    .catch(() => {});

  type Body = { pos: THREE.Vector3; vel: THREE.Vector3 };
  function physics(b: Body, dt: number) {
    b.vel.y -= 9.81 * dt;
    b.pos.addScaledVector(b.vel, dt);
    if (b.pos.y < 0.06) {
      b.pos.y = 0.06;
      if (b.vel.y < 0) {
        const impact = -b.vel.y;
        b.vel.y = impact > 1 ? impact * 0.38 : 0;
        const grip = impact > 1 ? 0.62 : Math.exp(-4 * dt); // bounce, then roll to rest
        b.vel.x *= grip;
        b.vel.z *= grip;
      }
    }
  }

  const forward = () => new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
  function launch(): Body {
    const f = forward();
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
    const pos = camera.position.clone().addScaledVector(f, 0.45).addScaledVector(right, 0.18);
    pos.y -= 0.12;
    // Aim high to lob far, aim at the floor to drop it at your feet.
    const power = f.y < -0.55 ? 3 : 10.5;
    const vel = f.clone().multiplyScalar(power);
    vel.y += f.y < -0.55 ? 0 : 2.6;
    return { pos, vel };
  }

  const nades: (Body & { kind: NadeKind; t: number; mesh: THREE.Group; done: (at: THREE.Vector3) => void })[] = [];
  function throwNade(kind: NadeKind, done: (at: THREE.Vector3) => void) {
    const mesh = new THREE.Group();
    if (grenade) {
      const m = grenade.clone(true);
      m.scale.setScalar(0.85);
      m.position.y = -0.14;
      mesh.add(m);
    } else mesh.add(new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.22, 10), new THREE.MeshStandardMaterial({ color: 0x39402c })));
    const beacon = new THREE.Sprite(new THREE.SpriteMaterial({ map: soft, color: kind === "frag" ? 0xff3322 : 0x66ffcc, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    beacon.scale.setScalar(0.3);
    mesh.add(beacon);
    scene.add(mesh);
    nades.push({ ...launch(), kind, t: FUSE[kind], mesh, done });
  }

  // Trajectory preview while the throw button is held.
  const arcGeo = new THREE.BufferGeometry();
  arcGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(64 * 3), 3));
  const arc = new THREE.Points(arcGeo, new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, color: 0xffd54a, transparent: true, depthTest: false }));
  const landing = new THREE.Group();
  const landingRing = (inner: number, outer: number, opacity: number) => {
    const m = new THREE.Mesh(new THREE.RingGeometry(inner, outer, 48), new THREE.MeshBasicMaterial({ color: 0xffd54a, transparent: true, opacity, side: THREE.DoubleSide, depthTest: false }));
    m.rotation.x = -Math.PI / 2;
    return m;
  };
  const blastRing = landingRing(BLAST_RADIUS - 0.1, BLAST_RADIUS, 0.25);
  landing.add(landingRing(0.3, 0.42, 0.9), blastRing);
  arc.frustumCulled = false;
  arc.visible = landing.visible = false;
  scene.add(arc, landing);
  let aiming: NadeKind | null = null;

  function preview() {
    arc.visible = landing.visible = aiming !== null;
    if (!aiming) return;
    const b = launch();
    const points = arcGeo.attributes.position as THREE.BufferAttribute;
    const step = FUSE.frag / 64;
    for (let i = 0; i < 64; i++) {
      for (let s = 0; s < 4; s++) physics(b, step / 4);
      points.setXYZ(i, b.pos.x, b.pos.y, b.pos.z);
    }
    points.needsUpdate = true;
    landing.position.set(b.pos.x, 0.02, b.pos.z);
    blastRing.visible = aiming === "frag";
  }

  type Effect = { t: number; life: number; object: THREE.Object3D; update(k: number, dt: number): void };
  const effects: Effect[] = [];
  const smokes: { pos: THREE.Vector3; t: number }[] = [];
  const addEffect = (object: THREE.Object3D, life: number, update: Effect["update"]) => {
    scene.add(object);
    effects.push({ t: 0, life, object, update });
    update(0, 0);
  };
  const sprite = (color: number, additive: boolean) =>
    new THREE.Sprite(new THREE.SpriteMaterial({ map: soft, color, transparent: true, depthWrite: false, blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending }));

  function smoke(at: THREE.Vector3) {
    const group = new THREE.Group();
    group.position.set(at.x, 0, at.z);
    const puffs = Array.from({ length: 34 }, () => {
      const s = sprite(new THREE.Color().setScalar(rand(0.42, 0.72)).getHex(), false);
      s.material.rotation = rand(0, 6);
      const dir = new THREE.Vector3(rand(-1, 1), rand(0, 0.8), rand(-1, 1)).clampLength(0, 1).multiplyScalar(SMOKE_RADIUS);
      group.add(s);
      return { s, dir, size: rand(1.2, 2.4), spin: rand(-0.25, 0.25) };
    });
    const cloud = { pos: new THREE.Vector3(at.x, 1.1, at.z), t: 0 };
    smokes.push(cloud);
    addEffect(group, SMOKE_LIFE, (k, dt) => {
      cloud.t = k * SMOKE_LIFE;
      const grow = 1 - Math.pow(1 - Math.min(1, cloud.t / 1.8), 3);
      for (const p of puffs) {
        p.s.position.copy(p.dir).multiplyScalar(grow);
        p.s.position.y = p.s.position.y * 1.2 + 0.4 + grow * 0.4;
        p.s.scale.setScalar(p.size * (0.25 + grow * 0.75 + k * 0.3));
        p.s.material.rotation += p.spin * dt;
        p.s.material.opacity = 0.85 * Math.min(1, cloud.t * 3, (1 - k) * 4);
      }
      if (k >= 1) smokes.splice(smokes.indexOf(cloud), 1);
    });
  }

  function explode(at: THREE.Vector3) {
    const flash = sprite(0xffc060, true);
    flash.position.copy(at).setY(at.y + 0.5);
    addEffect(flash, 0.45, (k) => {
      flash.scale.setScalar(1 + k * 6);
      flash.material.opacity = 1 - k;
    });
    const wave = new THREE.Mesh(new THREE.RingGeometry(0.85, 1, 48), new THREE.MeshBasicMaterial({ color: 0xffaa55, transparent: true, side: THREE.DoubleSide, depthWrite: false }));
    wave.rotation.x = -Math.PI / 2;
    wave.position.set(at.x, 0.05, at.z);
    addEffect(wave, 0.5, (k) => {
      wave.scale.setScalar(0.2 + k * BLAST_RADIUS);
      (wave.material as THREE.MeshBasicMaterial).opacity = 1 - k;
    });
    const n = 140;
    const positions = new Float32Array(n * 3);
    const velocities = Array.from({ length: n }, () => new THREE.Vector3(rand(-1, 1), rand(0, 1.4), rand(-1, 1)).normalize().multiplyScalar(rand(3, 13)));
    for (let i = 0; i < n; i++) positions.set([at.x, at.y, at.z], i * 3);
    const sg = new THREE.BufferGeometry();
    sg.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const sparks = new THREE.Points(sg, new THREE.PointsMaterial({ size: 0.09, color: 0xffd27a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    sparks.frustumCulled = false;
    addEffect(sparks, 1.1, (k, dt) => {
      velocities.forEach((v, i) => {
        v.y -= 9 * dt;
        positions[i * 3] += v.x * dt;
        positions[i * 3 + 1] = Math.max(0.02, positions[i * 3 + 1] + v.y * dt);
        positions[i * 3 + 2] += v.z * dt;
      });
      sg.attributes.position.needsUpdate = true;
      (sparks.material as THREE.PointsMaterial).opacity = 1 - k;
    });
    for (let i = 0; i < 12; i++) {
      const s = sprite(i < 5 ? 0xff7a22 : 0x333333, i < 5);
      const dir = new THREE.Vector3(rand(-1, 1), rand(0.2, 1.5), rand(-1, 1));
      addEffect(s, i < 5 ? rand(0.3, 0.7) : rand(1.6, 2.8), (k) => {
        s.position.copy(at).addScaledVector(dir, 0.3 + Math.sqrt(k) * 1.4);
        s.scale.setScalar(0.6 + k * 2.2);
        s.material.opacity = 0.9 * (1 - k);
      });
    }
    const scorch = new THREE.Mesh(new THREE.CircleGeometry(0.8, 32), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, depthWrite: false }));
    scorch.rotation.x = -Math.PI / 2;
    scorch.position.set(at.x, 0.015, at.z);
    addEffect(scorch, 12, (k) => ((scorch.material as THREE.MeshBasicMaterial).opacity = 0.55 * Math.min(1, (1 - k) * 4)));
  }

  /** Is the straight line between two points hidden by a smoke cloud? */
  function smoked(from: THREE.Vector3, to: THREE.Vector3) {
    const line = new THREE.Line3(from, to), near = new THREE.Vector3();
    return smokes.some((s) => s.t > 0.6 && s.t < SMOKE_LIFE - 1 && line.closestPointToPoint(s.pos, true, near).distanceTo(s.pos) < SMOKE_RADIUS * 0.8);
  }

  // ---------------- queries ----------------
  const ray = new THREE.Raycaster();
  const project = (p: THREE.Vector3) => {
    const v = p.clone().project(camera);
    return { x: ((v.x + 1) / 2) * width, y: ((1 - v.y) / 2) * height, front: p.clone().sub(camera.position).dot(forward()) > 0 };
  };

  return {
    orient,
    drag,
    throwNade,
    smoke,
    explode,
    smoked,
    eye: camera.position,
    aim(kind: NadeKind | null) {
      aiming = kind;
    },
    /** World position of something seen at a screen pixel, `distance` metres away. */
    locate(x: number, y: number, distance: number) {
      ray.setFromCamera(new THREE.Vector2((x / width) * 2 - 1, 1 - (y / height) * 2), camera);
      return ray.ray.at(distance, new THREE.Vector3());
    },
    setDrill(d: Drill, level: Difficulty) {
      const changed = d !== drill;
      drill = d;
      difficulty = level;
      if (changed) bots.forEach(place);
    },
    syncBots(list: { id: number; alive: boolean; color: string }[]) {
      for (const info of list) {
        let bot = bots.get(info.id);
        if (!bot) bots.set(info.id, (bot = makeBot(info.id, info.color)));
        if (info.alive && !bot.alive) place(bot);
        bot.alive = info.alive;
      }
    },
    flashBot(id: number) {
      const bot = bots.get(id);
      if (bot) bot.flash = 1;
    },
    /** Exact 3D hit test of the screen centre against the soldiers. */
    hit() {
      scene.updateMatrixWorld();
      ray.setFromCamera(new THREE.Vector2(0, 0), camera);
      const boxes = [...bots.values()].filter((b) => b.alive && b.spawn > 0.5).flatMap((b) => b.hitboxes);
      const first = ray.intersectObjects(boxes, false)[0];
      if (!first || smoked(camera.position, first.point)) return null;
      const { zone, bot } = first.object.userData as { zone: Zone; bot: number };
      return { id: bot, zone, distance: first.distance };
    },
    /** Floor positions of the living soldiers (for blast damage). */
    botPositions: () => [...bots.values()].filter((b) => b.alive).map((b) => ({ id: b.id, position: b.root.position.clone().setY(1) })),
    botInfo(): BotInfo[] {
      const f = forward();
      return [...bots.values()]
        .filter((b) => b.alive)
        .map((b) => {
          const head = project(b.root.position.clone().setY(2.02));
          const mid = project(b.root.position.clone().setY(1.1));
          const to = b.root.position;
          const bearing = Math.atan2(to.x, -to.z) - Math.atan2(f.x, -f.z);
          return {
            id: b.id,
            x: head.x,
            top: head.y,
            distance: Math.hypot(to.x, to.z),
            onScreen: mid.front && mid.x > 0 && mid.x < width && mid.y > 0 && mid.y < height,
            bearing: Math.atan2(Math.sin(bearing), Math.cos(bearing)),
            color: b.color,
          };
        });
    },
    /** @param vfov vertical field of view of the screen, matching the camera video behind it. */
    update(dt: number, vfov: number) {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (w !== width || h !== height) {
        width = w;
        height = h;
        renderer.setSize(w, h, false);
      }
      camera.aspect = w / h || 1;
      camera.fov = vfov;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();

      bots.forEach((b) => moveBot(b, dt));
      for (let i = nades.length - 1; i >= 0; i--) {
        const n = nades[i];
        for (let s = 0; s < 8; s++) physics(n, dt / 8);
        n.t -= dt;
        n.mesh.position.copy(n.pos);
        const rolling = Math.hypot(n.vel.x, n.vel.z);
        n.mesh.rotation.x -= (n.pos.y > 0.07 ? 9 : rolling * 6) * dt;
        if (n.pos.y <= 0.07 && rolling < 0.5) n.mesh.rotation.x = Math.PI / 2;
        n.mesh.children.at(-1)!.visible = Math.sin(n.t * (12 + (FUSE[n.kind] - n.t) * 10)) > 0;
        if (n.t <= 0) {
          scene.remove(n.mesh);
          nades.splice(i, 1);
          n.done(n.pos.clone());
        }
      }
      preview();
      for (let i = effects.length - 1; i >= 0; i--) {
        const e = effects[i];
        e.t += dt;
        const k = Math.min(1, e.t / e.life);
        e.update(k, dt);
        if (k >= 1) {
          scene.remove(e.object);
          e.object.traverse((o) => {
            const m = o as THREE.Mesh;
            (m.material as THREE.Material | undefined)?.dispose?.();
            if ((m as THREE.Mesh).isMesh || (o as THREE.Points).isPoints) m.geometry.dispose();
          });
          effects.splice(i, 1);
        }
      }

      // Draw only when there is something to show (and once more to clear the last frame).
      const busy = bots.size > 0 || nades.length > 0 || effects.length > 0 || aiming !== null;
      if (busy || dirty) renderer.render(scene, camera);
      dirty = busy;
    },
    reset() {
      nades.splice(0).forEach((n) => scene.remove(n.mesh));
      effects.splice(0).forEach((e) => scene.remove(e.object));
      smokes.length = 0;
      aiming = null;
      dirty = true;
    },
    dispose() {
      renderer.dispose();
    },
  };
}
export type World = ReturnType<typeof createWorld>;
