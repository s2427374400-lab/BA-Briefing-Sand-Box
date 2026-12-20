// 战斗模拟：弹道推算、射弹模型与尾迹、导弹/间瞄炮弹/火箭弹/炮弹的 3D 表现。
// 弹道推算移植自 BA-Briefing src/replay/scene.ts（shotFlight/flightAt）与 playback.ts（drawShots/drawMissiles），
// 射弹模型/着色移植自 models.ts + materials.ts + projectiles.ts，尾迹移植自 trails.ts。
// 与 Briefing 的结构差异：沙盘的 3D 坐标 = (x 向东, 高度, y 向南)；高度按 exag 夸张的是地形，
// 弹道物理用真实高度（单位 elev 是海拔），显示时把“离地高度”叠加到夸张后的地形高度上。
// 所有绘制只依赖当前时间 tMs：播放、暂停、拖动、倒放得到同一画面。

import {
  AdditiveBlending,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  DynamicDrawUsage,
  Float32BufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  Quaternion,
  ShaderMaterial,
  Vector3,
  type Camera,
  type Object3D,
} from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { EffectLayer, FLASH_SECONDS, IMPACT_SECONDS, PULSE_SECONDS } from "./effects";
import type { HeightField } from "./heightfield";
import {
  sampleUnitAt,
  type ParsedReplay,
  type ProjectileKind,
  type ReplayKill,
  type ReplayMissileTrack,
  type ReplayShot,
} from "./replay";

/**
 * 各种射弹的尾迹：时长（秒）、相对单位尾迹的宽度、亮度增益，以及开火短闪的大小。
 * 尾迹是叠加混合，增益过 1 的暖色会冲成黄白：有色的弹种增益压在 0.6 左右，只让白色的导弹和炮弹发白。
 */
export const projectileStyle: Record<ProjectileKind, { trailSeconds: number; width: number; gain: number; flash: number }> = {
  missile: { trailSeconds: 1.6, width: 0.7, gain: 0.9, flash: 1.2 },
  bomb: { trailSeconds: 0.8, width: 0.6, gain: 0.6, flash: 0 },
  indirect: { trailSeconds: 1.4, width: 0.7, gain: 0.6, flash: 1.6 },
  rocket: { trailSeconds: 0.5, width: 0.65, gain: 0.65, flash: 1 },
  shell: { trailSeconds: 0.14, width: 0.4, gain: 1.6, flash: 0.9 },
  bullet: { trailSeconds: 0.07, width: 0.22, gain: 0.9, flash: 0.45 },
};

/** 烟幕弹 ID（BA-Briefing smoke-events.ts 的 shellRadius 表；与 units.json artillerySmoke 的键一致）。 */
export const SMOKE_SHELL_IDS: ReadonlySet<number> = new Set([68, 73, 87, 132, 136, 149, 152, 192, 193, 237, 349, 414, 420, 606, 612]);
export const isSmokeShell = (ammoId: number) => SMOKE_SHELL_IDS.has(ammoId);

// ---------------------------------------------------------------- 射弹模型（Briefing models.ts 射弹段）

type ModelledKind = Exclude<ProjectileKind, "bullet">;
const projectileModelKinds: readonly ModelledKind[] = ["missile", "bomb", "indirect", "rocket", "shell"];

interface ProjectileSpec {
  /** 默认视距下，模型最长边在屏幕上的像素长度。 */
  screenPx: number;
  /** 拉近后模型最长边不小于的世界尺寸（米）。 */
  minWorld: number;
}

const PROJECTILE_SPECS: Record<ModelledKind, ProjectileSpec> = {
  missile: { screenPx: 17, minWorld: 5 },
  bomb: { screenPx: 14, minWorld: 3 },
  indirect: { screenPx: 12, minWorld: 2 },
  rocket: { screenPx: 13, minWorld: 2.5 },
  shell: { screenPx: 12, minWorld: 3 },
};

/** 射弹弹体/弹头（或尾焰）颜色（Briefing briefingTheme.projectile）。 */
const PROJECTILE_BODY = "#dfe7ef";
const PROJECTILE_HEAD: Record<ModelledKind, string> = {
  missile: "#ffffff",
  bomb: "#ff3d5e",
  indirect: "#ffa31a",
  rocket: "#ff5a1f",
  shell: "#fff4d6",
};

interface Part { geometry: BufferGeometry; tone: number }

function flat(g: BufferGeometry) {
  const out = g.index ? g.toNonIndexed() : g;
  for (const name of Object.keys(out.attributes)) if (name !== "position") out.deleteAttribute(name);
  return out;
}

