// 兵模：单位模型改用 BA-Briefing 的程序化低多边形兵种模型（replay-models.ts，22 种 ModelKind），替换原 Sketchfab GLB 兵模。
// 沙盘与回放共用这套模型：按单位真实车长 × miniScale（默认 3 倍，顶栏可调）摆在地上，脚下一圈阵营色底座；
// 直升机和飞机悬在低空/高空，下面一根垂线和地面影子；步兵在建筑上（且开启楼顶观察）时站在楼顶。
// 大小固定，不随镜头远近缩放；缩远后靠头顶的标牌辨认。
// 桌面摆件（backdrop.ts 的 PROPS）仍用 public/models 的 GLB，所以保留 loadIndex / template。
import { assetUrl } from "./assets";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import type { HeightField } from "./heightfield";
import { markColorHex, type Mark } from "./store";
import { unitDef, type UnitDef } from "./units";
import { fusionModelKind } from "./unit-kinds";
import { unitModel, type ModelKind } from "./replay-models";
import type { View } from "./view";

/**
 * 飞行高度（米，引擎单位）：沙盘标注数据里没有具体值。为了在沙盘上看得清，固定翼最多比直升机高一倍。
 * 单位卡片里可切换低空/高空。回放单位按回放高度（ReplayMini.elev）摆放。
 */
export const ALTITUDE = { heli: { low: 40, high: 60 }, plane: { low: 80, high: 120 } };

/** 步兵人偶的真实高度（米）；乘 miniScale 后与旧 GLB 步兵（2 m × 0.25 × 根缩放 4 × miniScale）等高。 */
const INFANTRY_HEIGHT = 2;

// ---------------------------------------------------------------- 桌面摆件用的 GLB（backdrop.ts）

interface ModelInfo {
  file: string;
  kind: "unit" | "prop";
  size: [number, number, number];
}

const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
let index: Record<string, ModelInfo> | null = null;
let envMap: THREE.Texture | null = null;
const cache = new Map<string, Promise<THREE.Object3D | null>>();

export async function loadIndex(): Promise<Record<string, ModelInfo>> {
  if (!index) {
    try {
      const r = await fetch(assetUrl("models/index.json"));
      if (!r.ok) return {};
      index = await r.json();
    } catch {
      return {};
    }
  }
  return index!;
}

/** 加载并缓存 GLB 模板（桌面摆件用；所有实例共用几何体和材质） */
export function template(key: string): Promise<THREE.Object3D | null> {
  let p = cache.get(key);
  if (!p) {
    p = loadIndex().then(async (idx) => {
      const info = idx[key];
      if (!info) {
        cache.delete(key);
        return null;
      }
      const g = await loader.loadAsync(assetUrl(`models/${info.file}`));
      g.scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        m.castShadow = m.receiveShadow = true;
        for (const mat of [m.material].flat() as THREE.MeshStandardMaterial[])
          if (mat.isMeshStandardMaterial && envMap) {
            mat.envMap = envMap;
            mat.envMapIntensity = 0.9;
          }
      });
      return g.scene;
    }).catch((err) => {
      // 网络中断时仍可使用标牌，下次放置或切图时再尝试加载。
      cache.delete(key);
      console.warn("模型加载失败", key, err);
      return null;
    });
    cache.set(key, p);
  }
  return p;
}

// ---------------------------------------------------------------- 单位模型：Briefing 程序化模型 + 全息着色

/** 单位 → 兵种模型（Briefing 的 ModelKind 规则；fusion 的 cat/type/role 映射见 unit-kinds.ts 的 fusionModelKind）。 */
export function modelKey(u: UnitDef): ModelKind {
  return fusionModelKind(u);
}

export function altitudeOf(u: UnitDef, m: Mark): number {
  if (u.type === "Helicopter") return ALTITUDE.heli[m.alt ?? "low"];
  if (u.type === "Plane") return ALTITUDE.plane[m.alt ?? "high"];
  return 0;
}

