// First-person weapons rendered with Three.js from photoscanned PBR models (polyhaven.com, CC0).
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { asset } from "./device";
import { isGun, WEAPONS, WeaponId } from "@/lib/game/rules";

export type Anim = "draw" | "fire" | "reload" | "inspect" | "swing" | "cook" | "cookSmoke" | "throw" | "smoke" | "bandage";
const DURATION: Record<Anim, number> = { draw: 0.55, fire: 0.18, reload: 1.8, inspect: 4, swing: 0.45, cook: 60, cookSmoke: 60, throw: 0.5, smoke: 0.5, bandage: 3 };

type Model = { root: THREE.Group; parts: Record<string, THREE.Object3D>; muzzle: THREE.Vector3 };

const smooth = (t: number) => t * t * (3 - 2 * t);
const bump = (t: number, a: number, b: number) => (t <= a || t >= b ? 0 : Math.sin(((t - a) / (b - a)) * Math.PI));
const hold = (t: number, inEnd: number, outStart: number) => smooth(Math.max(0, Math.min(1, t / inEnd, (1 - t) / (1 - outStart))));

export async function createViewmodel(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(-1, 2, 1);
  scene.add(sun);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 20);

  const loader = new GLTFLoader();
  const load = async (name: string) => (await loader.loadAsync(asset(`models/${name}/model.gltf`))).scene;

  const glove = new THREE.MeshStandardMaterial({ color: 0x17181a, roughness: 0.82, metalness: 0.05 });
  const sleeve = new THREE.MeshStandardMaterial({ color: 0x2b3024, roughness: 0.95 });
  const capsule = (r: number, len: number, mat: THREE.Material) => new THREE.Mesh(new THREE.CapsuleGeometry(r, len, 6, 14), mat);
  /** Tactical glove wrapped around a grip running along local Y, forearm leaving the screen. */
  function hand(forearmDir: THREE.Vector3) {
    const g = new THREE.Group();
    const palm = capsule(0.028, 0.035, glove);
    palm.position.set(0.012, 0, 0.012);
    g.add(palm);
    for (let i = 0; i < 4; i++) {
      const finger = new THREE.Mesh(new THREE.TorusGeometry(0.025, 0.0095, 10, 18, Math.PI * 1.35), glove);
      finger.rotation.set(Math.PI / 2, 0, -0.5);
      finger.position.set(0, 0.028 - i * 0.019, 0);
      g.add(finger);
    }
    const thumb = capsule(0.011, 0.04, glove);
    thumb.position.set(-0.022, 0.036, 0.008);
    thumb.rotation.set(-0.9, 0, 0.3);
    g.add(thumb);
    const dir = forearmDir.clone().normalize();
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    const wrist = capsule(0.027, 0.06, glove);
    wrist.position.copy(dir).multiplyScalar(0.065);
    wrist.quaternion.copy(q);
    const arm = capsule(0.042, 0.3, sleeve);
    arm.position.copy(dir).multiplyScalar(0.27);
    arm.quaternion.copy(q);
    g.add(wrist, arm);
    return g;
  }

  async function buildWeapon(id: WeaponId): Promise<Model> {
    const gltf = await load(WEAPONS[id].model);
    const parts: Record<string, THREE.Object3D> = {};
    gltf.traverse((o) => {
      if (/(_b|_empty|_bullet|_bullet_54mm)$/.test(o.name)) o.visible = false;
      parts[o.name] = o;
    });
    parts.service_pistol_magazine_loaded?.position.set(0, 0, 0);
    const root = new THREE.Group();
    const holder = new THREE.Group();
    holder.add(gltf);
    root.add(holder);
    let muzzle = new THREE.Vector3();
    if (isGun(id)) {
      // Source barrels point +X; turn them to point away from the camera (-Z).
      holder.rotation.y = Math.PI / 2;
      const rifle = id === "rifle";
      gltf.position.set(rifle ? 0.33 : 0, rifle ? 0.01 : -0.01, 0);
      muzzle = rifle ? new THREE.Vector3(0, 0.035, -0.93) : new THREE.Vector3(0, 0.055, -0.175);
      const right = hand(new THREE.Vector3(0.25, -0.55, 0.8));
      right.position.set(0, -0.035, 0.012);
      right.rotation.x = 0.25;
      root.add(right);
      const left = hand(new THREE.Vector3(-0.6, -0.55, 0.6));
      if (rifle) {
        left.position.set(-0.012, -0.035, -0.27);
        left.rotation.set(1.45, 0, -0.3);
      } else {
        left.position.set(-0.018, -0.055, 0.018);
        left.rotation.x = 0.3;
      }
      root.add(left);
      parts.leftHand = left;
    } else {
      const gripY: Record<string, number> = { katana: -0.11, machete: -0.11, hatchet: 0, bat: -0.14 };
      gltf.position.y = -gripY[id];
      const right = hand(new THREE.Vector3(0.45, -0.7, 0.55));
      root.add(right);
    }
    return { root, parts, muzzle };
  }

  const cache = new Map<WeaponId, Promise<Model>>();
  const get = (id: WeaponId) => {
    if (!cache.has(id)) cache.set(id, buildWeapon(id));
    return cache.get(id)!;
  };

  async function prop(name: string, scale: number, tint?: number) {
    const g = new THREE.Group();
    const m = await load(name);
    if (tint !== undefined) {
      m.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) {
          const mat = (mesh.material as THREE.MeshStandardMaterial).clone();
          mat.color.set(tint);
          mesh.material = mat;
        }
      });
    }
    m.scale.setScalar(scale);
    g.add(m);
    const h = hand(new THREE.Vector3(0.4, -0.7, 0.5));
    h.position.y = name === "medical_tape" ? -0.045 : -0.07;
    g.add(h);
    g.visible = false;
    scene.add(g);
    return g;
  }

  // Muzzle flash + ejected brass.
  const flashTex = (() => {
    const c = document.createElement("canvas");
    c.width = c.height = 128;
    const x = c.getContext("2d")!;
    x.translate(64, 64);
    const grad = x.createRadialGradient(0, 0, 0, 0, 0, 60);
    grad.addColorStop(0, "rgba(255,255,230,1)");
    grad.addColorStop(0.25, "rgba(255,190,70,0.9)");
    grad.addColorStop(1, "rgba(255,80,0,0)");
    x.fillStyle = grad;
    for (let i = 0; i < 7; i++) {
      x.rotate((Math.PI * 2) / 7);
      x.beginPath();
      x.ellipse(24, 0, 38, 8, 0, 0, Math.PI * 2);
      x.fill();
    }
    x.beginPath();
    x.arc(0, 0, 26, 0, Math.PI * 2);
    x.fill();
    return new THREE.CanvasTexture(c);
  })();
  const flash = new THREE.Sprite(new THREE.SpriteMaterial({ map: flashTex, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
  flash.visible = false;
  const flashLight = new THREE.PointLight(0xffaa44, 0, 2);
  scene.add(flash, flashLight);
  const brass = new THREE.MeshStandardMaterial({ color: 0xd9a441, metalness: 1, roughness: 0.3 });
  const casings: { mesh: THREE.Mesh; vel: THREE.Vector3; life: number }[] = [];
  const casingGeo = new THREE.CylinderGeometry(0.005, 0.005, 0.022, 10);

  const [frag, smokeNade, bandage] = await Promise.all([
    prop("stick_grenade", 0.6),
    prop("stick_grenade", 0.55, 0x7f9a7a),
    prop("medical_tape", 2.2),
  ]);

  let current: WeaponId = "pistol";
  let model = await get(current);
  scene.add(model.root);
  let anim: { name: Anim; t: number; dur: number } = { name: "draw", t: 0, dur: DURATION.draw };
  let swingSide = 1;
  let width = 0, height = 0;

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (w === width && h === height) return;
    width = w;
    height = h;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  return {
    async equip(id: WeaponId) {
      if (id === current) return;
      current = id;
      const next = await get(id);
      if (current !== id) return;
      scene.remove(model.root);
      model = next;
      scene.add(model.root);
      anim = { name: "draw", t: 0, dur: DURATION.draw };
    },
    play(name: Anim, duration = DURATION[name]) {
      anim = { name, t: 0, dur: duration };
      if (name === "swing") swingSide *= -1;
      if (name === "fire" && isGun(current)) {
        flash.material.rotation = Math.random() * 6;
        const mesh = new THREE.Mesh(casingGeo, brass);
        mesh.position.copy(model.root.position).add(new THREE.Vector3(0.03, 0.04, -0.03));
        scene.add(mesh);
        casings.push({ mesh, vel: new THREE.Vector3(0.7 + Math.random() * 0.3, 0.6, 0.1), life: 0.6 });
      }
    },
    busy: () => anim.name !== "fire" && anim.t < anim.dur,
    /** Drop whatever animation is playing (e.g. a throw cancelled by death). */
    idle() {
      anim.t = anim.dur;
    },
    /** Match weapon lighting to the real-world brightness seen by the camera. */
    setLight(luma: number) {
      renderer.toneMappingExposure = 0.45 + luma * 1.1;
    },
    render(dt: number, time: number, swayX: number, swayY: number, aiming: boolean, hidden: boolean) {
      resize();
      anim.t = Math.min(anim.dur, anim.t + dt);
      const k = anim.dur ? anim.t / anim.dur : 1;
      const gun = isGun(current);
      const portrait = Math.min(1, camera.aspect / 1.4);
      const rifle = current === "rifle";
      const pos = new THREE.Vector3();
      const rot = new THREE.Euler();
      if (gun) {
        pos.set(0.03 + 0.11 * portrait, rifle ? -0.14 : -0.12, rifle ? -0.5 : -0.42);
        rot.set(0.02, 0.09, 0);
        if (aiming) pos.set(0.002, rifle ? -0.14 : -0.085, rifle ? -0.42 : -0.38), rot.set(0, 0, 0);
      } else {
        pos.set(0.06 + 0.14 * portrait, -0.2, -0.55);
        rot.set(-0.35, -0.5, 0.28);
      }
      // Short landscape screens: lift the weapon clear of the HUD at the bottom.
      if (!aiming) pos.y += Math.max(0, Math.min(1, (camera.aspect - 1.3) / 0.7)) * (gun ? 0.045 : 0.03);
      // Breathing + phone-motion sway.
      pos.x += Math.sin(time * 1.3) * 0.002 - swayY * 0.00018;
      pos.y += Math.sin(time * 2.1) * 0.003 - swayX * 0.00018;

      const slide = model.parts.service_pistol_slide_a;
      const mag = model.parts.service_pistol_magazine_loaded;
      const bolt = model.parts.bolt_action_rifle_7_62_bolt_a;
      if (slide) slide.position.x = 0.0302;
      if (mag) mag.position.set(0, 0, 0); // seated in the grip
      if (bolt) bolt.position.x = -0.237, bolt.rotation.x = 0;
      flash.visible = false;
      flashLight.intensity = 0;
      let propShown: THREE.Group | null = null;
      for (const p of [frag, smokeNade]) p.children[0].visible = true;

      switch (anim.name) {
        case "draw": {
          const u = 1 - smooth(k);
          pos.y -= u * 0.3;
          rot.x -= u * 0.9;
          rot.z += u * 0.5;
          break;
        }
        case "fire": {
          if (!gun) break;
          const kick = (1 - k) * (1 - k);
          pos.z += kick * (rifle ? 0.09 : 0.045);
          rot.x += kick * (rifle ? 0.14 : 0.22);
          if (slide) slide.position.x = 0.0302 - bump(k, 0, 0.8) * 0.04;
          if (k < 0.45) {
            model.root.updateMatrixWorld();
            flash.position.copy(model.muzzle).applyMatrix4(model.root.matrixWorld);
            flash.scale.setScalar((rifle ? 0.26 : 0.15) * model.root.scale.x);
            flash.visible = true;
            flashLight.position.copy(flash.position);
            flashLight.intensity = 3;
          }
          break;
        }
        case "reload": {
          const u = hold(k, 0.18, 0.82);
          rot.z += u * 0.75;
          rot.x += u * 0.3;
          pos.y += u * 0.02;
          pos.x -= u * 0.05;
          if (mag) mag.position.y = -bump(k, 0.15, 0.75) * 0.22;
          if (bolt) {
            bolt.rotation.x = -hold(Math.max(0, Math.min(1, (k - 0.2) / 0.6)), 0.15, 0.85) * 1.1;
            bolt.position.x = -0.237 - bump(k, 0.3, 0.75) * 0.09;
          }
          const left = model.parts.leftHand;
          if (left) left.visible = k < 0.2 || k > 0.7;
          pos.y += bump(k, 0.62, 0.76) * 0.025;
          break;
        }
        case "inspect": {
          const u = hold(k, 0.15, 0.85);
          if (gun) {
            pos.x -= u * (0.06 + 0.04 * portrait);
            pos.y += u * 0.03;
            pos.z -= u * 0.05;
            rot.y += u * (1.25 - smooth(Math.max(0, Math.min(1, (k - 0.45) / 0.2))) * 2.4);
            rot.z += u * (0.5 - bump(k, 0.4, 0.75) * 0.9);
            if (slide) slide.position.x = 0.0302 - bump(k, 0.68, 0.84) * 0.04;
            if (bolt) bolt.position.x = -0.237 - bump(k, 0.68, 0.84) * 0.09;
          } else {
            pos.x -= u * 0.12;
            pos.y += u * 0.04;
            rot.z += u * 1.1;
            rot.y += u * smooth(Math.max(0, Math.min(1, (k - 0.25) / 0.45))) * Math.PI * 2;
            rot.x += u * 0.35;
          }
          break;
        }
        case "swing": {
          const wind = bump(k, 0, 0.35), cut = bump(k, 0.15, 1);
          rot.z += swingSide * (wind * 0.6 - cut * 1.9);
          rot.x -= cut * 1.0;
          pos.x += swingSide * (wind * 0.12 - cut * 0.3);
          pos.y += wind * 0.1 - cut * 0.08;
          break;
        }
        case "cook":
        case "cookSmoke": {
          // Arm drawn back, waiting for the button to be released.
          propShown = anim.name === "cook" ? frag : smokeNade;
          const u = smooth(Math.min(1, anim.t / 0.25));
          propShown.position.set(0.04 + 0.13 * portrait, -0.28 + u * 0.19 + Math.sin(time * 9) * 0.002, -0.45 + u * 0.05);
          propShown.rotation.set(u * 0.55, 0, -0.35 * u);
          propShown.children[1].visible = true;
          break;
        }
        case "throw":
        case "smoke": {
          // Follow-through only: the grenade itself now flies in the 3D world.
          if (k >= 1) break;
          propShown = anim.name === "throw" ? frag : smokeNade;
          const fly = smooth(k);
          propShown.position.set(0.17 * portrait - fly * 0.2, -0.09 - fly * 0.32, -0.4 - Math.sin(fly * Math.PI) * 0.25);
          propShown.rotation.set(0.55 - fly * 2.2, 0, -0.35);
          propShown.children[0].visible = false;
          break;
        }
        case "bandage": {
          if (k >= 1) break;
          propShown = bandage;
          propShown.position.set(Math.cos(time * 7) * 0.05, -0.09 + Math.sin(time * 7) * 0.035, -0.38);
          propShown.rotation.set(1.1, time * 3, 0.3);
          break;
        }
      }
      if (anim.name !== "reload" && model.parts.leftHand) model.parts.leftHand.visible = true;

      // Narrow (portrait) screens get a smaller weapon so it doesn't cover the target.
      const fit = 0.55 + 0.45 * portrait;
      model.root.scale.setScalar(fit);
      for (const p of [frag, smokeNade, bandage]) p.scale.setScalar(fit);
      model.root.position.copy(pos);
      model.root.rotation.copy(rot);
      model.root.visible = !hidden && !propShown;
      for (const p of [frag, smokeNade, bandage]) p.visible = p === propShown && !hidden;
      if (hidden) flash.visible = false;

      for (let i = casings.length - 1; i >= 0; i--) {
        const c = casings[i];
        c.life -= dt;
        c.vel.y -= 3 * dt;
        c.mesh.position.addScaledVector(c.vel, dt);
        c.mesh.rotation.x += dt * 14;
        c.mesh.rotation.z += dt * 9;
        if (c.life <= 0) scene.remove(c.mesh), casings.splice(i, 1);
      }
      renderer.render(scene, camera);
    },
    /** Side-view renders of each weapon, for HUD slots and for the weapon held by other players. */
    async thumbnails(ids: WeaponId[]) {
      await Promise.all(ids.map(get)); // warm every weapon so switching is instant mid-fight
      const out: Partial<Record<WeaponId, HTMLCanvasElement>> = {};
      const shot = new THREE.Scene();
      shot.environment = scene.environment;
      for (const id of ids) {
        const obj = (await load(WEAPONS[id].model));
        obj.traverse((o) => {
          if (/(_b|_empty|_bullet|_bullet_54mm)$/.test(o.name)) o.visible = false;
          if (o.name === "service_pistol_magazine_loaded") o.position.set(0, 0, 0);
        });
        const wrap = new THREE.Group();
        wrap.add(obj);
        // Lay everything horizontally: guns already run along X; blades run along Y.
        if (!isGun(id)) wrap.rotation.z = -Math.PI / 2;
        shot.add(wrap);
        const box = new THREE.Box3();
        obj.updateMatrixWorld(true);
        obj.traverseVisible((o) => {
          if ((o as THREE.Mesh).isMesh) box.expandByObject(o);
        });
        const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
        const half = Math.max(size.x / 2, size.y * 1.4) * 1.05;
        const cam = new THREE.OrthographicCamera(-half, half, half / 2.8, -half / 2.8, 0.01, 10);
        cam.position.set(center.x, center.y, center.z + 2);
        renderer.setSize(448, 160, false);
        renderer.render(shot, cam);
        const c = document.createElement("canvas");
        c.width = canvas.width;
        c.height = canvas.height;
        c.getContext("2d")!.drawImage(canvas, 0, 0);
        out[id] = c;
        shot.remove(wrap);
      }
      width = height = 0;
      return out;
    },
    dispose() {
      renderer.dispose();
      pmrem.dispose();
    },
  };
}
export type Viewmodel = Awaited<ReturnType<typeof createViewmodel>>;