/** tone：正值向白色提亮（弹头或尾焰），0 为白色弹体。 */
const p = (geometry: BufferGeometry, tone = 0): Part => ({ geometry, tone });

/** 沿 +Z 的圆柱段，从 z0 到 z1。 */
const tube = (r: number, z0: number, z1: number, sides = 6) =>
  flat(new CylinderGeometry(r, r, z1 - z0, sides).rotateX(Math.PI / 2).translate(0, 0, (z0 + z1) / 2));
/** 沿 +Z 的锥，底面在 z0，尖在 z1（z1 < z0 时朝后）。 */
const cone = (r: number, z0: number, z1: number, sides = 6) =>
  flat(new ConeGeometry(r, Math.abs(z1 - z0), sides).rotateX(z1 > z0 ? Math.PI / 2 : -Math.PI / 2).translate(0, 0, (z0 + z1) / 2));
/** 十字尾翼：两片薄板，中心在 z。 */
const fins = (span: number, chord: number, z: number) =>
  mergeGeometries([0, Math.PI / 2].map((a) => flat(new BoxGeometry(span, 0.012, chord).rotateZ(a).translate(0, 0, z))));

function partsOf(kind: ModelledKind): Part[] {
  switch (kind) {
    case "missile":
      return [p(tube(0.05, -0.5, 0.36)), p(cone(0.05, 0.36, 0.6), 1), p(fins(0.24, 0.12, -0.42))];
    case "bomb":
      return [
        p(tube(0.11, -0.16, 0.2, 8)),
        p(cone(0.11, 0.2, 0.36, 8), 1),
        p(mergeGeometries([cone(0.11, -0.16, -0.36, 8), fins(0.3, 0.1, -0.33)])),
      ];
    case "indirect":
      return [p(tube(0.085, -0.22, 0.1, 8)), p(cone(0.085, 0.1, 0.3, 8), 1)];
    case "rocket":
      return [p(tube(0.045, -0.3, 0.26)), p(cone(0.045, 0.26, 0.36)), p(cone(0.07, -0.3, -0.58), 1)];
    case "shell":
      return [p(flat(new BoxGeometry(0.11, 0.11, 0.9)), 1)];
  }
}

function finish(part: Part) {
  const g = flat(part.geometry);
  g.computeVertexNormals();
  g.setAttribute("tone", new Float32BufferAttribute(new Float32Array(g.getAttribute("position").count).fill(part.tone), 1));
  return g;
}

interface ProjectileModel {
  geometry: BufferGeometry;
  /** 俯视下最长边（模型单位），用于换算屏幕尺寸。 */
  extent: number;
  screenPx: number;
  minWorld: number;
}

const projectileModelCache = new Map<ModelledKind, ProjectileModel>();

function projectileModel(kind: ModelledKind): ProjectileModel {
  let model = projectileModelCache.get(kind);
  if (model) return model;
  const geometry = mergeGeometries(partsOf(kind).map(finish));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  const size = geometry.boundingBox!.getSize(new Vector3());
  const spec = PROJECTILE_SPECS[kind];
  model = { geometry, extent: Math.max(size.x, size.z), screenPx: spec.screenPx, minWorld: spec.minWorld };
  projectileModelCache.set(kind, model);
  return model;
}

/** 世界坐标下模型的缩放：按屏幕像素换算，拉近到接近实物大小后不再缩小。 */
function projectileScale(model: ProjectileModel, worldPerPixel: number) {
  return Math.max(model.screenPx * worldPerPixel, model.minWorld) / model.extent;
}

/** 射弹材质：不受场景光照——白色弹体，tone 为 1 的弹头或尾焰取种类色并提亮（Briefing materials.ts projectileMaterial）。 */
const PROJECTILE_LIGHT = { value: new Vector3(-0.45, 0.82, 0.36).normalize() };

function projectileMaterial(kind: ModelledKind) {
  const scale = { value: 1 };
  const body = { value: new Color(PROJECTILE_BODY) };
  const head = { value: new Color(PROJECTILE_HEAD[kind]) };
  const material = new ShaderMaterial({
    uniforms: { uLightDir: PROJECTILE_LIGHT, uScale: scale, uBody: body, uHead: head },
    vertexShader: /* glsl */ `
      uniform float uScale;
      attribute float tone;
      varying vec3 vNormal;
      varying float vTone;
      void main() {
        mat4 model = modelMatrix * instanceMatrix;
        vNormal = normalize(mat3(model) * normal);
        vTone = tone;
        gl_Position = projectionMatrix * viewMatrix * model * vec4(position * uScale, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uLightDir;
      uniform vec3 uBody;
      uniform vec3 uHead;
      varying vec3 vNormal;
      varying float vTone;
      void main() {
        float shade = 0.72 + 0.28 * max(dot(normalize(vNormal), uLightDir), 0.0);
        vec3 color = mix(uBody * shade, uHead * 1.6, clamp(vTone, 0.0, 1.0));
        gl_FragColor = vec4(color, 1.0);
        #include <colorspace_fragment>
      }`,
  });
  return { material, setScale(s: number) { scale.value = s; } };
}