/** 回放单位 → 兵模的输入（由回放视图每帧同步；与沙盘标注共用同一套模型）。 */
export interface ReplayMini {
  /** 回放单位 netId（兵模 id 用 `rp:${netId}`，不会和沙盘标注 id 冲突） */
  netId: number;
  unitId: number;
  x: number;
  y: number;
  /** 世界高度（引擎单位，u.elev）：空中单位按它减去地表高度摆放 */
  elev: number;
  yaw: number;
  /** 单位色（hex，通常取回放玩家配色） */
  color: string;
  /** 步兵驻守楼顶的额外高度（米），没有则不抬 */
  roof?: number;
  /** 阵亡残骸：灰暗兵模，不画脚下阵营色底座光圈（回放阵亡后由 replay-view 传入） */
  wreck?: boolean;
}

/**
 * 兵种模型着色器（移植自 BA-Briefing materials.ts 的 unitFragment，去掉全息透明/扫描线/林区闪烁，供沙盘实景使用）：
 * tone > 0 的识别部件向白色提亮，tone < 0 的底盘压暗；受场景太阳方向光照，加一圈掠射亮边。
 */
const UNIT_VERTEX = /* glsl */ `
attribute float tone;
varying vec3 vNormal;
varying float vTone;
varying vec3 vWorld;
void main() {
  vNormal = normalize(mat3(modelMatrix) * normal);
  vTone = tone;
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

const UNIT_FRAGMENT = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uLightDir;
uniform float uAmbient;
uniform float uDiffuse;
uniform float uSky;
uniform float uRim;
varying vec3 vNormal;
varying float vTone;
varying vec3 vWorld;
void main() {
  vec3 n = normalize(vNormal);
  // 识别部件（导弹、镜筒、货箱、旋翼）提亮，底盘压暗
  vec3 base = vTone >= 0.0 ? mix(uColor, vec3(1.0), vTone * 0.85) : uColor * (1.0 + vTone);
  float lambert = max(dot(n, uLightDir), 0.0);
  vec3 color = base * (uAmbient + uDiffuse * lambert + uSky * (n.y * 0.5 + 0.5));
  vec3 toCamera = normalize(cameraPosition - vWorld);
  float rim = pow(1.0 - abs(dot(n, toCamera)), 2.0);
  color += mix(base, vec3(1.0), 0.35) * rim * uRim;
  gl_FragColor = vec4(color, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const UNIT_LIGHT = { ambient: 0.4, diffuse: 0.72, sky: 0.22, rim: 0.4 };

interface Mini {
  root: THREE.Group;
  body: THREE.Group;
  mesh: THREE.Mesh;
  base: THREE.Mesh | null;
  stem: THREE.Line | null;
  shadow: THREE.Mesh | null;
  kind: ModelKind;
  len: number;
  color: string;
  /** 定尺除数：非步兵为模型水平最长边，步兵为模型高度（见 layout） */
  fit: number;
  byHeight: boolean;
  /** 回放单位；沙盘标注为 null，位置/朝向每帧从 marks 实时读取 */
  replay: ReplayMini | null;
}

export class Minis {
  readonly group = new THREE.Group();
  private minis = new Map<string, Mini>();
  /** 回放单位的兵模 id（rp:<netId>），sync(marks) 不会误删它们 */
  private replayIds = new Set<string>();
  private materials = new Map<string, THREE.ShaderMaterial>();
  private lightDir = { value: new THREE.Vector3(-0.54, 0.64, -0.54).normalize() };
  private hf: HeightField | null = null;
  visible = true;
  /** 兵模相对真实尺寸的放大倍数（顶栏滑块） */
  scale = 3;
  /** 底座：一圈细的阵营色环，像兵棋底座的边，不抢模型 */
  private baseGeo = new THREE.RingGeometry(0.4, 0.46, 48).rotateX(-Math.PI / 2).translate(0, 0.02, 0);
  private shadowGeo = new THREE.CircleGeometry(0.5, 32).rotateX(-Math.PI / 2);

  constructor(private view: View) {
    view.scene.add(this.group);
    envMap = view.envMap;
    view.onBeforeRender(() => this.layout());
  }

  setMap(hf: HeightField) {
    this.hf = hf;
    for (const id of [...this.minis.keys()]) this.drop(id);
  }

  setVisible(on: boolean) {
    this.visible = on;
    this.group.visible = on;
    this.view.requestRender();
  }

  private drop(id: string) {
    const m = this.minis.get(id);
    if (!m) return;
    this.group.remove(m.root);
    if (m.stem) this.group.remove(m.stem);
    if (m.shadow) this.group.remove(m.shadow);
    if (m.base) (m.base.material as THREE.Material).dispose();
    m.stem?.geometry.dispose();
    (m.stem?.material as THREE.Material | undefined)?.dispose();
    (m.shadow?.material as THREE.Material | undefined)?.dispose();
    this.replayIds.delete(id);
    this.minis.delete(id);
  }

  /** 按颜色缓存兵种材质（模型几何体共享，颜色变了只换材质/底座） */
  private material(color: string): THREE.ShaderMaterial {
    let mat = this.materials.get(color);
    if (!mat) {
      mat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(color) },
          uLightDir: this.lightDir,
          uAmbient: { value: UNIT_LIGHT.ambient },
          uDiffuse: { value: UNIT_LIGHT.diffuse },
          uSky: { value: UNIT_LIGHT.sky },
          uRim: { value: UNIT_LIGHT.rim },
        },
        vertexShader: UNIT_VERTEX,
        fragmentShader: UNIT_FRAGMENT,
      });
      this.materials.set(color, mat);
    }
    return mat;
  }

  private recolor(mini: Mini, col: string) {
    mini.color = col;
    mini.mesh.material = this.material(col);
    if (mini.base) (mini.base.material as THREE.MeshBasicMaterial).color.set(col);
    if (mini.stem) (mini.stem.material as THREE.LineBasicMaterial).color.set(col);
  }

  /** 和标注列表同步：新增的建模型，删掉的移除，颜色变了换色 */
  sync(marks: Mark[]) {
    const units = marks.filter((m) => m.type === "unit");
    const keep = new Set(units.map((m) => m.id));
    for (const id of [...this.minis.keys()]) if (!this.replayIds.has(id) && !keep.has(id)) this.drop(id);
    for (const m of units) {
      const u = unitDef(m.unitId);
      if (!u) continue;
      const kind = fusionModelKind(u);
      const col = markColorHex(m.color);
      const have = this.minis.get(m.id);
      if (have && !have.replay && have.kind === kind) {
        if (have.color !== col) this.recolor(have, col);
        continue;
      }
      if (have) this.drop(m.id);
      this.build(m.id, u, kind, col, null);
    }
    this.view.requestRender();
  }

  /**
   * 回放单位同步：每帧传入可见的回放单位（已按玩家色/视野过滤好），
   * 位置、高度、朝向、颜色与沙盘兵模共用同一套模型与定尺规则。
   */
  syncReplay(units: ReplayMini[]) {
    const keep = new Set<string>();
    for (const rp of units) {
      const u = unitDef(rp.unitId);
      if (!u) continue;
      const id = `rp:${rp.netId}`;
      keep.add(id);
      const kind = fusionModelKind(u);
      const have = this.minis.get(id);
      if (have && have.replay && have.kind === kind) {
        have.replay = rp;
        if (have.color !== rp.color) this.recolor(have, rp.color);
        continue;
      }
      if (have) this.drop(id);
      this.build(id, u, kind, rp.color, rp);
    }
    for (const id of [...this.replayIds]) if (!keep.has(id)) this.drop(id);
    this.view.requestRender();
  }

  /** 退出回放：清掉回放单位的兵模（沙盘标注的兵模保留） */
  clearReplay() {
    if (!this.replayIds.size) return;
    for (const id of [...this.replayIds]) this.drop(id);
    this.view.requestRender();
  }

  private build(id: string, u: UnitDef, kind: ModelKind, col: string, rp: ReplayMini | null) {
    const root = new THREE.Group(), body = new THREE.Group();
    root.add(body);
    const air = u.type === "Helicopter" || u.type === "Plane";
    const len = u.type === "Infantry" ? 4 : Math.max(u.len || 6, 2);
    const model = unitModel(kind);
    const bbox = model.geometry.boundingBox;
    const size = bbox ? bbox.getSize(new THREE.Vector3()) : new THREE.Vector3(1, 1, 1);
    const byHeight = kind === "infantry" || kind === "reconFoot";
    const mesh = new THREE.Mesh(model.geometry, this.material(col));
    mesh.castShadow = true;
    // Briefing 模型 +Z 为车头/机头，fusion 朝向角 0 = 面朝北（-Z）：body 绕 Y 转半圈。
    // 模型底面在 y = 0（空中模型原先以中心为原点），抬高后根节点原点就是模型底面/高度线落点。
    body.rotation.y = Math.PI;
    mesh.position.y = bbox ? -bbox.min.y : 0;
    body.add(mesh);
    const mini: Mini = {
      root, body, mesh, base: null, stem: null, shadow: null, kind, len, color: col,
      fit: byHeight ? Math.max(size.y, 0.01) : Math.max(model.extent, 0.01),
      byHeight, replay: rp,
    };
    if (!air) {
      mini.base = new THREE.Mesh(this.baseGeo, new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide }));
      root.add(mini.base);
    } else {
      mini.stem = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]),
        new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.8 }));
      mini.shadow = new THREE.Mesh(this.shadowGeo, new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35, depthWrite: false }));
      this.group.add(mini.stem, mini.shadow);
    }
    this.group.add(root);
    this.minis.set(id, mini);
    if (rp) this.replayIds.add(id);
    this.view.requestRender();
  }

  private layout() {
    if (!this.hf || !this.visible) return;
    const hf = this.hf, e = this.view.exag;
    // 着色器的光照方向跟随场景太阳（与地形/建筑投影同向）
    const dir = this.lightDir.value.copy(this.view.sun.position).sub(this.view.sun.target.position);
    if (dir.lengthSq() > 0) dir.normalize();
    for (const [id, mini] of this.minis) {
      let u: UnitDef | undefined, x: number, y: number, yaw: number, alt: number, roof = 0;
      if (mini.replay) {
        const rp = mini.replay;
        u = unitDef(rp.unitId);
        if (!u) continue;
        x = rp.x; y = rp.y; yaw = rp.yaw;
        const air = u.type === "Helicopter" || u.type === "Plane";
        alt = air ? Math.max(0, rp.elev - hf.ground(x, y)) : 0;
        if (u.type === "Infantry") roof = rp.roof ?? 0;
      } else {
        const m = this.marks?.get(id);
        if (!m) continue;
        u = unitDef(m.unitId);
        if (!u) continue;
        [x, y] = m.pts[0];
        yaw = m.yaw ?? 0;
        alt = altitudeOf(u, m);
        const r = this.effectiveRoof ? this.effectiveRoof(m) : (m.roof ?? 0);
        if (u.type === "Infantry" && (m.garrison ?? true)) roof = r;
        // 敌我识别配色可在调色面板里实时改，不必等下一次 sync
        const col = markColorHex(m.color);
        if (mini.color !== col) this.recolor(mini, col);
      }
      const g = hf.meshHeight(x, y) * e;
      const top = g + roof;
      const yy = alt > 0 ? g + alt : top;
      // 固定大小：真实车长 × 放大倍数（步兵按人偶高度 ≈ 2 m × 放大倍数），不随镜头远近变化
      const s = (mini.byHeight ? INFANTRY_HEIGHT * this.scale : mini.len * this.scale) / mini.fit;
      mini.root.position.set(x, yy, y);
      mini.root.rotation.y = yaw;
      mini.root.scale.setScalar(s);
      if (mini.base) mini.base.visible = alt === 0 && !mini.replay?.wreck;
      if (mini.stem) {
        mini.stem.position.set(x, g, y);
        mini.stem.scale.set(1, Math.max(yy - g, 0.01), 1);
      }
      if (mini.shadow) {
        mini.shadow.position.set(x, g + 0.5, y);
        const span = mini.byHeight ? INFANTRY_HEIGHT : mini.len;
        mini.shadow.scale.setScalar(span * this.scale * 0.8);
      }
    }
  }

  /** 由外部提供当前标注（按 id 查），layout 时读取最新位置和朝向 */
  marks: { get(id: string): Mark | undefined } | null = null;
  /** 有效楼顶高度（如果所在建筑已摧毁则返回 0） */
  effectiveRoof: ((m: Mark) => number) | null = null;

  /** 兵模顶部离地面多高（米，不含垂直夸张），名牌放在上面 */
  topOf(m: Mark): number {
    const u = unitDef(m.unitId), hf = this.hf;
    if (!u || !hf) return 0;
    const mini = this.minis.get(m.id);
    const s = (mini?.len ?? 6) * this.scale;
    const [x, y] = m.pts[0];
    const r = this.effectiveRoof ? this.effectiveRoof(m) : (m.roof ?? 0);
    const roof = u.type === "Infantry" && (m.garrison ?? true) ? r : 0;
    void x; void y;
    return altitudeOf(u, m) + roof + s * 0.45;
  }
}