interface Batch { mesh: InstancedMesh; material: ReturnType<typeof projectileMaterial>; count: number }

const FORWARD = new Vector3(0, 0, 1);

/** 射弹模型层：每种弹型一组 InstancedMesh（对象池），枪弹只计数、不建模型。 */
export class ProjectileLayer {
  private batches = new Map<ModelledKind, Batch>();
  private matrix = new Matrix4();
  private quat = new Quaternion();
  private scale = new Vector3();
  private dir = new Vector3();
  private worldPerPixel = 1;
  private counts: Record<ProjectileKind, number> = { missile: 0, bomb: 0, indirect: 0, rocket: 0, shell: 0, bullet: 0 };

  constructor(parent: Object3D, capacity = 256) {
    for (const kind of projectileModelKinds) {
      const material = projectileMaterial(kind);
      const mesh = new InstancedMesh(projectileModel(kind).geometry, material.material, capacity);
      mesh.instanceMatrix.setUsage(DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.renderOrder = 4;
      mesh.count = 0;
      parent.add(mesh);
      this.batches.set(kind, { mesh, material, count: 0 });
    }
  }

  begin(worldPerPixel: number) {
    this.worldPerPixel = worldPerPixel;
    for (const b of this.batches.values()) b.count = 0;
    for (const k of Object.keys(this.counts) as ProjectileKind[]) this.counts[k] = 0;
  }

  /** 一枚飞行中的射弹；direction 为飞行方向。 */
  add(kind: ProjectileKind, position: Vector3, direction: Vector3) {
    this.counts[kind]++;
    if (kind === "bullet") return;
    const b = this.batches.get(kind);
    if (!b || b.count >= b.mesh.instanceMatrix.count) return;
    this.quat.setFromUnitVectors(FORWARD, direction.lengthSq() > 1e-8 ? this.dir.copy(direction).normalize() : FORWARD);
    this.matrix.compose(position, this.quat, this.scale.setScalar(1));
    b.mesh.setMatrixAt(b.count++, this.matrix);
  }

  end() {
    for (const [kind, b] of this.batches) {
      b.material.setScale(projectileScale(projectileModel(kind), this.worldPerPixel));
      b.mesh.count = b.count;
      b.mesh.visible = b.count > 0;
      if (b.count) {
        b.mesh.instanceMatrix.clearUpdateRanges();
        b.mesh.instanceMatrix.addUpdateRange(0, b.count * 16);
        b.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  clear() {
    for (const b of this.batches.values()) {
      b.count = 0;
      b.mesh.count = 0;
      b.mesh.visible = false;
    }
    for (const k of Object.keys(this.counts) as ProjectileKind[]) this.counts[k] = 0;
  }

  get stats() { return { ...this.counts }; }
}

// ---------------------------------------------------------------- 尾迹（Briefing trails.ts）

/** 尾迹亮芯占半宽的比例（Briefing theme.trail.corePx / glowPx = 1.6 / 7）。 */
const TRAIL_CORE = 1.6 / 7;
/** 尾迹基准半宽（像素，Briefing theme.trail.glowPx）。 */
const GLOW_PX = 7;

/**
 * 近期轨迹：面向镜头的细带，截面在片元里画成“亮芯＋柔光”，叠加混合。
 * 所有射弹的尾迹共用一次绘制；顶点缓冲预先分配，每帧只上传用到的部分。
 */
class TrailLayer {
  private xyz: Float32Array;
  private rgb: Float32Array;
  private profile: Float32Array;
  private geometry = new BufferGeometry();
  private mesh: Mesh;
  private count = 0;
  private forward = new Vector3();
  private normal = new Vector3();
  private delta = new Vector3();

  constructor(parent: Object3D, private capacity = 24000) {
    this.xyz = new Float32Array(capacity * 12);
    this.rgb = new Float32Array(capacity * 12);
    this.profile = new Float32Array(capacity * 8);
    const index = new Uint32Array(capacity * 6);
    for (let k = 0; k < capacity; k++) index.set([4 * k, 4 * k + 1, 4 * k + 2, 4 * k + 2, 4 * k + 1, 4 * k + 3], k * 6);
    this.geometry.setIndex(new BufferAttribute(index, 1));
    this.geometry.setAttribute("position", new BufferAttribute(this.xyz, 3).setUsage(DynamicDrawUsage));
    this.geometry.setAttribute("color", new BufferAttribute(this.rgb, 3).setUsage(DynamicDrawUsage));
    this.geometry.setAttribute("profile", new BufferAttribute(this.profile, 2).setUsage(DynamicDrawUsage));
    const material = new ShaderMaterial({
      uniforms: { uCore: { value: TRAIL_CORE } },
      vertexShader: /* glsl */ `
        attribute vec3 color;
        attribute vec2 profile;
        varying vec3 vInk;
        varying vec2 vShape;
        void main() {
          vInk = color;
          vShape = profile;
          gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform float uCore;
        varying vec3 vInk;
        varying vec2 vShape;
        void main() {
          float x = abs(vShape.x);
          float aa = fwidth(x);
          float core = 1.0 - smoothstep(uCore - aa, uCore + aa, x);
          float glow = exp(-x * x * 5.0) * (1.0 - smoothstep(0.7, 1.0, x));
          gl_FragColor = vec4(vInk * (1.0 + 0.45 * core), vShape.y * (0.95 * core + 0.32 * glow));
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      // 带子朝向镜头，绕序随运动方向变化，两面都画
      side: DoubleSide,
      blending: AdditiveBlending,
    });
    this.mesh = new Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    parent.add(this.mesh);
  }

  begin(camera: Camera) {
    this.count = 0;
    camera.getWorldDirection(this.forward);
  }

  /** 一段轨迹。width 为半宽（世界单位），fade 为两端的不透明度。 */
  segment(a: Vector3, b: Vector3, color: Color, widthA: number, widthB: number, fadeA: number, fadeB: number) {
    if (this.count >= this.capacity) return;
    this.delta.subVectors(b, a);
    if (this.delta.lengthSq() < 1e-6) return;
    this.normal.crossVectors(this.delta, this.forward).normalize();
    const k = this.count++;
    const n = this.normal;
    const put = (v: number, p: Vector3, side: number, width: number, fade: number) => {
      const j = (k * 4 + v) * 3, q = (k * 4 + v) * 2;
      this.xyz[j] = p.x + n.x * side * width;
      this.xyz[j + 1] = p.y + n.y * side * width;
      this.xyz[j + 2] = p.z + n.z * side * width;
      this.rgb[j] = color.r; this.rgb[j + 1] = color.g; this.rgb[j + 2] = color.b;
      this.profile[q] = side; this.profile[q + 1] = fade;
    };
    put(0, a, -1, widthA, fadeA);
    put(1, a, 1, widthA, fadeA);
    put(2, b, -1, widthB, fadeB);
    put(3, b, 1, widthB, fadeB);
  }

  end() {
    for (const attr of Object.values(this.geometry.attributes) as BufferAttribute[]) {
      attr.clearUpdateRanges();
      if (this.count) {
        attr.addUpdateRange(0, this.count * 4 * attr.itemSize);
        attr.needsUpdate = true;
      }
    }
    this.geometry.setDrawRange(0, this.count * 6);
    this.mesh.visible = this.count > 0;
  }

  clear() {
    this.count = 0;
    this.geometry.setDrawRange(0, 0);
    this.mesh.visible = false;
  }
}

// ---------------------------------------------------------------- 战斗模拟（Briefing playback.ts 的 drawShots/drawMissiles）

interface Vec3 { x: number; y: number; z: number }

/** 一条由射手、目标与弹药初速推算出的示意弹道（真实世界坐标，y 为绝对高度）。 */
interface Flight {
  kind: ProjectileKind;
  from: Vec3;
  to: Vec3;
  durationMs: number;
  /** 弹道最高点比两端连线高出多少（间瞄炮弹）。 */
  apex: number;
  /** 航弹：水平匀速、竖直加速下落。 */
  drop: boolean;
  aoe: number;
}

export interface CombatColors {
  /** 开火者颜色；返回 null 表示被战争迷雾/筛选隐藏，不画该发。第三个参数为开火单位 netId。 */
  shot: (clientId: number, team: 0 | 1, shooterNetId: number) => string | null;
  /** 导弹归属玩家颜色。 */
  missile: (clientId: number, team: 0 | 1) => string | null;
}

export interface CombatView {
  hf: HeightField;
  /** 地形垂直夸张系数 */
  exag: number;
  /** 每屏幕像素多少米（view.metersPerPixel()） */
  wpp: number;
  camera: Camera;
  /** 「弹道与尾迹」开关（rpTracersBtn） */
  shots: boolean;
  colors: CombatColors;
}

/** 开火记录里最长的飞行时间（间瞄/航弹上限 60 s）加落点圈：更早的开火不必再看。 */
const SHOT_WINDOW_MS = 60_000 + IMPACT_SECONDS * 1000;
const FLASH_MS = FLASH_SECONDS * 1000;
const IMPACT_MS = IMPACT_SECONDS * 1000;
const PULSE_MS = PULSE_SECONDS * 1000;
const GRAVITY = 9.81;

/** 有序数组里第一个 key(item) ≥ value 的下标。 */
function lowerBound<T>(list: T[], value: number, key: (item: T) => number) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(list[mid]) < value) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** 飞行进度 f（0–1）处的位置（真实世界坐标：x 东、y 绝对高度、z 南）。 */
function flightAt(f: Flight, progress: number, out: Vec3) {
  const p = Math.min(Math.max(progress, 0), 1);
  out.x = f.from.x + (f.to.x - f.from.x) * p;
  out.z = f.from.z + (f.to.z - f.from.z) * p;
  out.y = f.drop
    ? f.from.y + (f.to.y - f.from.y) * p * p
    : f.from.y + (f.to.y - f.from.y) * p + f.apex * 4 * p * (1 - p);
  return out;
}

/** 导弹轨迹在 tMs 时刻的位置（x/y 沙盘坐标, elev 绝对高度 → 真实坐标 Vec3）。 */
function sampleMissile(m: ReplayMissileTrack, tMs: number, out: Vec3): boolean {
  const ts = m.t;
  const n = ts.length;
  if (n === 0) return false;
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ts[mid] <= tMs) lo = mid + 1; else hi = mid;
  }
  if (lo <= 0) { out.x = m.x[0]; out.y = m.elev[0]; out.z = m.y[0]; return true; }
  if (lo >= n) { const last = n - 1; out.x = m.x[last]; out.y = m.elev[last]; out.z = m.y[last]; return true; }
  const i0 = lo - 1, i1 = lo;
  const dt = ts[i1] - ts[i0];
  const a = dt > 0 ? Math.min(1, Math.max(0, (tMs - ts[i0]) / dt)) : 0;
  out.x = m.x[i0] + (m.x[i1] - m.x[i0]) * a;
  out.y = m.elev[i0] + (m.elev[i1] - m.elev[i0]) * a;
  out.z = m.y[i0] + (m.y[i1] - m.y[i0]) * a;
  return true;
}

/**
 * 一场回放的战斗模拟层：击毁扩散圈 + 导弹 + 开火弹道/曳光/落点/爆炸圈。
 * 每帧 draw(tMs) 时按当前时间全量重算（无状态累积），所以 seek/暂停/倒放画面一致。
 */
export class CombatSim {
  readonly effects: EffectLayer;
  private projectiles: ProjectileLayer;
  private trails: TrailLayer;
  private replay: ParsedReplay | null = null;
  private hf: HeightField | null = null;
  private exag = 1;
  private shots: ReplayShot[] = [];
  private missiles: ReplayMissileTrack[] = [];
  private kills: ReplayKill[] = [];
  /** victimNetId → 击杀时刻 ms（用于弹道落点按死亡时刻位置收敛，对应 Briefing 的 target.death） */
  private deathAt = new Map<number, number>();
  /** 弹道缓存：按 shots 下标存；undefined = 未算，null = 无法推算（无弹药/射手等） */
  private flights: (Flight | null | undefined)[] = [];
  private color = new Color();

  constructor(parent: Object3D, pixelRatio = 1) {
    this.effects = new EffectLayer(parent, pixelRatio);
    this.projectiles = new ProjectileLayer(parent);
    this.trails = new TrailLayer(parent);
  }

  setReplay(replay: ParsedReplay, hf: HeightField) {
    this.replay = replay;
    this.hf = hf;
    this.flights = [];
    // shots/missiles/kills 通常已按时间排序；乱序时复制一份排序（flight 缓存按下标对应 shots 数组）
    let ordered = true;
    for (let i = 1; i < replay.shots.length; i++) {
      if (replay.shots[i].t < replay.shots[i - 1].t) { ordered = false; break; }
    }
    this.shots = ordered ? replay.shots : [...replay.shots].sort((a, b) => a.t - b.t);
    this.missiles = [...replay.missiles].sort((a, b) => a.spawnMs - b.spawnMs);
    this.kills = [...replay.kills].sort((a, b) => a.t - b.t);
    this.deathAt.clear();
    for (const k of this.kills) {
      if (!k.victimNetId) continue;
      const prev = this.deathAt.get(k.victimNetId);
      if (prev === undefined || k.t < prev) this.deathAt.set(k.victimNetId, k.t);
    }
    this.effects.clear();
    this.projectiles.clear();
    this.trails.clear();
  }

  clear() {
    this.replay = null;
    this.shots = [];
    this.missiles = [];
    this.kills = [];
    this.deathAt.clear();
    this.flights = [];
    this.effects.clear();
    this.projectiles.clear();
    this.trails.clear();
  }

  /** 真实高度（海拔）→ 沙盘 3D 坐标：地形显示高度 + 离地高度（空中单位/弹道）。 */
  private toDisplay(x: number, z: number, elev: number, out: Vector3) {
    const hf = this.hf!;
    out.set(x, hf.meshHeight(x, z) * this.exag + (elev - hf.ground(x, z)), z);
  }

  draw(tMs: number, view: CombatView) {
    const replay = this.replay;
    if (!replay || !view.hf) return;
    if (this.hf !== view.hf) {
      this.hf = view.hf;
      this.flights = [];
    }
    this.exag = view.exag;
    const hf = view.hf;
    const wpp = Math.max(1e-6, view.wpp);
    const t = tMs / 1000;
    const { trails, projectiles, effects } = this;

    trails.begin(view.camera);
    projectiles.begin(wpp);
    effects.begin(wpp);

    // 击毁扩散圈：只看当前时刻前 PULSE_SECONDS 内的击毁
    const kills = this.kills;
    for (let i = lowerBound(kills, tMs - PULSE_MS, (k) => k.t); i < kills.length; i++) {
      const k = kills[i];
      if (k.t > tMs) break;
      if (tMs - k.t >= PULSE_MS || !hf.inside(k.x, k.y)) continue;
      effects.pulse(tmpA.set(k.x, hf.meshHeight(k.x, k.y) * this.exag, k.y), (tMs - k.t) / 1000);
    }

    if (view.shots) {
      this.drawMissiles(tMs, t, view, wpp);
      this.drawShots(tMs, t, view, wpp);
    }

    trails.end();
    projectiles.end();
    effects.end();
  }

  private drawMissiles(tMs: number, t: number, view: CombatView, wpp: number) {
    const replay = this.replay!;
    const { effects, projectiles } = this;
    for (const m of this.missiles) {
      if (m.spawnMs > tMs) break;
      if (tMs >= m.despawnMs + IMPACT_MS) continue;
      const ammo = m.ammo ? replay.ammo.get(m.ammo) : undefined;
      const kind = ammo?.kind ?? "missile";
      const style = projectileStyle[kind];
      const colorHex = view.colors.missile(m.clientId, m.team);
      if (!colorHex) continue;
      if (tMs - m.spawnMs < FLASH_MS && sampleMissile(m, m.spawnMs, tmpRealA)) {
        this.toDisplay(tmpRealA.x, tmpRealA.z, tmpRealA.y, tmpA);
        effects.flash(tmpA, (tMs - m.spawnMs) / 1000, style.flash);
      }
      if (tMs < m.despawnMs) {
        if (!sampleMissile(m, tMs, tmpRealA)) continue;
        this.toDisplay(tmpRealA.x, tmpRealA.z, tmpRealA.y, tmpA);
        if (sampleMissile(m, Math.max(m.spawnMs, tMs - 50), tmpRealB)) {
          this.toDisplay(tmpRealB.x, tmpRealB.z, tmpRealB.y, tmpB);
          tmpDir.subVectors(tmpA, tmpB);
        } else {
          tmpDir.set(0, 0, 1);
        }
        projectiles.add(kind, tmpA, tmpDir);
        this.color.set(colorHex);
        this.appendMissileTrail(m, t, style.trailSeconds, GLOW_PX * style.width * wpp, style.gain, 10);
      } else if (sampleMissile(m, m.despawnMs, tmpRealA)) {
        this.toDisplay(tmpRealA.x, tmpRealA.z, tmpRealA.y, tmpA);
        effects.impact(tmpA, ammo?.aoe ?? 0, (tMs - m.despawnMs) / 1000);
      }
    }
  }

  private drawShots(tMs: number, t: number, view: CombatView, wpp: number) {
    const replay = this.replay!;
    const { effects, projectiles } = this;
    const shots = this.shots;
    const start = lowerBound(shots, tMs - SHOT_WINDOW_MS, (s) => s.t);
    for (let i = start; i < shots.length; i++) {
      const s = shots[i];
      if (s.t > tMs) break;
      const ammo = replay.ammo.get(s.weaponSlot);
      if (!ammo) continue;
      const f = this.flight(i);
      if (!f) continue;
      const shooter = replay.unitByNetId.get(s.shooterNetId);
      if (!shooter) continue;
      const colorHex = view.colors.shot(shooter.clientId, shooter.team, shooter.netId);
      if (!colorHex) continue;
      const kind = ammo.kind;
      const style = projectileStyle[kind];
      const age = tMs - s.t;
      const dur = f.durationMs;

      // 开火短闪
      if (age < FLASH_MS) {
        this.toDisplay(f.from.x, f.from.z, f.from.y, tmpA);
        effects.flash(tmpA, age / 1000, style.flash);
      }
      if (age < dur) {
        // 飞行中：弹体模型 + 尾迹；间瞄炮弹/航弹在落点画预警虚线圈
        if (f.apex > 0 || f.drop) {
          this.color.set(colorHex);
          this.toDisplay(f.to.x, f.to.z, f.to.y, tmpA);
          effects.mark(tmpA, Math.max(f.aoe, 4), age / dur, this.color);
        }
        flightAt(f, age / dur, tmpRealA);
        this.toDisplay(tmpRealA.x, tmpRealA.z, tmpRealA.y, tmpA);
        flightAt(f, Math.max(0, age - 30) / dur, tmpRealB);
        this.toDisplay(tmpRealB.x, tmpRealB.z, tmpRealB.y, tmpB);
        flightAt(f, Math.min(dur, age + 30) / dur, tmpRealC);
        this.toDisplay(tmpRealC.x, tmpRealC.z, tmpRealC.y, tmpC);
        tmpDir.subVectors(tmpC, tmpB);
        projectiles.add(kind, tmpA, tmpDir);
        this.color.set(colorHex);
        const seconds = Math.min(style.trailSeconds, dur / 1000);
        this.appendFlightTrail(f, s.t / 1000, t, seconds, GLOW_PX * style.width * wpp, style.gain, kind === "bullet" ? 2 : 8);
      } else if (kind !== "bullet" && age < dur + IMPACT_MS && !isSmokeShell(s.weaponSlot)) {
        // 落地：按弹药杀伤半径画落点圈（烟幕弹不画爆炸圈）
        this.toDisplay(f.to.x, f.to.z, f.to.y, tmpA);
        effects.impact(tmpA, Math.max(f.aoe, 2), (age - dur) / 1000);
      }
    }
  }

  /** 开火记录里没有弹道坐标：由射手、目标和弹药的初速推算一条示意弹道（Briefing scene.ts shotFlight）。 */
  private flight(index: number): Flight | null {
    let f = this.flights[index];
    if (f === undefined) {
      f = this.buildFlight(index);
      this.flights[index] = f;
    }
    return f;
  }

  private buildFlight(index: number): Flight | null {
    const replay = this.replay!;
    const hf = this.hf!;
    const shot = this.shots[index];
    const ammo = replay.ammo.get(shot.weaponSlot);
    if (!ammo) return null;
    const shooter = replay.unitByNetId.get(shot.shooterNetId);
    if (!shooter) return null;
    const sp = sampleUnitAt(shooter, shot.t);
    if (!sp) return null;
    // 真实世界坐标：x 向东、y 绝对高度、z 南向（沙盘 y）
    const airShooter = sp.elev - hf.ground(sp.x, sp.y) > 8;
    const from: Vec3 = { x: sp.x, y: airShooter ? sp.elev : hf.ground(sp.x, sp.y) + 2.5, z: sp.y };
    const to: Vec3 = { x: 0, y: 0, z: 0 };
    const speed = Math.max(ammo.speed, 80);
    const timeTo = () => {
      const d = Math.hypot(to.x - from.x, to.z - from.z);
      let sec: number;
      switch (ammo.kind) {
        case "indirect":
          sec = Math.min(60, Math.max(4, d / (speed * (ammo.trajectory === 40 ? 0.9 : ammo.trajectory === 30 ? 0.45 : 0.55))));
          break;
        case "bomb":
          sec = Math.min(60, Math.max(3, Math.sqrt((2 * Math.max(0, from.y - to.y)) / GRAVITY), d / 220));
          break;
        default:
          sec = Math.min(20, Math.max(0.05, Math.hypot(d, to.y - from.y) / speed));
      }
      return sec * 1000;
    };
    let durationMs = 1000;
    const target = shot.targetNetId > 0 ? replay.unitByNetId.get(shot.targetNetId) : undefined;
    if (target) {
      const tp = sampleUnitAt(target, shot.t);
      if (!tp) return null;
      const targetAir = tp.elev - hf.ground(tp.x, tp.y) > 8;
      to.x = tp.x; to.z = tp.y; to.y = targetAir ? tp.elev : hf.ground(tp.x, tp.y);
      durationMs = timeTo();
      // 目标单位按命中时刻的位置迭代一次
      const deathMs = this.deathAt.get(target.netId) ?? Infinity;
      const tp2 = sampleUnitAt(target, Math.min(shot.t + durationMs, deathMs, target.despawnMs));
      if (tp2) { to.x = tp2.x; to.z = tp2.y; to.y = targetAir ? tp2.elev : hf.ground(tp2.x, tp2.y); }
      durationMs = timeTo();
      if (!targetAir) to.y += 1.2; // 打地面目标：瞄准点略高于地面
    } else if (shot.gx !== 0 || shot.gy !== 0) {
      // 只有目标点的（间瞄火力对地射击）落在该点的地表
      to.x = shot.gx; to.z = shot.gy; to.y = hf.ground(to.x, to.z);
      durationMs = timeTo();
    } else {
      return null;
    }
    const d = Math.hypot(to.x - from.x, to.z - from.z);
    const apex = ammo.kind !== "indirect" ? 0 : d * (ammo.trajectory === 30 ? 0.5 : ammo.trajectory === 40 ? 0.16 : 0.3);
    return { kind: ammo.kind, from, to, durationMs, apex, drop: ammo.kind === "bomb", aoe: ammo.aoe };
  }

  /** 弹道在 timeSec 时刻的显示坐标；早于发射时刻返回 false（尾迹截断）。 */
  private flightPoint(f: Flight, startSec: number, timeSec: number, out: Vector3): boolean {
    if (timeSec < startSec) return false;
    const p = (timeSec - startSec) / (f.durationMs / 1000);
    if (p < 0 || p > 1) return false;
    flightAt(f, p, tmpRealA);
    this.toDisplay(tmpRealA.x, tmpRealA.z, tmpRealA.y, out);
    return true;
  }

  /** 导弹轨迹在 timeSec 时刻的显示坐标；出生前返回 false。 */
  private missilePoint(m: ReplayMissileTrack, timeSec: number, out: Vector3): boolean {
    const tMs = timeSec * 1000;
    if (tMs < m.spawnMs) return false;
    if (!sampleMissile(m, tMs, tmpRealA)) return false;
    this.toDisplay(tmpRealA.x, tmpRealA.z, tmpRealA.y, out);
    return true;
  }

  /** 沿位置函数画一段近期轨迹：从 now − seconds 到 now，尾端收窄、变暗（Briefing trails.ts appendTrail）。 */
  private emitTrail(
    at: (timeSec: number, out: Vector3) => boolean,
    nowSec: number,
    seconds: number,
    halfWidth: number,
    gain: number,
    steps: number,
  ) {
    if (!at(nowSec, trailB)) return;
    const layer = this.trails;
    const tinted = trailTint.copy(this.color).multiplyScalar(gain);
    const dt = seconds / steps;
    let fadeB = 1;
    const put = (p: Vector3, q: Vector3, fadeP: number, fadeQ: number) =>
      layer.segment(p, q, tinted,
        halfWidth * (0.35 + 0.65 * fadeP), halfWidth * (0.35 + 0.65 * fadeQ),
        fadeP ** 1.3, fadeQ ** 1.3);
    for (let k = 1; k <= steps; k++) {
      if (!at(nowSec - k * dt, trailA)) return;
      const fadeA = 1 - k / steps;
      put(trailA, trailB, fadeA, fadeB);
      trailB.copy(trailA);
      fadeB = fadeA;
    }
  }

  private appendFlightTrail(f: Flight, startSec: number, nowSec: number, seconds: number, halfWidth: number, gain: number, steps: number) {
    this.emitTrail((timeSec, out) => this.flightPoint(f, startSec, timeSec, out), nowSec, seconds, halfWidth, gain, steps);
  }

  private appendMissileTrail(m: ReplayMissileTrack, nowSec: number, seconds: number, halfWidth: number, gain: number, steps: number) {
    this.emitTrail((timeSec, out) => this.missilePoint(m, timeSec, out), nowSec, seconds, halfWidth, gain, steps);
  }
}

// 临时对象：每帧要处理几十条弹道，不复用就会持续分配
const tmpA = new Vector3(), tmpB = new Vector3(), tmpC = new Vector3(), tmpDir = new Vector3();
const tmpRealA: Vec3 = { x: 0, y: 0, z: 0 }, tmpRealB: Vec3 = { x: 0, y: 0, z: 0 }, tmpRealC: Vec3 = { x: 0, y: 0, z: 0 };
const trailA = new Vector3(), trailB = new Vector3();
const trailTint = new Color();
