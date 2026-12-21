// 回放播放器视图层：60fps 3D 单位/弹道/烟幕/补给渲染、同队玩家分色、对象池军标、房间同步回放与战报/击杀/出勤抽屉。
import * as THREE from "three";
import type * as Y from "yjs";
import { MIN_DETECT_DIST, SMOKE_HEIGHT, type RubbleFootprint, type SmokePuff } from "./heightfield";
import { activityBins } from "./replay-activity";
import { ReplayAudio, type AudioListener } from "./replay-audio";
import { downloadReplay } from "./replay-sync";
import {
  ReplayColors, SLOT_COUNT, getSlotPalette, resetSlotPalette, setEffectColor, setSlotColor, teamColor, type Team,
} from "./replay-colors";
import { unitIcon } from "./icons";
import type { MapEntry } from "./maps";
import { DEFAULT_SUPPLY_R, formatDist, VIEWSHED_PRESETS, type Overlay, type ViewshedPreset } from "./overlay";
import {
  ammoTable,
  ammoLeftAt,
  computeLiveKD,
  computeSorties,
  computeTeamSpotted,
  matchReplayMap,
  parseReplayStream,
  peekReplayZip,
  radarOnAt,
  samplePlayerEcon,
  sampleReplayFrame,
  sampleUnitAt,
  trackUnitDef,
  unitPhaseAt,
  type ParsedReplay,
  type AmmoPool,
  type ReplayFrame,
  type ReplayUnitTrack,
  type SampledUnit,
} from "./replay";
import type { Scenery } from "./scenery";
import { smokeCloudTexture, smokeRingTexture } from "./smoke-tex";
import { clearKillFeedCache, renderKillFeedHtml } from "./kill-feed";
import { componentNames, damageNames, statusAt, stressNames } from "./unit-status";
import { UnitLabels, type MergedBadgeStats, type UnitBadge } from "./unit-labels";
import { CombatSim } from "./projectiles";
import type { Store } from "./store";
import type { ReplayMini } from "./minis";
import { UI_ICONS } from "./ui-icons";
import { CAT_ORDER, CAT_ZH, NATION_ZH, unitDef, unitModSummary, type Ring, type UnitDef } from "./units";
import type { View } from "./view";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function fmtTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function fmtPts(v: number): string {
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k`;
  return String(Math.round(v));
}

function phaseLabel(tMs: number): string {
  const s = tMs / 1000;
  if (s <= 900) return "Phase 1";
  if (s <= 1800) return "Phase 2";
  return "Phase 3";
}

function fmtKdRatio(killPts: number, lossPts: number): { text: string; short: string; cls: "good" | "mid" | "bad" | "zero" } {
  if (killPts <= 0 && lossPts <= 0) return { text: "KD —", short: "—", cls: "zero" };
  if (lossPts <= 0) return { text: "KD ∞", short: "∞", cls: "good" };
  const v = killPts / lossPts;
  const cls = v >= 1.15 ? "good" : v <= 0.85 ? "bad" : "mid";
  return { text: `KD ${v.toFixed(2)}`, short: v.toFixed(2), cls };
}

const MAX_UNITS = 512;
const MAX_SMOKES = 256;
const MAX_SUPPLIES = 128;
const MAX_KILLS = 64;
const MAX_LINES = 1024;
/** 阵亡残骸兵模颜色（灰暗、无底座光圈；对齐 BA-Briefing theme.unit.wreck 的语义） */
const WRECK_COLOR = "#7b838c";
const SUPPLY_ICON_SVG = `<svg class="ico" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8l8-4 8 4v8l-8 4-8-4V8z"/><path d="M4 8l8 4 8-4"/><path d="M12 12v8"/></svg>`;

export interface ReplayHost {
  maps(): MapEntry[];
  currentSlug(): string;
  author(): string;
  onLocalCamera(): void;
  ensureMap(slug: string | undefined, signal: AbortSignal): Promise<void>;
  onModeChange(active: boolean): void;
  onSmokesChanged(): void;
  onRubbleChanged(): void;
  /** 回放单位的 3D 兵模（与沙盘共用 Briefing 的模型） */
  syncReplayMinis(units: ReplayMini[]): void;
  setLoading(text: string | null): void;
}

const SPEEDS = [0.25, 0.5, 1, 2, 4, 8, 16] as const;

/** 压制颜色（与 unit-labels.ts 的 stressColors 一致；详情卡逐队列出时用） */
const STRESS_COLORS = ["", "#ffd170", "#ff605f"] as const;

/** 楼内小队（回放兵牌按楼分组 / 合并 / 折叠用） */
interface BldSquad {
  tr: ReplayUnitTrack;
  def: UnitDef | undefined;
  name: string;
  playerName: string;
  color: string;
  clientId: number;
  /** 步兵存活人数（HP ÷ 5）；非步兵 / 无血量 = null */
  alive: number | null;
  /** 当前在楼内的起始时刻（进入建筑的时间） */
  entryMs: number;
  p: { x: number; y: number };
  compact: boolean;
  firing: boolean;
  dim: boolean;
  ghost: boolean;
  radarOn: boolean | null;
}

/** 详情卡弹药读数：单支小队 = 一个弹药池；合并兵牌 = 各队同武器行弹药池的数组（剩余 / 上限分别求和） */
type CardAmmoEntry =
  | { pool: AmmoPool | null; max: number }
  | { max: number; items: { pool: AmmoPool | null; max: number }[] }
  | null;

interface MergedWeaponRow {
  n: string;
  a?: string;
  g?: boolean;
  at?: boolean;
  pen?: number;
  r: [number, number, number];
  min?: number;
  max: number;
  items: { pool: AmmoPool | null; max: number }[];
}

export class ReplayPlayer {
  private group = new THREE.Group();
  private unitMesh: THREE.InstancedMesh;
  private smokeCloudMesh: THREE.InstancedMesh;
  private smokeRingMesh: THREE.InstancedMesh;
  private smokeCanopyMesh: THREE.InstancedMesh;
  private supplyRingMesh: THREE.InstancedMesh;
  private supplyFillMesh: THREE.InstancedMesh;
  private killMesh: THREE.InstancedMesh;
  private lineGeo: THREE.BufferGeometry;
  private linePos = new Float32Array(MAX_LINES * 6);
  private lineCol = new Float32Array(MAX_LINES * 6);
  private lineObj: THREE.LineSegments;
  private combat: CombatSim;
  private fogMesh: THREE.Mesh | null = null;
  private fogCanvas: HTMLCanvasElement;
  private fogCtx: CanvasRenderingContext2D;
  private fogOuterCanvas: HTMLCanvasElement;
  private fogOuterCtx: CanvasRenderingContext2D;
  private fogInnerCanvas: HTMLCanvasElement;
  private fogInnerCtx: CanvasRenderingContext2D;
  private fogTex: THREE.CanvasTexture;
  private labels: UnitLabels;
  private supplyPool = new Map<number, HTMLElement>();
  private labelRoot: HTMLElement;

  private replay: ParsedReplay | null = null;
  private frame: ReplayFrame | null = null;
  private resolvedBuildings: { t: number; idx: number }[] = [];
  private lastRubbleCount = -1;
  private tMs = 0;
  private playing = false;
  private speed = 4;
  private showTracers = true;
  private showSmokes = true;
  private showSupplies = true;
  private showUnitNames = true;
  private catFilter: "all" | UnitDef["cat"] = "all";
  private killCatRole: "any" | "killer" | "victim" = "any";
  private colors = new ReplayColors([], 0);
  private selfByTeam: [number?, number?] = [];
  private colorPrefKey = "";
  /** 选中单位详情卡里每个武器的弹药池（与 def.weapons 下标对应；合并兵牌时为各队同武器行之和） */
  private cardAmmo: CardAmmoEntry[] = [];
  /** 合并兵牌选中：组内全部小队 netId（非 null 时详情卡聚合显示，并在名称处出现折叠选择页） */
  private mergedSel: number[] | null = null;
  private teamView: "all" | 0 | 1 = "all";
  private showTeamFog = true;
  private hideUnspotted = true;
  private spottedUnits = new Set<number>();
  private spottedSupplies = new Set<number>();
  private lastFogSync = 0;
  private drawerOpen = true;
  private activeTab: "overview" | "kills" | "sorties" = "overview";
  private kdScope: "live" | "full" = "live";
  private killHighOnly = false;
  private killFollowPlayer = true;
  private filterPlayerId: number | null = null;
  private selectedNetId: number | null = null;
  private followSelected = false;
  private inspectOpts: { rings: boolean; viewshed: boolean; preset: ViewshedPreset } = {
    rings: true,
    viewshed: true,
    preset: "dual",
  };
  private rafId = 0;
  private lastPerf = 0;
  private lastUiSync = 0;
  private lastKdSync = 0;
  private lastSelSync = 0;
  private lastSmokeSig = "";
  private lastKillFeedHtml = "";
  private frameMinis: ReplayMini[] = [];
  private scrubbing = false;
  private scrubRaf = 0;
  private pendingScrubMs: number | null = null;
  private audio = new ReplayAudio();
  private audioRight = new THREE.Vector3();

  // 房间共享回放状态
  private loadedFileId = "";
  private loadedFileName = "";
  private pending: { controller: AbortController; fileId: string | null } | null = null;
  private failedFileId = "";
  private uploadError = "";
  private observedMap: Y.Map<unknown> | null = null;
  private lastRoomPub = 0;

  constructor(
    private view: View,
    private overlay: Overlay,
    private scenery: Scenery,
    private store: Store,
    private host: ReplayHost,
  ) {
    this.group.visible = false;
    view.scene.add(this.group);

    // 1. 单位地面圆盘标记（按玩家分色）
    const uGeo = new THREE.RingGeometry(4, 11, 20).rotateX(-Math.PI / 2);
    const uMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, transparent: true, opacity: 0.9, depthWrite: false });
    this.unitMesh = new THREE.InstancedMesh(uGeo, uMat, MAX_UNITS);
    this.unitMesh.count = 0;
    this.unitMesh.frustumCulled = false;
    this.unitMesh.renderOrder = 6;
    this.group.add(this.unitMesh);

    // 2. 统一战术烟幕（柔和羽化云团 + 清晰虚线遮蔽环 + 3D 上层烟冠，取代生硬圆柱块）
    const sPlane = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
    const sCloudMat = new THREE.MeshBasicMaterial({
      map: smokeCloudTexture(),
      color: 0xffffff,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.smokeCloudMesh = new THREE.InstancedMesh(sPlane, sCloudMat, MAX_SMOKES);
    this.smokeCloudMesh.count = 0;
    this.smokeCloudMesh.frustumCulled = false;
    this.smokeCloudMesh.renderOrder = 6;
    this.group.add(this.smokeCloudMesh);

    const sRingMat = new THREE.MeshBasicMaterial({
      map: smokeRingTexture(),
      color: 0xffffff,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.smokeRingMesh = new THREE.InstancedMesh(sPlane.clone(), sRingMat, MAX_SMOKES);
    this.smokeRingMesh.count = 0;
    this.smokeRingMesh.frustumCulled = false;
    this.smokeRingMesh.renderOrder = 7;
    this.group.add(this.smokeRingMesh);

    const sCanopyMat = new THREE.MeshBasicMaterial({
      map: smokeCloudTexture(),
      color: 0xffffff,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.smokeCanopyMesh = new THREE.InstancedMesh(sPlane.clone(), sCanopyMat, MAX_SMOKES);
    this.smokeCanopyMesh.count = 0;
    this.smokeCanopyMesh.frustumCulled = false;
    this.smokeCanopyMesh.renderOrder = 7;
    this.group.add(this.smokeCanopyMesh);

    // 3. 活跃补给堆（50 引擎米 = 100 m 界面补给半径圈 + 半透明底盘）
    const srGeo = new THREE.RingGeometry(DEFAULT_SUPPLY_R - 2.2, DEFAULT_SUPPLY_R, 36).rotateX(-Math.PI / 2);
    const srMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, transparent: true, opacity: 0.72, depthWrite: false });
    this.supplyRingMesh = new THREE.InstancedMesh(srGeo, srMat, MAX_SUPPLIES);
    this.supplyRingMesh.count = 0;
    this.supplyRingMesh.frustumCulled = false;
    this.supplyRingMesh.renderOrder = 5;
    this.group.add(this.supplyRingMesh);

    const sfGeo = new THREE.CircleGeometry(DEFAULT_SUPPLY_R, 32).rotateX(-Math.PI / 2);
    const sfMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, transparent: true, opacity: 0.1, depthWrite: false });
    this.supplyFillMesh = new THREE.InstancedMesh(sfGeo, sfMat, MAX_SUPPLIES);
    this.supplyFillMesh.count = 0;
    this.supplyFillMesh.frustumCulled = false;
    this.supplyFillMesh.renderOrder = 4;
    this.group.add(this.supplyFillMesh);

    // 4. 击杀闪环
    const kGeo = new THREE.RingGeometry(0.72, 1.0, 28).rotateX(-Math.PI / 2);
    const kMat = new THREE.MeshBasicMaterial({
      color: 0xffc857,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.killMesh = new THREE.InstancedMesh(kGeo, kMat, MAX_KILLS);
    this.killMesh.count = 0;
    this.killMesh.frustumCulled = false;
    this.killMesh.renderOrder = 8;
    this.group.add(this.killMesh);

    // 5. 弹道 / 导弹尾迹 / 空中单位高度垂线
    this.lineGeo = new THREE.BufferGeometry();
    this.lineGeo.setAttribute("position", new THREE.BufferAttribute(this.linePos, 3));
    this.lineGeo.setAttribute("color", new THREE.BufferAttribute(this.lineCol, 3));
    this.lineGeo.setDrawRange(0, 0);
    this.lineObj = new THREE.LineSegments(
      this.lineGeo,
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, depthWrite: false }),
    );
    this.lineObj.frustumCulled = false;
    this.lineObj.renderOrder = 9;
    this.group.add(this.lineObj);

    // 5.5 战斗模拟（射弹模型 / 曳光尾迹 / 落点爆炸圈 / 击毁扩散圈）：移植自 BA-Briefing
    this.combat = new CombatSim(this.group, this.view.renderer.getPixelRatio());

    // 6. 阵营固定视角战争迷雾离屏画布（512×384，双掩码合成避免多单位叠透伪影）
    const makeCanvas = () => {
      const c = document.createElement("canvas");
      c.width = 512;
      c.height = 384;
      return { c, ctx: c.getContext("2d")! };
    };
    const f0 = makeCanvas();
    const f1 = makeCanvas();
    const f2 = makeCanvas();
    this.fogCanvas = f0.c;
    this.fogCtx = f0.ctx;
    this.fogOuterCanvas = f1.c;
    this.fogOuterCtx = f1.ctx;
    this.fogInnerCanvas = f2.c;
    this.fogInnerCtx = f2.ctx;
    this.fogTex = new THREE.CanvasTexture(this.fogCanvas);
    this.fogTex.minFilter = THREE.LinearFilter;
    this.fogTex.magFilter = THREE.LinearFilter;

    this.labelRoot = $("replayLabels");
    this.labels = new UnitLabels(this.labelRoot);
    this.bindUI();
    this.attachRoomSync();
    store.onDocChange(() => this.attachRoomSync());
    store.onLecture(() => this.updatePermissions());
    store.onLectureConfig(() => this.refreshColorsFromConfig());
    view.onFrame(() => this.placeLabels());
  }

  get active(): boolean {
    return this.replay !== null;
  }

  get sharedSecond(): number | null {
    return this.loadedFileId && this.replay ? Math.floor(this.tMs / 1000) : null;
  }

  /** 当前帧活跃的回放烟幕列表（供主程序与手动烟幕合并写入 HeightField） */
  activeSmokes(): SmokePuff[] {
    if (!this.replay || !this.frame || !this.showSmokes) return [];
    return this.frame.smokes.map((s) => ({ x: s.x, y: s.y, r: s.r }));
  }

  /** 当前时刻前已摧毁的回放建筑索引（供主程序同步坍塌 3D 建筑与 HeightField 视野） */
  activeDestroyedBuildings(): number[] {
    if (!this.replay || this.resolvedBuildings.length === 0) return [];
    const out: number[] = [];
    for (const b of this.resolvedBuildings) {
      if (b.t > this.tMs) break;
      out.push(b.idx);
    }
    return out;
  }

  /** 用户手动拖动地图时自动解除回放单位视角跟随 */
  stopFollow() {
    if (!this.followSelected) return;
    this.followSelected = false;
    const btn = $("replayCard").querySelector<HTMLButtonElement>('[data-act="follow"]');
    if (btn) {
      btn.classList.remove("on");
      btn.textContent = "跟随视角";
    }
  }

  /** 快捷键快退/快进（毫秒增量） */
  nudge(deltaMs: number) {
    if (!this.replay) return;
    this.seek(this.tMs + deltaMs, true, false, true);
  }

  /** 快捷键升降倍速（-1 降速 / +1 加速） */
  stepSpeed(dir: -1 | 1) {
    if (!this.replay) return;
    const idx = SPEEDS.indexOf(this.speed as (typeof SPEEDS)[number]);
    const next = SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (idx < 0 ? 2 : idx) + dir))];
    if (next !== this.speed) this.setSpeed(next);
  }

  private matchesCat(track: ReplayUnitTrack): boolean {
    if (this.catFilter === "all") return true;
    const def = trackUnitDef(track);
    return def?.cat === this.catFilter;
  }

  private enemyVis(netId: number, team: 0 | 1): "show" | "ghost" | "hide" {
    if (this.teamView === "all" || team === this.teamView) return "show";
    if (this.spottedUnits.has(netId)) return "show";
    return this.hideUnspotted ? "hide" : "ghost";
  }

  private enemySupplyVis(netId: number, team: 0 | 1): "show" | "ghost" | "hide" {
    if (this.teamView === "all" || team === this.teamView) return "show";
    if (this.spottedSupplies.has(netId)) return "show";
    return this.hideUnspotted ? "hide" : "ghost";
  }

  private buildFogMesh() {
    if (this.fogMesh) {
      this.group.remove(this.fogMesh);
      this.fogMesh.geometry.dispose();
      (this.fogMesh.material as THREE.Material).dispose();
      this.fogMesh = null;
    }
    const hf = this.view.hf;
    if (!hf) return;
    const verts = hf.buildMesh(160);
    const nw = hf.meshW, nh = hf.meshH;
    const pos = new Float32Array(nw * nh * 3);
    const uv = new Float32Array(nw * nh * 2);
    const sx = hf.W / (nw - 1), sy = hf.H / (nh - 1);
    for (let j = 0, k = 0; j < nh; j++) {
      const v = 1 - j / (nh - 1);
      for (let i = 0; i < nw; i++, k++) {
        pos[k * 3] = i * sx;
        pos[k * 3 + 1] = verts[k] + 2.4;
        pos[k * 3 + 2] = j * sy;
        uv[k * 2] = i / (nw - 1);
        uv[k * 2 + 1] = v;
      }
    }
    const idx = new Uint32Array((nw - 1) * (nh - 1) * 6);
    for (let j = 0, k = 0; j < nh - 1; j++) {
      for (let i = 0; i < nw - 1; i++) {
        const a = j * nw + i, b = a + 1, c = a + nw, d = c + 1;
        idx.set([a, c, b, b, c, d], k);
        k += 6;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    const mat = new THREE.MeshBasicMaterial({
      map: this.fogTex,
      transparent: true,
      depthWrite: false,
      depthTest: this.view.mode === "3d",
      side: THREE.DoubleSide,
    });
    this.fogMesh = new THREE.Mesh(geo, mat);
    this.fogMesh.scale.y = this.view.exag;
    this.fogMesh.renderOrder = 3;
    this.fogMesh.visible = false;
    this.group.add(this.fogMesh);
  }

  private syncTeamVision(force = false) {
    const hf = this.view.hf;
    if (!this.replay || !this.frame || !hf || this.teamView === "all") {
      this.spottedUnits.clear();
      this.spottedSupplies.clear();
      if (this.fogMesh) this.fogMesh.visible = false;
      return;
    }
    const now = performance.now();
    if (!force && now - this.lastFogSync < 240) return;
    this.lastFogSync = now;

    // 1. 精确 3D 判定敌方在场单位与补给是否已被所选阵营发现
    const sp = computeTeamSpotted(this.frame, this.teamView, hf, this.scenery);
    this.spottedUnits = sp.spottedUnits;
    this.spottedSupplies = sp.spottedSupplies;

    // 2. 若开启阵营迷雾，用离屏双画布渲染全队联合 3D 视域（含地形/建筑/林地/烟幕遮挡）
    if (!this.showTeamFog || !this.fogMesh) {
      if (this.fogMesh) this.fogMesh.visible = false;
      return;
    }

    const cw = this.fogCanvas.width;
    const ch = this.fogCanvas.height;
    const sx = cw / hf.W;
    const sy = ch / hf.H;
    const oCtx = this.fogOuterCtx;
    const iCtx = this.fogInnerCtx;
    oCtx.clearRect(0, 0, cw, ch);
    iCtx.clearRect(0, 0, cw, ch);
    oCtx.fillStyle = "#fff";
    iCtx.fillStyle = "#fff";

    const rays = 96;
    const dA = (Math.PI * 2) / rays;
    const halfA = dA * 0.56;
    const cos0 = new Float32Array(rays);
    const sin0 = new Float32Array(rays);
    const cos1 = new Float32Array(rays);
    const sin1 = new Float32Array(rays);
    for (let i = 0; i < rays; i++) {
      const a = i * dA;
      cos0[i] = Math.cos(a - halfA);
      sin0[i] = Math.sin(a - halfA);
      cos1[i] = Math.cos(a + halfA);
      sin1[i] = Math.sin(a + halfA);
    }

    oCtx.beginPath();
    iCtx.beginPath();
    for (const u of this.frame.units) {
      if (u.phase !== "alive" || u.track.team !== this.teamView || u.inTransport) continue;
      if (!hf.inside(u.x, u.y)) continue;
      const def = trackUnitDef(u.track);
      if (!def || def.vision[0] <= 0) continue;
      const { eye, inBuilding, footprints } = this.resolveUnitEye(u);
      const vs = hf.viewshed([u.x, u.y], eye, def.vision[0], {
        rays,
        targetH: 2,
        inBuilding,
        ignoreFootprints: footprints,
        outerMul: 1,
        innerMul: 3,
        ringStep: 18,
        sampleStep: 6,
      });
      const cx = u.x * sx;
      const cy = u.y * sy;
      const baseR = Math.max(MIN_DETECT_DIST, vs.ringStep);
      oCtx.moveTo(cx + baseR * sx, cy);
      oCtx.ellipse(cx, cy, baseR * sx, baseR * sy, 0, 0, Math.PI * 2);
      iCtx.moveTo(cx + baseR * sx, cy);
      iCtx.ellipse(cx, cy, baseR * sx, baseR * sy, 0, 0, Math.PI * 2);

      const rings = vs.rings;
      const stride = rings + 1;
      const step = vs.ringStep;
      const vis = vs.vis;
      for (let i = 0; i < rays; i++) {
        const base = i * stride;
        const c0 = cos0[i], s0 = sin0[i], c1 = cos1[i], s1 = sin1[i];
        // 外圈可见段（vis >= 1）
        let k = 1;
        while (k <= rings) {
          if (vis[base + k] < 1) { k++; continue; }
          const k0 = k;
          while (k <= rings && vis[base + k] >= 1) k++;
          const r0 = (k0 - 1) * step;
          const r1 = (k - 1) * step;
          oCtx.moveTo(cx + c0 * r0 * sx, cy + s0 * r0 * sy);
          oCtx.lineTo(cx + c0 * r1 * sx, cy + s0 * r1 * sy);
          oCtx.lineTo(cx + c1 * r1 * sx, cy + s1 * r1 * sy);
          oCtx.lineTo(cx + c1 * r0 * sx, cy + s1 * r0 * sy);
          oCtx.closePath();
        }
        // 内圈高确定性可见段（vis === 2）
        k = 1;
        while (k <= rings) {
          if (vis[base + k] < 2) { k++; continue; }
          const k0 = k;
          while (k <= rings && vis[base + k] >= 2) k++;
          const r0 = (k0 - 1) * step;
          const r1 = (k - 1) * step;
          iCtx.moveTo(cx + c0 * r0 * sx, cy + s0 * r0 * sy);
          iCtx.lineTo(cx + c0 * r1 * sx, cy + s0 * r1 * sy);
          iCtx.lineTo(cx + c1 * r1 * sx, cy + s1 * r1 * sy);
          iCtx.lineTo(cx + c1 * r0 * sx, cy + s1 * r0 * sy);
          iCtx.closePath();
        }
      }
    }
    oCtx.fill();
    iCtx.fill();

    // 合成最终战争迷雾纹理（未照亮区深暗 0.68，外圈载具视野 74% 清除，内圈高确定性视野 100% 清透）
    const ctx = this.fogCtx;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = "rgba(6, 9, 13, 0.68)";
    ctx.fillRect(0, 0, cw, ch);
    ctx.globalCompositeOperation = "destination-out";
    ctx.globalAlpha = 0.74;
    ctx.drawImage(this.fogOuterCanvas, 0, 0);
    ctx.globalAlpha = 1;
    ctx.drawImage(this.fogInnerCanvas, 0, 0);
    ctx.globalCompositeOperation = "source-over";

    this.fogTex.needsUpdate = true;
    this.fogMesh.visible = true;
  }

  private initColors(replay: ParsedReplay) {
    const { fightId, mapId, savedUtc, durationMs } = replay.header;
    this.colorPrefKey = "ba:colors:" + (fightId || [mapId, savedUtc, durationMs].join("-"));
    this.applyColorsFromSaved();
  }

  /** 读取本局「敌我识别」（own/self）：讲解中显示讲师配置（只读），否则读本机保存 */
  private readFightColors(): { own?: unknown; self?: unknown } | null {
    const cfg = this.store.lectureConfig;
    if (this.store.watchingLecture && cfg) {
      const v = cfg.fights[this.colorPrefKey];
      if (v) return { own: v.own, self: v.self };
      return null;
    }
    try {
      return JSON.parse(localStorage.getItem(this.colorPrefKey) ?? "null");
    } catch {
      return null;
    }
  }

  /** 按当前生效的「敌我识别」重算颜色（不写本地） */
  private applyColorsFromSaved() {
    if (!this.replay) return;
    this.selfByTeam = [];
    let own: Team = 0;
    const saved = this.readFightColors();
    if (saved?.own === 1) own = 1;
    for (const team of [0, 1] as const) {
      const selfRaw = Array.isArray(saved?.self) ? saved.self[team] : undefined;
      if (typeof selfRaw === "number" && this.replay.players.get(selfRaw)?.team === team) this.selfByTeam[team] = selfRaw;
    }
    this.applyColors(own, false);
  }

  /** 讲解配置变化（讲师换了配色 / 敌我识别）或讲解结束时重读颜色 */
  refreshColorsFromConfig() {
    if (!this.replay) return;
    this.applyColorsFromSaved();
    if (document.getElementById("rpColorEditor")) {
      this.closeColorEditor();
      this.openColorEditor();
    }
  }

  private applyColors(own: Team, refresh = true) {
    if (!this.replay) return;
    this.colors = new ReplayColors(this.replay.players.values(), own, this.selfByTeam[own]);
    const locked = this.store.watchingLecture;
    const self = this.colors.self;
    const select = $<HTMLSelectElement>("rpSelf");
    const players = [...this.replay.players.values()].filter(p => p.team === own)
      .sort((a, b) => a.slotIdx - b.slotIdx || a.id - b.id);
    select.replaceChildren(...players.map(p => new Option(p.name, String(p.id))));
    select.disabled = self === null || locked;
    if (self !== null) select.value = String(self);
    for (const b of $("rpColors").querySelectorAll<HTMLButtonElement>("[data-own]")) {
      b.setAttribute("aria-pressed", String(b.dataset.own === String(own)));
      b.disabled = locked;
    }
    for (const team of [0, 1] as const) {
      document.documentElement.style.setProperty(`--team-${team}`, teamColor(team, own));
      $("rpPovBar").querySelector(`[data-pov="${team}"]`)!.textContent = this.colors.name(team);
    }
    this.overlay.setOwnTeam(own, true);
    if (!refresh) return;
    if (!locked) {
      try {
        localStorage.setItem(this.colorPrefKey, JSON.stringify({ own, self: this.selfByTeam }));
      } catch { /* 禁用存储时仍然可以切换本次配色 */ }
      try { window.dispatchEvent(new Event("ba:config-changed")); } catch { /* 忽略 */ }
    }
    this.sync3D();
    this.refreshIcons();
    this.syncSelectionOverlay();
    this.syncLifeBar();
    this.renderDrawer();
    this.view.requestRender();
  }

  /** 回放配色编辑器（移植自 BA-Briefing 的 legend-editor）：逐玩家调色，原生取色器支持 RGB/HSL/HEX/吸管 */
  private closeColorEditor() {
    document.getElementById("rpColorEditor")?.remove();
  }

  private openColorEditor() {
    if (!this.replay) return;
    this.closeColorEditor();
    const panel = document.createElement("section");
    panel.className = "legend-editor";
    panel.id = "rpColorEditor";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "回放配色");
    const head = document.createElement("header");
    const title = document.createElement("strong");
    title.textContent = "回放配色";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "icon";
    close.textContent = "×";
    close.onclick = () => this.closeColorEditor();
    head.append(title, close);
    const locked = this.store.watchingLecture;
    const note = document.createElement("p");
    note.className = "legend-note";
    note.textContent = locked
      ? "讲解中：只读显示讲解师上传的回放配色（讲师修改时实时同步）；讲解结束后自动恢复本机配色。"
      : "按槽位（0–4 号位）保存为全局配置（本机一份），跨对局通用；0 号位即「本人」位（选中谁，谁临时成为该队 0 号位，与官方 0 号位对调）。" +
        "点色块打开系统调色器（RGB / HSL / HEX / 吸管）；仅影响本机视图。";
    const groups = document.createElement("div");
    groups.className = "legend-groups";
    const footer = document.createElement("div");
    footer.className = "legend-foot";
    const reset = document.createElement("button");
    reset.type = "button";
    reset.textContent = "恢复默认配色";
    footer.append(reset);
    panel.append(head, note, groups, footer);
    const build = () => {
      groups.replaceChildren();
      const pal = getSlotPalette();
      const sides: { side: "own" | "enemy"; label: string }[] = [
        { side: "own", label: "我方槽位" },
        { side: "enemy", label: "敌方槽位" },
      ];
      for (const { side, label } of sides) {
        const h = document.createElement("div");
        h.className = "legend-team";
        h.textContent = label;
        groups.append(h);
        for (let i = 0; i < SLOT_COUNT; i++) {
          const row = document.createElement("label");
          row.className = "legend-row";
          const input = document.createElement("input");
          input.type = "color";
          input.value = pal[side][i];
          input.disabled = locked;
          input.setAttribute("aria-label", `${label} · ${i} 号位`);
          input.oninput = () => {
            setSlotColor(side, i, input.value);
            this.applyColors(this.colors.own);
          };
          const name = document.createElement("span");
          name.textContent = i === 0 ? "0 号位（本人）" : `${i} 号位`;
          row.append(input, name);
          groups.append(row);
        }
      }
      // 残骸 / 烟幕颜色（新建标注时写入 RGB；原属讲解式配色，现归回放配色）
      const fh = document.createElement("div");
      fh.className = "legend-team";
      fh.textContent = "残骸 / 烟幕";
      groups.append(fh);
      for (const { kind, label } of [{ kind: "rubble", label: "残骸" }, { kind: "smoke", label: "烟幕" }] as const) {
        const row = document.createElement("label");
        row.className = "legend-row";
        const input = document.createElement("input");
        input.type = "color";
        input.value = pal[kind];
        input.disabled = locked;
        input.setAttribute("aria-label", label);
        input.oninput = () => {
          setEffectColor(kind, input.value);
          this.applyColors(this.colors.own);
        };
        const name = document.createElement("span");
        name.textContent = label;
        const hex = document.createElement("code");
        hex.textContent = pal[kind].toUpperCase();
        row.append(input, name, hex);
        groups.append(row);
      }
    };
    reset.disabled = locked;
    reset.onclick = () => {
      resetSlotPalette();
      this.applyColors(this.colors.own);
      build();
    };
    build();
    document.body.append(panel);
    const anchor = document.getElementById("rpColorEdit")?.getBoundingClientRect();
    if (anchor) {
      panel.style.left = Math.max(8, Math.min(innerWidth - 330, anchor.left)) + "px";
      panel.style.top = Math.max(8, Math.min(innerHeight - panel.offsetHeight - 8, anchor.bottom + 8)) + "px";
    }
  }

  private syncPovBtns() {
    const val = String(this.teamView);
    for (const b of $("rpPovBar").querySelectorAll<HTMLButtonElement>("button[data-pov]")) {
      b.classList.toggle("on", b.dataset.pov === val);
    }
    $("rpFowBar").hidden = this.teamView === "all";
  }

  /** 收起/展开左侧战报抽屉（例如打开单位库时临时让位） */
  setDrawerOpen(open: boolean) {
    this.drawerOpen = open;
    if (this.replay) $("replayDrawer").hidden = !open;
    $("rpDrawerBtn").classList.toggle("on", open);
  }

  /** 刷新图标样式（如用户切换了游戏标牌 / 北约军标） */
  refreshIcons() {
    if (!this.replay) return;
    this.labels.clear();
    for (const el of this.supplyPool.values()) el.remove();
    this.supplyPool.clear();
    if (this.frame) this.placeLabels();
    if (this.selectedNetId !== null) this.renderUnitCard();
  }

  /** 地形高差夸张或视角变更后刷新回放 3D 对象高度 */
  refresh3D() {
    if (!this.replay || !this.frame) return;
    if (this.fogMesh) {
      this.fogMesh.scale.y = this.view.exag;
      (this.fogMesh.material as THREE.MeshBasicMaterial).depthTest = this.view.mode === "3d";
    }
    this.sync3D(true);
    this.placeLabels();
    this.view.requestRender();
  }

  // ---------- 房间共享回放同步 ----------

  private updatePermissions() {
    const locked = this.store.watchingLecture;
    for (const el of document.querySelectorAll<HTMLButtonElement | HTMLInputElement>("#rpPlay, #rpScrub, #rpSpeed button, #rpExitBtn")) {
      el.disabled = locked;
    }
    $("rpScrub").title = locked ? "讲解式下只有讲解师可以调整进度" : "";
    if (locked) {
      // 处理讲解开始时仍在拖动进度条、上传或解码本机文件的情况。
      if (this.pending?.fileId === null) this.cancelLoad();
      if (this.scrubRaf) cancelAnimationFrame(this.scrubRaf);
      this.scrubRaf = 0;
      this.pendingScrubMs = null;
      this.scrubbing = false;
      this.stopFollow();
      if (this.replay && !this.loadedFileId) this.exit(false, true);
      void this.applyRoomState();
    }
    this.syncPlayBtn();
    this.updateSyncTag();
  }

  private roomObserver = (e: Y.YMapEvent<unknown>) => {
    if (e.transaction.origin === "local-replay") return;
    void this.applyRoomState();
  };

  private cancelLoad() {
    this.pending?.controller.abort();
    if (this.pending) this.host.setLoading(null);
    this.pending = null;
    this.failedFileId = "";
    $("rpSyncError").hidden = true;
  }

  private beginLoad(fileId: string | null) {
    this.cancelLoad();
    const controller = new AbortController();
    this.pending = { controller, fileId };
    return controller.signal;
  }

  private attachRoomSync() {
    this.cancelLoad();
    if (this.loadedFileId) this.exit(false, true);
    this.observedMap?.unobserve(this.roomObserver);
    this.observedMap = this.store.replayState;
    this.observedMap.observe(this.roomObserver);
    const p = this.store.provider;
    if (p) {
      // IndexedDB 可能先于网络返回旧回放。初次进房及每次重连，等服务端同步完成再取当前状态。
      p.on("sync", (synced) => {
        if (p !== this.store.provider) return;
        this.updateSyncTag();
        if (synced) void this.applyRoomState(true);
      });
      if (p.synced) void this.applyRoomState();
    }
    this.updateSyncTag();
  }

  private replayApiUrl(suffix: string): string {
    const u = new URL(`ws/replays/${suffix}`, location.href);
    return u.href;
  }

  private async uploadToRoom(ab: ArrayBuffer, signal: AbortSignal): Promise<string> {
    const room = this.store.room;
    if (!room) return "";
    const r = await fetch(this.replayApiUrl(room.id), {
      method: "POST",
      headers: { "x-room-key": room.key, "content-type": "application/zip" },
      body: ab,
      signal,
    });
    if (r.status === 413) throw new Error("文件超过上传上限");
    if (!r.ok) throw new Error(`上传失败（HTTP ${r.status}）`);
    const j = (await r.json()) as { fileId?: string };
    if (!j.fileId) throw new Error("服务器未返回回放编号");
    return j.fileId;
  }

  private publishRoomState(force = false, exiting = false) {
    // 本机回放（含上传失败）不能改写其他人的进度。
    if (this.store.watchingLecture || !this.store.room || !this.store.provider?.synced || (!exiting && !this.loadedFileId)) return;
    const now = Date.now();
    if (!force && now - this.lastRoomPub < 110) return;
    this.lastRoomPub = now;
    const rm = this.store.replayState;
    this.store.doc.transact(() => {
      if (exiting || !this.replay) {
        rm.set("fileId", "");
        rm.set("playing", false);
        rm.set("updatedAt", now);
        rm.set("by", this.host.author());
        return;
      }
      rm.set("fileId", this.loadedFileId);
      rm.set("fileName", this.loadedFileName);
      rm.set("mapSlug", this.host.currentSlug());
      rm.set("fightId", this.replay.header.fightId);
      rm.set("playing", this.playing);
      rm.set("baseTMs", Math.round(this.tMs));
      rm.set("speed", this.speed);
      rm.set("updatedAt", now);
      rm.set("by", this.host.author());
    }, "local-replay");
    this.updateSyncTag();
  }

  private async applyRoomState(retry = false) {
    const room = this.store.room;
    if (!room || !this.store.provider?.synced || this.pending?.fileId === null) return;
    const rm = this.store.replayState;
    const fileId = String(rm.get("fileId") ?? "");
    if (this.pending?.fileId === fileId) return;
    if (this.pending || (this.failedFileId && this.failedFileId !== fileId)) this.cancelLoad();
    if (!fileId) {
      if (this.loadedFileId) this.exit(false, true);
      this.updateSyncTag();
      return;
    }

    if (fileId !== this.loadedFileId) {
      if (this.failedFileId === fileId && !retry) return;
      const reload = this.failedFileId === fileId;
      if (this.loadedFileId) this.exit(false, true);
      const signal = this.beginLoad(fileId);
      const fileName = String(rm.get("fileName") || "room.replay.zip");
      this.host.setLoading(`同步房间回放 ${fileName}…`);
      try {
        const ab = await downloadReplay(this.replayApiUrl(`${room.id}/${fileId}`), room.key, signal,
          () => this.host.setLoading("下载中断，正在重试…"), reload);
        signal.throwIfAborted();
        await this.loadArrayBuffer(ab, fileName, fileId, true, signal);
      } catch (err) {
        if (signal.aborted) return;
        this.failedFileId = fileId;
        $("rpSyncError").querySelector("span")!.textContent = `回放未同步 · ${(err as Error).message}`;
        $("rpSyncError").hidden = false;
      } finally {
        if (!signal.aborted) {
          this.pending = null;
          this.host.setLoading(null);
        }
      }
      // 解码期间房间可能已暂停、变速或跳转，读取最新进度。
      if (!signal.aborted && this.loadedFileId === fileId) void this.applyRoomState();
      return;
    }

    if (!this.replay) return;
    const remotePlaying = Boolean(rm.get("playing"));
    const remoteSpeed = Number(rm.get("speed")) || 4;
    const remoteBase = Number(rm.get("baseTMs")) || 0;
    const remoteAt = Number(rm.get("updatedAt")) || Date.now();
    const targetT = Math.max(
      0,
      Math.min(
        this.replay.header.durationMs,
        remotePlaying ? remoteBase + Math.max(0, Date.now() - remoteAt) * remoteSpeed : remoteBase,
      ),
    );
    const speedChanged = this.speed !== remoteSpeed;
    this.speed = remoteSpeed;
    this.syncSpeedBtns();
    const drift = Math.abs(this.tMs - targetT);
    const stateChanged = this.playing !== remotePlaying;
    this.playing = remotePlaying;
    this.syncPlayBtn();
    if (!remotePlaying) this.audio.stop();
    else if (stateChanged) void this.audio.unlock().catch(() => { /* 等用户手势 */ });
    if (!this.scrubbing && (drift > 350 || !remotePlaying || stateChanged || speedChanged)) {
      this.seek(targetT, !remotePlaying, true);
    }
    if (this.playing) this.startLoop();
    else {
      this.stopLoop();
      this.syncSelectionOverlay();
    }
    this.updateSyncTag();
  }

  private updateSyncTag() {
    const el = document.getElementById("rpSyncTag");
    if (!el) return;
    if (!this.store.room || !this.replay) {
      el.hidden = true;
      return;
    }
    const by = String(this.store.replayState.get("by") ?? "");
    const synced = Boolean(this.loadedFileId && this.store.provider?.synced);
    el.hidden = false;
    el.classList.toggle("ok", synced);
    if (synced && this.store.lecturer !== null) {
      el.textContent = this.store.isLecturer ? "讲解式 · 你控制时间轴" : "讲解式 · 时间轴由讲解师控制";
      return;
    }
    el.textContent = synced
      ? by
        ? `房间同步 · ${by}${this.playing ? " 播放" : " 暂停"}`
        : "房间同步"
      : this.loadedFileId ? "等待房间重连…" : this.uploadError ? `仅本机（${this.uploadError}）` : "仅本机";
  }

  // ---------- 加载回放 ----------

  async loadFile(file: File) {
    if (this.store.watchingLecture) return;
    const signal = this.beginLoad(null);
    this.host.setLoading(`解析回放 ${file.name}…`);
    try {
      const ab = await file.arrayBuffer();
      signal.throwIfAborted();
      let fileId = "";
      this.uploadError = "";
      if (this.store.room) {
        this.host.setLoading(`上传并同步回放到房间（${(ab.byteLength / 1048576).toFixed(1)} MB）…`);
        try {
          fileId = await this.uploadToRoom(ab, signal);
        } catch (err) {
          signal.throwIfAborted();
          this.uploadError = err instanceof TypeError ? "上传中断" : (err as Error).message;
        }
      }
      signal.throwIfAborted();
      await this.loadArrayBuffer(ab, file.name, fileId, false, signal);
    } catch (err) {
      if (!signal.aborted) alert(`回放加载失败：${(err as Error).message}`);
    } finally {
      if (!signal.aborted) {
        this.pending = null;
        this.host.setLoading(null);
      }
    }
  }

  private async loadArrayBuffer(ab: ArrayBuffer, fileName: string, fileId: string, fromRemote: boolean, signal: AbortSignal) {
    const { zip, header } = await peekReplayZip(ab);
    signal.throwIfAborted();
    const matched = matchReplayMap(header, this.host.maps());
    await this.host.ensureMap(matched?.slug, signal);
    signal.throwIfAborted();
    const hf = this.view.hf;
    if (!hf) throw new Error("尚未加载地图");
    this.host.setLoading(`解码战局时间轴（${Math.round(header.durationMs / 60000)} 分钟）…`);
    const parsed = await parseReplayStream(zip, header, hf.H, this.overlay.caps);
    signal.throwIfAborted();
    if (hf !== this.view.hf) throw new Error("地图已切换，请重新加载回放");
    this.enterReplay(parsed, fileId, fileName, fromRemote);
  }

  private enterReplay(parsed: ParsedReplay, fileId: string, fileName: string, fromRemote: boolean) {
    this.exit(true, true);
    this.replay = parsed;
    this.cardAmmo = [];
    this.audio.setReplay(parsed);
    this.initColors(parsed);
    this.loadedFileId = fileId;
    this.loadedFileName = fileName;
    this.filterPlayerId = null;
    this.selectedNetId = null;
    this.mergedSel = null;
    this.followSelected = false;
    this.catFilter = "all";
    this.killCatRole = "any";
    this.teamView = "all";
    this.showTeamFog = true;
    this.hideUnspotted = true;
    this.spottedUnits.clear();
    this.spottedSupplies.clear();
    this.lastFogSync = 0;
    this.activeTab = "overview";
    this.kdScope = "live";
    this.killHighOnly = false;
    this.killFollowPlayer = true;
    this.lastKdSync = 0;
    this.lastSelSync = 0;
    this.lastRubbleCount = -1;
    this.drawerOpen = true;
    $<HTMLInputElement>("rpFowMesh").checked = true;
    $<HTMLInputElement>("rpFowHide").checked = true;
    this.buildFogMesh();
    if (this.view.hf) this.combat.setReplay(parsed, this.view.hf);

    // 预解析 0x00 0x54 建筑摧毁事件对应的真实 3D 建筑索引（去重避免同次轰炸重复命中同一栋楼）
    const usedBld = new Set<number>();
    this.resolvedBuildings = [];
    for (const ev of parsed.buildingDestroys) {
      const hit =
        this.scenery.findBuilding(ev.x, ev.y, 180, { includeNonEnterable: false, includeDestroyed: true, exclude: usedBld }) ??
        this.scenery.findBuilding(ev.x, ev.y, 180, { includeNonEnterable: true, includeDestroyed: true, exclude: usedBld });
      if (hit) {
        usedBld.add(hit.idx);
        this.resolvedBuildings.push({ t: ev.t, idx: hit.idx });
      }
    }

    this.tMs = 0; // 时间轴已按比赛开始对齐（BA-Briefing 算法），从正式开局计时
    this.playing = !fromRemote;
    this.group.visible = true;
    this.labelRoot.hidden = false;
    $("replayDock").hidden = false;
    $("replayDrawer").hidden = false;
    $("rpDrawerBtn").classList.add("on");
    document.body.classList.add("replay-mode");

    const scrub = $<HTMLInputElement>("rpScrub");
    scrub.max = String(Math.max(1000, parsed.header.durationMs));
    scrub.value = String(this.tMs);
    $("rpDur").textContent = fmtTime(parsed.header.durationMs);
    this.renderPhaseTicks();
    this.renderActivity();
    this.syncLifeBar();
    this.syncPovBtns();
    this.syncCatBtns();
    this.syncSpeedBtns();
    this.syncPlayBtn();
    this.renderDrawer();
    this.host.onModeChange(true);
    this.seek(this.tMs, true, true);
    if (!fromRemote && fileId) this.publishRoomState(true);
    else this.updateSyncTag();
    if (this.playing) {
      this.startLoop();
      void this.audio.unlock().catch(() => { /* 浏览器尚未允许自动播放时，等下一次用户手势再试 */ });
    }
  }

  private renderActivity() {
    if (!this.replay) return;
    const { header, kills, capEvents } = this.replay;
    const bins = activityBins(header.durationMs, kills, capEvents);
    const peak = Math.max(1, ...bins.map(b => b.kills[0] + b.kills[1]));
    const bar = $("rpActivity");
    const hint = $("rpActivityHint");
    bar.replaceChildren();
    hint.hidden = true;
    const points = this.overlay.caps.map(c => c.label[0]);
    bins.forEach(b => {
      const col = document.createElement("div");
      col.style.flexGrow = String(b.to - b.from);
      for (const team of [0, 1] as const) {
        const part = document.createElement("i");
        part.className = "t" + team;
        part.style.height = (b.kills[team] * 100 / peak) + "%";
        col.append(part);
      }
      const last = b.changes.at(-1);
      if (last) {
        const marker = document.createElement("b");
        if (last.owner !== -1) marker.className = "t" + last.owner;
        col.append(marker);
      }
      col.onpointerenter = () => {
        const changes = b.changes.map(c => {
          const side = c.owner === -1 ? "中立" : this.colors.name(c.owner);
          return fmtTime(c.t) + "  " + (points[c.capIdx] ?? c.capIdx + 1) + " → " + side;
        });
        hint.textContent = [
          `${fmtTime(b.from)} – ${fmtTime(b.to)}　击毁`,
          `${this.colors.name(0)}  ${b.kills[0]}　${this.colors.name(1)}  ${b.kills[1]}`,
          ...changes.slice(0, 4),
          ...(changes.length > 4 ? [`另有 ${changes.length - 4} 次占点变化`] : []),
          this.store.watchingLecture ? "进度由讲解师控制" : "点击跳到这段开头",
        ].join("\n");
        hint.style.left = `${(b.from + b.to) * 50 / Math.max(1, header.durationMs)}%`;
        hint.hidden = false;
      };
      col.onclick = () => this.seek(b.from, true, false, true);
      bar.append(col);
    });
    bar.onpointerleave = () => { hint.hidden = true; };
  }

  private renderPhaseTicks() {
    const box = $("rpPhaseTicks");
    if (!this.replay) { box.innerHTML = ""; return; }
    const dur = Math.max(1, this.replay.header.durationMs);
    const marks: { t: number; label: string }[] = [];
    this.replay.phaseEndsMs.forEach((t, i) => {
      if (t > 0 && t < dur - 5000) marks.push({ t, label: `P${i + 2}` });
    });
    box.innerHTML = marks
      .map((m) => `<i class="rp-ptick" style="left:${((m.t / dur) * 100).toFixed(2)}%" data-lbl="${m.label}"></i>`)
      .join("");
  }

  private syncLifeBar() {
    const bar = $("rpLifeBar");
    if (!this.replay || this.selectedNetId === null) {
      bar.hidden = true;
      return;
    }
    const tr = this.replay.unitByNetId.get(this.selectedNetId);
    if (!tr) {
      bar.hidden = true;
      return;
    }
    const dur = Math.max(1, this.replay.header.durationMs);
    const left = Math.max(0, Math.min(100, (tr.spawnMs / dur) * 100));
    // 阵亡单位的存活条止于击毁时刻（空中单位的 despawnMs 是坠机时刻，不能当寿命终点）
    const endMs = tr.deathReason === 2 && tr.deathMs >= 0 ? tr.deathMs : tr.despawnMs;
    const right = Math.max(left, Math.min(100, (Math.min(dur, endMs) / dur) * 100));
    bar.hidden = false;
    bar.style.left = `${left.toFixed(2)}%`;
    bar.style.width = `${Math.max(0.6, right - left).toFixed(2)}%`;
    bar.style.setProperty("--lc", this.colors.player(tr.clientId, tr.team));
  }

  private syncCatBtns() {
    for (const b of $("rpCatBar").querySelectorAll<HTMLButtonElement>("button[data-cat]")) {
      b.classList.toggle("on", b.dataset.cat === this.catFilter);
    }
  }

  exit(silent = false, fromRemote = false) {
    if (!fromRemote && this.store.watchingLecture) return;
    if (!silent) this.cancelLoad();
    const hadSynced = Boolean(this.loadedFileId);
    this.stopLoop();
    this.audio.setReplay(null);
    if (this.scrubRaf) {
      cancelAnimationFrame(this.scrubRaf);
      this.scrubRaf = 0;
    }
    this.scrubbing = false;
    this.pendingScrubMs = null;
    this.replay = null;
    this.cardAmmo = [];
    this.overlay.setOwnTeam(0);
    document.documentElement.style.removeProperty("--team-0");
    document.documentElement.style.removeProperty("--team-1");
    this.frame = null;
    this.resolvedBuildings = [];
    this.lastRubbleCount = -1;
    this.selectedNetId = null;
    this.mergedSel = null;
    this.followSelected = false;
    this.filterPlayerId = null;
    this.teamView = "all";
    this.spottedUnits.clear();
    this.spottedSupplies.clear();
    if (this.fogMesh) this.fogMesh.visible = false;
    $("rpFowBar").hidden = true;
    this.loadedFileId = "";
    this.loadedFileName = "";
    this.playing = false;
    this.lastSmokeSig = "";
    this.group.visible = false;
    this.unitMesh.count = 0;
    this.smokeCloudMesh.count = 0;
    this.smokeRingMesh.count = 0;
    this.smokeCanopyMesh.count = 0;
    this.supplyRingMesh.count = 0;
    this.supplyFillMesh.count = 0;
    this.killMesh.count = 0;
    this.lineGeo.setDrawRange(0, 0);
    this.combat.clear();
    this.labels.clear();
    for (const el of this.supplyPool.values()) el.remove();
    this.supplyPool.clear();
    this.labelRoot.hidden = true;
    $("replayDock").hidden = true;
    $("rpActivity").replaceChildren();
    $("rpActivityHint").hidden = true;
    $("replayDrawer").hidden = true;
    $("replayCard").hidden = true;
    $("rpLifeBar").hidden = true;
    const kf = document.getElementById("rpKillFeed");
    if (kf) { kf.hidden = true; kf.replaceChildren(); }
    this.lastKillFeedHtml = "";
    clearKillFeedCache();
    this.frameMinis.length = 0;
    this.host.syncReplayMinis([]);
    document.body.classList.remove("replay-mode");
    this.overlay.setCapOwners(null);
    this.overlay.clearSelection();
    this.overlay.setMeasure(null);
    if (!silent) {
      if (!fromRemote && hadSynced) this.publishRoomState(true, true);
      this.host.onRubbleChanged();
      this.host.onSmokesChanged();
      this.host.onModeChange(false);
    }
    this.view.requestRender();
  }

  togglePlay(fromRemote = false) {
    if (!fromRemote && this.store.watchingLecture) return;
    if (!this.replay) return;
    this.playing = !this.playing;
    if (this.playing && this.tMs >= this.replay.header.durationMs - 100) this.tMs = 0;
    this.syncPlayBtn();
    if (!fromRemote) this.publishRoomState(true);
    if (this.playing) {
      this.startLoop();
      void this.audio.unlock().catch(() => { /* 浏览器尚未允许自动播放时，等下一次用户手势再试 */ });
    }
    else {
      this.stopLoop();
      this.audio.stop();
      this.syncSelectionOverlay();
    }
  }

  setSpeed(v: number, fromRemote = false) {
    if (!fromRemote && this.store.watchingLecture) return;
    this.lastPerf = performance.now();
    this.speed = v;
    this.syncSpeedBtns();
    if (!fromRemote) this.publishRoomState(true);
  }

  seek(tMs: number, updateOverlay = false, fromRemote = false, forcePub = false, skipScrubInput = false) {
    if (!fromRemote && this.store.watchingLecture) return;
    if (!this.replay) return;
    this.audio.stop();
    this.lastPerf = performance.now();
    this.tMs = Math.max(0, Math.min(this.replay.header.durationMs, tMs));
    this.frame = sampleReplayFrame(this.replay, this.tMs);
    this.sync3D(true);
    this.syncTimelineUI(true, true, skipScrubInput);
    if (updateOverlay || !this.playing) {
      this.syncSelectionOverlay(false);
      this.updateSelectedCardLive();
    }
    if (!fromRemote) this.publishRoomState(forcePub);
    this.view.requestRender();
  }

  /** 拖动进度条期间的轻量逐帧采样：不重设 slider.value、不阻塞全队战争迷雾与出勤表重建，消除滑块抖动 */
  private scheduleScrub(targetMs: number) {
    if (this.store.watchingLecture) return;
    if (!this.replay) return;
    this.pendingScrubMs = Math.max(0, Math.min(this.replay.header.durationMs, targetMs));
    $("rpTime").textContent = fmtTime(this.pendingScrubMs);
    if (this.scrubRaf) return;
    this.scrubRaf = requestAnimationFrame(() => {
      this.scrubRaf = 0;
      if (!this.replay || this.pendingScrubMs === null) return;
      const ms = this.pendingScrubMs;
      this.pendingScrubMs = null;
      this.tMs = ms;
      this.frame = sampleReplayFrame(this.replay, this.tMs);
      this.sync3D(false);
      this.syncTimelineUI(true, false, true);
      if (this.selectedNetId !== null) {
        const now = performance.now();
        if (now - this.lastSelSync > 100) {
          this.lastSelSync = now;
          this.syncSelectionOverlay(true);
          this.updateSelectedCardLive();
        }
      }
      this.view.requestRender();
    });
  }

  private commitScrub(targetMs: number) {
    if (this.store.watchingLecture) return;
    if (this.scrubRaf) {
      cancelAnimationFrame(this.scrubRaf);
      this.scrubRaf = 0;
    }
    this.pendingScrubMs = null;
    this.scrubbing = false;
    this.lastPerf = performance.now();
    this.seek(targetMs, true, false, true, true);
  }

  /** 清除回放中选中的单位（Esc 回调） */
  clearInspect(): boolean {
    if (this.selectedNetId !== null) {
      this.selectUnit(null);
      return true;
    }
    return false;
  }

  private startLoop() {
    if (this.rafId) return;
    this.lastPerf = performance.now();
    const tick = (now: number) => {
      if (!this.playing || !this.replay) {
        this.rafId = 0;
        return;
      }
      // 共享播放按实际经过时间推进，低帧率和后台标签恢复时不能丢掉整段时间。
      const elapsed = Math.max(0, now - this.lastPerf);
      const dt = this.loadedFileId ? elapsed : Math.min(100, elapsed);
      this.lastPerf = now;
      if (this.scrubbing) {
        // 拖动进度条时暂停推进并禁止回写 slider.value，松手后从新位置无缝续播
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      const fromT = this.tMs;
      this.tMs += dt * this.speed;
      if (this.tMs >= this.replay.header.durationMs) {
        this.tMs = this.replay.header.durationMs;
        this.playing = false;
        this.syncPlayBtn();
        this.audio.stop();
        this.publishRoomState(true);
      }
      this.frame = sampleReplayFrame(this.replay, this.tMs);
      this.sync3D();
      this.syncTimelineUI(now - this.lastUiSync > 120);
      // 战斗音效：只在正常播放的短窗口内触发；卡顿/后台恢复（elapsed ≥ 900 ms）整段跳过，避免爆音。
      if (this.playing && elapsed < 900 && this.tMs > fromT) {
        this.audio.tick(fromT, this.tMs, this.audioListener(), (x, y) => this.soundGround(x, y));
      }
      if (now - this.lastUiSync > 120) this.lastUiSync = now;
      // 播放期间实时追踪选中单位：视角跟随 + 节流刷新射程圈/视野/信息卡
      if (this.selectedNetId !== null) {
        const track = this.replay.unitByNetId.get(this.selectedNetId);
        if (track && this.followSelected) {
          const s = unitPhaseAt(track, this.tMs) === "alive" ? sampleUnitAt(track, this.tMs) : null;
          if (s && !s.inTransport) this.view.centerOn(s.x, s.y, 0.22);
        }
        if (now - this.lastSelSync > 260) {
          this.lastSelSync = now;
          this.syncSelectionOverlay(true);
          this.updateSelectedCardLive();
        }
      }
      this.view.requestRender();
      if (this.playing) this.rafId = requestAnimationFrame(tick);
      else {
        this.rafId = 0;
        this.syncSelectionOverlay(false);
        this.updateSelectedCardLive();
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopLoop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  // ---------- 3D 渲染与标签更新 ----------

  private sync3D(forceFog = false) {
    const f = this.frame;
    const r = this.replay;
    const hf = this.view.hf;
    if (!f || !r || !hf) return;
    const e = this.view.exag;
    const dummy = new THREE.Object3D();
    const col = new THREE.Color();

    // 0. 同步占领点实时归属颜色与实时拆楼坍塌状态
    this.overlay.setCapOwners(f.capOwners);
    let bCount = 0;
    for (const b of this.resolvedBuildings) {
      if (b.t > f.tMs) break;
      bCount++;
    }
    let envChanged = false;
    if (bCount !== this.lastRubbleCount) {
      this.lastRubbleCount = bCount;
      this.host.onRubbleChanged();
      envChanged = true;
    }

    // 1. 活跃烟幕同步到 3D（统一柔和羽化云团 + 清晰虚线边界环）与 HeightField
    const smList = this.showSmokes ? f.smokes : [];
    const sCount = Math.min(MAX_SMOKES, smList.length);
    const is3d = this.view.mode === "3d";
    for (let i = 0; i < sCount; i++) {
      const sm = smList[i];
      const g = hf.meshHeight(sm.x, sm.y) * e;
      const age = f.tMs - sm.t;
      const rem = sm.endT - f.tMs;
      // 平滑展开（1.5s）与消散（最后 3s），让烟幕自然舒展而非突兀闪现
      const grow = Math.min(1, 0.45 + 0.55 * (age / 1500));
      const fade = Math.min(1, 0.45 + 0.55 * (rem / 3000));
      const sc = sm.r * Math.min(grow, fade);
      const rot = ((sm.unitNetId * 1.73 + sm.t * 0.0013) % (Math.PI * 2));
      col.set(sm.source === "arty" ? 0xdbeafe : 0xe2e8f0);

      dummy.position.set(sm.x, g + 2.6, sm.y);
      dummy.rotation.set(0, rot, 0);
      dummy.scale.set(sc * 1.04, 1, sc * 1.04);
      dummy.updateMatrix();
      this.smokeCloudMesh.setMatrixAt(i, dummy.matrix);
      this.smokeCloudMesh.setColorAt(i, col);

      dummy.position.set(sm.x, g + 3.0, sm.y);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(sc, 1, sc);
      dummy.updateMatrix();
      this.smokeRingMesh.setMatrixAt(i, dummy.matrix);
      this.smokeRingMesh.setColorAt(i, col);

      if (is3d) {
        dummy.position.set(sm.x, g + SMOKE_HEIGHT * 0.55, sm.y);
        dummy.rotation.set(0, -rot * 0.7, 0);
        dummy.scale.set(sc * 0.82, 1, sc * 0.82);
        dummy.updateMatrix();
        this.smokeCanopyMesh.setMatrixAt(i, dummy.matrix);
        this.smokeCanopyMesh.setColorAt(i, col);
      }
    }
    this.smokeCloudMesh.count = sCount;
    this.smokeRingMesh.count = sCount;
    this.smokeCanopyMesh.count = is3d ? sCount : 0;
    this.smokeCloudMesh.instanceMatrix.needsUpdate = true;
    this.smokeRingMesh.instanceMatrix.needsUpdate = true;
    this.smokeCanopyMesh.instanceMatrix.needsUpdate = true;
    if (this.smokeCloudMesh.instanceColor) this.smokeCloudMesh.instanceColor.needsUpdate = true;
    if (this.smokeRingMesh.instanceColor) this.smokeRingMesh.instanceColor.needsUpdate = true;
    if (this.smokeCanopyMesh.instanceColor) this.smokeCanopyMesh.instanceColor.needsUpdate = true;
    const smSig = smList.map((s) => `${s.unitNetId}:${s.t}`).join(",");
    if (smSig !== this.lastSmokeSig) {
      this.lastSmokeSig = smSig;
      this.host.onSmokesChanged();
      envChanged = true;
    }

    // 1.5 固定阵营视角：在最新烟幕与拆楼同步到 HeightField 后更新全队联合 3D 视野与敌军发现状态
    this.syncTeamVision(forceFog || envChanged);

    // 2. 活跃补给堆（50 m 补给半径圈 + 半透明底盘，按玩家分色）
    let supIdx = 0;
    if (this.showSupplies) {
      for (const sp of f.supplies) {
        if (supIdx >= MAX_SUPPLIES) break;
        const s = sp.supply;
        if (this.enemySupplyVis(s.netId, s.team) === "hide") continue;
        if (this.filterPlayerId !== null && s.clientId !== this.filterPlayerId) continue;
        if (!hf.inside(s.x, s.y)) continue;
        const g = hf.meshHeight(s.x, s.y) * e;
        dummy.position.set(s.x, g + 1.8, s.y);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        col.set(this.colors.player(s.clientId, s.team));
        this.supplyRingMesh.setMatrixAt(supIdx, dummy.matrix);
        this.supplyRingMesh.setColorAt(supIdx, col);
        this.supplyFillMesh.setMatrixAt(supIdx, dummy.matrix);
        this.supplyFillMesh.setColorAt(supIdx, col);
        supIdx++;
      }
    }
    this.supplyRingMesh.count = supIdx;
    this.supplyFillMesh.count = supIdx;
    this.supplyRingMesh.instanceMatrix.needsUpdate = true;
    this.supplyFillMesh.instanceMatrix.needsUpdate = true;
    if (this.supplyRingMesh.instanceColor) this.supplyRingMesh.instanceColor.needsUpdate = true;
    if (this.supplyFillMesh.instanceColor) this.supplyFillMesh.instanceColor.needsUpdate = true;

    // 3. 单位地面光圈（按玩家分色）+ 空中单位垂线
    let uIdx = 0;
    let lIdx = 0;
    const pushLine = (
      ax: number, ay: number, az: number,
      bx: number, by: number, bz: number,
      r1: number, g1: number, b1: number,
      r2: number, g2: number, b2: number,
    ) => {
      if (lIdx >= MAX_LINES) return;
      const o = lIdx * 6;
      this.linePos[o] = ax; this.linePos[o + 1] = ay; this.linePos[o + 2] = az;
      this.linePos[o + 3] = bx; this.linePos[o + 4] = by; this.linePos[o + 5] = bz;
      this.lineCol[o] = r1; this.lineCol[o + 1] = g1; this.lineCol[o + 2] = b1;
      this.lineCol[o + 3] = r2; this.lineCol[o + 4] = g2; this.lineCol[o + 5] = b2;
      lIdx++;
    };

    for (const u of f.units) {
      if (u.inTransport) continue;
      if (!this.matchesCat(u.track)) continue;
      if (this.enemyVis(u.track.netId, u.track.team) === "hide") continue;
      if (this.filterPlayerId !== null && u.track.clientId !== this.filterPlayerId) continue;
      if (!hf.inside(u.x, u.y)) continue;
      if (u.phase === "wreck") {
        // 阵亡残骸（地面载具）：只保留灰暗兵模，不画地面光圈 / 空中垂线，不参与选中高亮，也不出标签；
        // 位置冻结在击毁时刻（采样已按 deathMs 取），存在窗口由 unitPhaseAt 决定（最多 WRECK_SECONDS 秒）。
        this.frameMinis.push({
          netId: u.track.netId,
          unitId: u.track.unitId,
          x: u.x,
          y: u.y,
          elev: u.elev,
          yaw: u.yaw,
          color: WRECK_COLOR,
          wreck: true,
        });
        continue;
      }
      const pHex = this.colors.player(u.track.clientId, u.track.team);
      this.frameMinis.push({
        netId: u.track.netId,
        unitId: u.track.unitId,
        x: u.x,
        y: u.y,
        elev: u.elev,
        yaw: u.yaw,
        color: pHex,
        roof: u.inBuilding ? this.scenery.garrisonAt(u.x, u.y)?.standH ?? 0 : 0,
      });
      const g = hf.meshHeight(u.x, u.y) * e;
      const alt = Math.max(0, u.elev - hf.ground(u.x, u.y));
      const y3 = g + (alt > 8 ? alt : 2.2);
      if (uIdx < MAX_UNITS) {
        dummy.position.set(u.x, g + 2.2, u.y);
        dummy.rotation.set(0, 0, 0);
        const sc = u.track.netId === this.selectedNetId ? 2.1 : u.firing ? 1.55 : 1.05;
        dummy.scale.set(sc, 1, sc);
        dummy.updateMatrix();
        this.unitMesh.setMatrixAt(uIdx, dummy.matrix);
        col.set(u.track.netId === this.selectedNetId ? "#eab308" : u.firing ? "#fde047" : pHex);
        this.unitMesh.setColorAt(uIdx, col);
        uIdx++;
      }
      if (alt > 12) {
        const c = col.set(pHex);
        pushLine(u.x, g + 1, u.y, u.x, y3, u.y, c.r * 0.4, c.g * 0.4, c.b * 0.4, c.r, c.g, c.b);
      }
    }
    this.unitMesh.count = uIdx;
    this.unitMesh.instanceMatrix.needsUpdate = true;
    if (this.unitMesh.instanceColor) this.unitMesh.instanceColor.needsUpdate = true;
    this.host.syncReplayMinis(this.frameMinis);
    this.frameMinis.length = 0;

    // 4. 战斗模拟（移植 BA-Briefing）：按弹药表推算弹道，画曳光/尾迹、射弹模型、落点圈与间瞄/航弹预警；
    //    沿射手玩家色（保留敌我识别），「弹道与尾迹」开关（rpTracersBtn）随之显隐
    this.combat.draw(f.tMs, {
      hf,
      exag: e,
      wpp: this.view.metersPerPixel(),
      camera: this.view.camera,
      shots: this.showTracers,
      colors: {
        shot: (clientId, team, shooterNetId) =>
          this.enemyVis(shooterNetId, team) === "hide" ? null : this.colors.player(clientId, team),
        missile: (clientId, team) => this.colors.player(clientId, team),
      },
    });
    (this.lineGeo.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
    (this.lineGeo.getAttribute("color") as THREE.BufferAttribute).needsUpdate = true;
    this.lineGeo.setDrawRange(0, lIdx * 2);

    // 5. 阵亡闪环
    let kIdx = 0;
    for (const k of f.recentKills) {
      if (kIdx >= MAX_KILLS || !hf.inside(k.x, k.y)) continue;
      const age = (f.tMs - k.t) / 5000;
      const rad = 14 + age * 42;
      dummy.position.set(k.x, hf.meshHeight(k.x, k.y) * e + 3.5, k.y);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(rad, 1, rad);
      dummy.updateMatrix();
      this.killMesh.setMatrixAt(kIdx, dummy.matrix);
      kIdx++;
    }
    this.killMesh.count = kIdx;
    this.killMesh.instanceMatrix.needsUpdate = true;
  }

  /** 当前 inBuilding 区间的起始时刻（garrison 事件中 inBuilding=true 的那一条）；不在楼内返回 -1 */
  private buildingEntryMs(track: ReplayUnitTrack, time: number): number {
    const g = track.garrison;
    for (let i = g.length - 1; i >= 0; i--) {
      if (g[i].t <= time) return g[i].inBuilding ? g[i].t : -1;
    }
    return -1;
  }

  /** 步兵存活人数：每人 5 HP（游戏库全部 162 个步兵的 maxHealth = 成员数 × 5）；非步兵 / 无血量返回 null */
  private squadAlive(track: ReplayUnitTrack, time: number): number | null {
    const def = trackUnitDef(track);
    if (!def || def.type !== "Infantry") return null;
    const st = statusAt(track.status, true, time);
    if (st.health == null) return null;
    return Math.max(1, Math.ceil(st.health / 5));
  }

  /** 合并兵牌聚合：血量求和（上限也求和）、压制取最严重者的等级与比例、四部件取各队最严重等级 */
  private aggregateStats(tracks: readonly ReplayUnitTrack[], time: number): MergedBadgeStats {
    let hp = 0;
    let hpMax = 0;
    let hasH = false;
    let hasM = false;
    let ratio: number | null = null;
    let level: number | null = null;
    let anyStress = false;
    let immune = false;
    const comps: [number, number, number, number] = [0, 0, 0, 0];
    let anyComp = false;
    for (const tr of tracks) {
      const def = trackUnitDef(tr);
      const st = statusAt(tr.status, def?.type === "Infantry", time);
      if (st.health != null) { hp += st.health; hasH = true; }
      if (st.maxHealth != null) { hpMax += st.maxHealth; hasM = true; }
      if (st.stressRatio != null) {
        anyStress = true;
        const lv = st.stressLevel ?? 0;
        if (level == null || lv > level) level = lv;
        ratio = Math.max(ratio ?? 0, st.stressRatio);
      }
      if (st.stressImmune) immune = true;
      const c = st.components;
      if (c) {
        anyComp = true;
        for (let i = 0; i < 4; i++) comps[i] = Math.max(comps[i], c[i + 1] ?? 0);
      }
    }
    return {
      health: hasH ? hp : null,
      maxHealth: hasM ? hpMax : null,
      stressRatio: anyStress ? ratio : null,
      stressLevel: anyStress ? level : null,
      stressImmune: !anyStress && immune && tracks.length > 0,
      comps: anyComp ? comps : null,
    };
  }

  /** 合并兵牌：同武器行弹药按小队求和（剩余与上限分别相加） */
  private mergedWeaponRows(tracks: readonly ReplayUnitTrack[]): MergedWeaponRow[] {
    const rows: MergedWeaponRow[] = [];
    const by = new Map<string, MergedWeaponRow>();
    for (const tr of tracks) {
      const def = trackUnitDef(tr);
      if (!def) continue;
      const res = this.resolveWeaponAmmo(tr, def.weapons);
      def.weapons.forEach((w, i) => {
        const c = res[i];
        if (!c || !c.max) return;
        const key = `${w.n}|${w.a ?? ""}`;
        let row = by.get(key);
        if (!row) {
          row = { n: w.n, a: w.a, g: w.g, at: w.at, pen: w.pen, r: w.r, min: w.min, max: 0, items: [] };
          by.set(key, row);
          rows.push(row);
        }
        row.max += c.max;
        row.items.push({ pool: c.pool, max: c.max });
      });
    }
    return rows;
  }

  /** 合并兵牌状态栏：血量合计；压制不合并（逐队列出等级与百分比）；部件取各队最严重等级 */
  private mergedStatusBoxHtml(tracks: readonly ReplayUnitTrack[]): string {
    if (!this.replay) return "";
    const t = this.tMs;
    const items = tracks.map((tr) => {
      const def = trackUnitDef(tr);
      return { tr, def, s: statusAt(tr.status, def?.type === "Infantry", t) };
    });
    let hp = 0;
    let hpMax = 0;
    let hasH = false;
    let hasM = false;
    let aliveSum = 0;
    let aliveOk = true;
    const comps = [0, 0, 0, 0];
    let anyComp = false;
    for (const x of items) {
      if (x.s.health != null) { hp += x.s.health; hasH = true; }
      if (x.s.maxHealth != null) { hpMax += x.s.maxHealth; hasM = true; }
      if (x.def?.type === "Infantry") {
        if (x.s.health == null) aliveOk = false;
        else aliveSum += Math.max(1, Math.ceil(x.s.health / 5));
      } else aliveOk = false;
      const c = x.s.components;
      if (c) {
        anyComp = true;
        for (let i = 0; i < 4; i++) comps[i] = Math.max(comps[i], c[i + 1] ?? 0);
      }
    }
    const stressLines = items.map((x) => {
      const nm = x.def?.name ?? `#${x.tr.unitId}`;
      const pl = this.replay!.players.get(x.tr.clientId);
      const c = this.colors.player(x.tr.clientId, x.tr.team);
      const lv = x.s.stressLevel ?? 0;
      const ratio = x.s.stressRatio;
      const txt = ratio != null ? `${stressNames[lv]} ${Math.round(ratio * 100)}%` : x.s.stressImmune ? "免疫" : "—";
      const col = lv > 0 ? STRESS_COLORS[Math.min(2, lv)] : "";
      return `<div class="uc-stress-line"${col ? ` style="color:${col}"` : ""}><i class="pdot" style="background:${c}"></i>${esc(nm)} <span class="uc-pid" style="color:${c}">#${x.tr.netId}</span>${pl?.name ? ` · ${esc(pl.name)}` : ""}：${txt}</div>`;
    }).join("");
    const bad = componentNames.map((n, i) => [n, comps[i]] as const).filter(([, lv]) => lv > 0);
    const compTxt = anyComp ? (bad.length ? bad.map(([n, lv]) => `${n}${damageNames[lv] ?? "受损"}`).join("、") : "全部正常") : "—";
    const hpTxt = hasH ? `${Math.round(hp * 10) / 10}${hasM ? ` / ${Math.round(hpMax * 10) / 10}` : ""}` : "—";
    const stateTxt = `${tracks.length} 支小队${aliveOk ? ` · 共 ${aliveSum} 人` : ""}`;
    return `<div class="uc-stat"><span>状态</span><b>${stateTxt}</b></div>
      <div class="uc-stat"><span>血量（合计）</span><b>${hpTxt}</b></div>
      <div class="uc-stat uc-stat-wide"><span>压制（逐队，不合并）</span><b class="uc-stress-list">${stressLines || "—"}</b></div>
      <div class="uc-stat uc-stat-wide"><span>部件（最严重）</span><b>${compTxt}</b></div>`;
  }

  private placeLabels() {
    if (!this.replay || !this.frame || !this.view.hf) return;
    const r = this.replay;
    const hf = this.view.hf;
    const w = this.view.canvas.clientWidth;
    const h = this.view.canvas.clientHeight;
    const mpp = this.view.metersPerPixel();
    const compact = mpp > 4.2;
    const brief = document.body.classList.contains("brief");
    // 深色模式下，近景保留不重叠的文字，兵牌始终保留。使用投影坐标，避免逐帧读取 DOM 尺寸。
    const nameBoxes: { x: number; y: number; half: number }[] = [];
    const badges: UnitBadge[] = [];
    const buildings = new Map<string, BldSquad[]>();

    for (const u of this.frame.units) {
      // 阵亡（含残骸）不再画兵牌，与 BA-Briefing unit-labels 的 `time >= unit.death` 跳过一致
      if (u.phase !== "alive" || u.inTransport) continue;
      if (!this.matchesCat(u.track)) continue;
      const visState = this.enemyVis(u.track.netId, u.track.team);
      if (visState === "hide") continue;
      const nid = u.track.netId;
      const alt = Math.max(0, u.elev - hf.ground(u.x, u.y));
      const p = this.view.project(u.x, u.y, alt > 6 ? alt / this.view.exag + 6 : 6);
      const on = p.visible && p.x > -40 && p.y > -40 && p.x < w + 40 && p.y < h + 40;
      if (!on) continue;

      const def = trackUnitDef(u.track);
      const pl = r.players.get(u.track.clientId);
      const sel = nid === this.selectedNetId;
      const dimmed = this.filterPlayerId !== null && u.track.clientId !== this.filterPlayerId;
      const name = def?.name ?? `#${u.track.unitId}`;
      let hideName = !this.showUnitNames || (compact && (brief || !u.firing));
      if (brief && !hideName) {
        const half = Math.max(24, name.length * 3.2 + 6);
        hideName = !sel && nameBoxes.some(b => Math.abs(p.y - b.y) < 19 && Math.abs(p.x - b.x) < half + b.half);
        if (!hideName) nameBoxes.push({ x: p.x, y: p.y, half });
      }
      if (u.inBuilding) {
        // 楼内小队先按建筑分组（garrisonAt 的建筑序号；找不到建筑时按 12 m 网格兜底），稍后合并 / 折叠成最多两组兵牌
        const b = this.scenery.garrisonAt(u.x, u.y);
        const bkey = b ? `b${b.idx}` : `p${Math.round(u.x / 12)},${Math.round(u.y / 12)}`;
        const arr = buildings.get(bkey) ?? [];
        arr.push({
          tr: u.track, def, name, playerName: pl?.name ?? "", color: this.colors.player(u.track.clientId, u.track.team),
          clientId: u.track.clientId, alive: this.squadAlive(u.track, this.tMs), entryMs: this.buildingEntryMs(u.track, this.tMs),
          p: { x: p.x, y: p.y }, compact: !sel && hideName, firing: u.firing, dim: dimmed, ghost: visState === "ghost",
          radarOn: radarOnAt(u.track, this.tMs),
        });
        buildings.set(bkey, arr);
        continue;
      }
      // Briefing 样式兵牌：底板/边框/剪影/血条/压制光晕/四部件由 unit-labels.ts 渲染
      const alive = this.squadAlive(u.track, this.tMs);
      badges.push({
        key: `u:${nid}`,
        netIds: [nid],
        name,
        playerName: pl?.name ?? "",
        color: this.colors.player(u.track.clientId, u.track.team),
        unitId: u.track.unitId,
        optionIds: u.track.optionIds,
        status: u.track.status,
        foot: def?.type === "Infantry",
        time: this.tMs,
        born: u.track.spawnMs,
        deathMs: u.track.deathMs,
        selected: sel,
        firing: u.firing,
        dim: dimmed,
        ghost: visState === "ghost",
        compact: !sel && hideName,
        radarOn: radarOnAt(u.track, this.tMs),
        x: p.x,
        y: p.y,
        countText: alive != null ? String(alive) : undefined,
      });
    }

    // —— 每栋楼最多两组兵牌 ——
    // 单玩家：同型号合并（人数相加）；合并后类型 ≤2 → 各一枚；类型 ≥3 → 已有折叠成 +N，后进入的一支单独一枚
    // 多玩家争夺：每方玩家一组（最多 2 组），组内同型号合并、其余折叠 +N；多出来的玩家并入第 2 组折叠；配色跟随最后进入建筑的玩家
    const byEntry = (a: BldSquad, b: BldSquad) => a.entryMs - b.entryMs || a.tr.netId - b.tr.netId;
    const mergeByType = (list: BldSquad[]): BldSquad[][] => {
      const by = new Map<number, BldSquad[]>();
      for (const s of list) {
        const arr = by.get(s.tr.unitId) ?? [];
        arr.push(s);
        by.set(s.tr.unitId, arr);
      }
      const groups = [...by.values()].map((g) => g.sort(byEntry));
      groups.sort((a, b) => byEntry(a[0], b[0]));
      return groups;
    };
    const makeBadge = (displayed: BldSquad[], folded: BldSquad[], color: string, host: { x: number; y: number }, off: number): UnitBadge => {
      const shown = displayed.slice().sort(byEntry);
      const fold = folded.slice().sort(byEntry);
      const all = [...shown, ...fold];
      const rep = (shown[0] ?? fold[0])!;
      const statSrc = shown.length ? shown : fold;
      const stats = this.aggregateStats(statSrc.map((s) => s.tr), this.tMs);
      const alives = shown.map((s) => s.alive);
      const countText = shown.length
        ? alives.every((v) => v != null) ? String(alives.reduce((a, b) => a + (b ?? 0), 0)) : `×${shown.length}`
        : `+${fold.length}`;
      const foldText = shown.length && fold.length ? `+${fold.length}` : undefined;
      const sel = all.some((s) => s.tr.netId === this.selectedNetId) || (this.mergedSel !== null && all.some((s) => this.mergedSel!.includes(s.tr.netId)));
      const shownSet = new Set(shown);
      const totalAlive = all.every((s) => s.alive != null) ? all.reduce((a, s) => a + (s.alive ?? 0), 0) : null;
      const line = (s: BldSquad) => {
        const pl = s.playerName ? ` · ${s.playerName}` : "";
        return `· ${s.name} #${s.tr.netId}${pl}${s.alive != null ? ` · 人数 ${s.alive}` : ""}${shownSet.has(s) ? "" : "（已折叠）"}`;
      };
      const title = [
        `${all.length} 支小队${totalAlive != null ? ` · 共 ${totalAlive} 人` : ""}${fold.length ? (shown.length ? `（显示 ${shown.length} 支，折叠 ${fold.length} 支）` : `（折叠 ${fold.length} 支）`) : ""}`,
        ...all.filter((s) => shownSet.has(s)).map(line),
        ...fold.map(line),
      ].join("\n");
      const names = [...new Set(shown.map((s) => s.name))];
      return {
        key: `g:${all.map((s) => s.tr.netId).sort((a, b) => a - b).join(",")}`,
        netIds: all.map((s) => s.tr.netId),
        name: shown.length ? (names.length === 1 ? names[0] : `${names[0]} 等 ${shown.length} 支`) : `${fold.length} 支小队`,
        playerName: rep.playerName,
        color,
        unitId: rep.tr.unitId,
        optionIds: rep.tr.optionIds,
        foot: rep.def?.type === "Infantry",
        time: this.tMs,
        born: rep.tr.spawnMs,
        deathMs: -1,
        selected: sel,
        firing: all.some((s) => s.firing),
        dim: this.filterPlayerId !== null && all.every((s) => s.clientId !== this.filterPlayerId),
        ghost: all.every((s) => s.ghost),
        compact: rep.compact,
        radarOn: rep.radarOn,
        x: host.x + off,
        y: host.y,
        countText,
        foldText,
        titleOverride: title,
        merged: stats,
      };
    };

    for (const list of buildings.values()) {
      const squads = [...new Map(list.map((s) => [s.tr.netId, s])).values()];
      if (!squads.length) continue;
      const byPlayer = new Map<number, BldSquad[]>();
      for (const s of squads) {
        const arr = byPlayer.get(s.clientId) ?? [];
        arr.push(s);
        byPlayer.set(s.clientId, arr);
      }
      // 最后进入建筑的小队 / 玩家（平手按 netId 大者）
      let last = squads[0];
      for (const s of squads) if (s.entryMs > last.entryMs || (s.entryMs === last.entryMs && s.tr.netId > last.tr.netId)) last = s;
      const color = this.colors.player(last.clientId, last.tr.team);
      const host = { x: squads[0].p.x, y: squads[0].p.y };
      const plans: { displayed: BldSquad[]; folded: BldSquad[] }[] = [];
      if (byPlayer.size <= 1) {
        const types = mergeByType(squads);
        if (types.length <= 2) {
          for (const g of types) plans.push({ displayed: g, folded: [] });
        } else {
          // 种类 ≥3：后进入的一支单独显示，其余已有折叠为 +N
          plans.push({ displayed: [], folded: squads.filter((s) => s !== last) });
          plans.push({ displayed: [last], folded: [] });
        }
      } else {
        const players = [...byPlayer.entries()]
          .map(([cid, arr]) => ({ cid, arr, lastEntry: Math.max(...arr.map((s) => s.entryMs)), lastNet: Math.max(...arr.map((s) => s.tr.netId)) }))
          .sort((a, b) => b.lastEntry - a.lastEntry || b.lastNet - a.lastNet);
        const shown = players.slice(0, 2);
        const extra = players.slice(2).flatMap((p) => p.arr).sort(byEntry);
        shown.forEach((p, idx) => {
          const types = mergeByType(p.arr);
          const displayed = types[0] ?? [];
          let folded = types.slice(1).flat().sort(byEntry);
          if (idx === shown.length - 1 && extra.length) folded = folded.concat(extra);
          if (displayed.length) plans.push({ displayed, folded });
        });
      }
      plans.forEach((pl, i) => {
        const off = plans.length > 1 ? (i - (plans.length - 1) / 2) * 68 : 0;
        if (pl.displayed.length === 1 && pl.folded.length === 0) {
          // 单支小队：按普通兵牌渲染（池键 u:<netId>，与其他未驻楼单位一致）
          const s = pl.displayed[0];
          badges.push({
            key: `u:${s.tr.netId}`,
            netIds: [s.tr.netId],
            name: s.name,
            playerName: s.playerName,
            color,
            unitId: s.tr.unitId,
            optionIds: s.tr.optionIds,
            status: s.tr.status,
            foot: s.def?.type === "Infantry",
            time: this.tMs,
            born: s.tr.spawnMs,
            deathMs: s.tr.deathMs,
            selected: s.tr.netId === this.selectedNetId || (this.mergedSel !== null && this.mergedSel.includes(s.tr.netId)),
            firing: s.firing,
            dim: s.dim,
            ghost: s.ghost,
            compact: s.compact,
            radarOn: s.radarOn,
            x: host.x + off,
            y: host.y,
            countText: s.alive != null ? String(s.alive) : undefined,
          });
          return;
        }
        badges.push(makeBadge(pl.displayed, pl.folded, color, host, off));
      });
    }
    this.labels.sync(badges, performance.now());

    // 活跃补给堆 HTML 徽标（显示实时剩余补给点）
    const visibleSup = new Set<number>();
    if (this.showSupplies) {
      for (const sp of this.frame.supplies) {
        const s = sp.supply;
        const supVis = this.enemySupplyVis(s.netId, s.team);
        if (supVis === "hide") continue;
        const p = this.view.project(s.x, s.y, 4);
        const on = p.visible && p.x > -40 && p.y > -40 && p.x < w + 40 && p.y < h + 40;
        if (!on) continue;
        visibleSup.add(s.netId);
        let el = this.supplyPool.get(s.netId);
        const pHex = this.colors.player(s.clientId, s.team);
        const pl = r.players.get(s.clientId);
        if (!el) {
          el = document.createElement("div");
          el.className = "rsup";
          el.style.setProperty("--c", pHex);
          el.innerHTML = `${SUPPLY_ICON_SVG}<span class="sv"></span>`;
          this.labelRoot.appendChild(el);
          this.supplyPool.set(s.netId, el);
        }
        const dimmed = this.filterPlayerId !== null && s.clientId !== this.filterPlayerId;
        el.style.display = "";
        el.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px)`;
        el.classList.toggle("dim", dimmed);
        el.classList.toggle("unspotted", supVis === "ghost");
        const txt = fmtPts(sp.points);
        const sv = el.querySelector(".sv");
        if (sv && sv.textContent !== txt) sv.textContent = txt;
        el.title = `补给点 · ${pl?.name ?? ""} · 剩余 ${Math.round(sp.points)} / ${Math.round(s.initialPoints)}`;
      }
    }
    for (const [nid, el] of this.supplyPool) {
      if (!visibleSup.has(nid)) el.style.display = "none";
    }
  }

  // ---------- 单位点选与视野检查 ----------

  selectUnit(netId: number | null) {
    if (this.selectedNetId !== netId || this.mergedSel !== null) this.followSelected = false;
    this.mergedSel = null;
    this.selectedNetId = netId;
    this.syncLifeBar();
    if (netId === null) {
      $("replayCard").hidden = true;
      this.overlay.clearSelection();
    } else {
      this.syncSelectionOverlay(false);
      this.renderUnitCard();
    }
    this.sync3D();
    this.placeLabels();
  }

  /** 选中合并 / 折叠兵牌（组内 netId 列表）：详情卡聚合显示 + 折叠选择页；代表单位取列表第一个（射程圈 / 视野跟随它） */
  selectMerged(ids: number[]) {
    if (!ids.length) return this.selectUnit(null);
    if (ids.length === 1) return this.selectUnit(ids[0]);
    const same = this.mergedSel !== null && this.mergedSel.length === ids.length && this.mergedSel.every((x, i) => x === ids[i]);
    if (same) return this.selectUnit(null);
    this.followSelected = false;
    this.mergedSel = ids.slice();
    this.selectedNetId = ids[0];
    this.syncLifeBar();
    this.syncSelectionOverlay(false);
    this.renderUnitCard();
    this.sync3D();
    this.placeLabels();
  }

  private resolveUnitEye(u: SampledUnit): {
    eye: number;
    inBuilding: boolean;
    bldNote: string;
    footprints?: readonly RubbleFootprint[];
  } {
    const hf = this.view.hf;
    const def = trackUnitDef(u.track);
    const base = def?.type === "Helicopter" ? 40 : Math.max(1.8, def?.h ?? 2);
    if (!hf) return { eye: base, inBuilding: false, bldNote: "" };
    const alt = Math.max(0, u.elev - hf.ground(u.x, u.y));
    if (def?.type === "Plane" || def?.type === "Helicopter") {
      return { eye: Math.max(base, alt), inBuilding: false, bldNote: `实时飞行高度 ${alt.toFixed(0)} m` };
    }
    if (u.inBuilding) {
      const b = this.scenery.garrisonAt(u.x, u.y);
      if (b) {
        const curEye = b.canEnterNow ? b.eye : Math.max(base, 1.6);
        const stateTag = b.destroyed ? "残骸驻守" : "驻守建筑";
        return {
          eye: curEye,
          inBuilding: true,
          bldNote: `${stateTag} · 眼高 ${curEye.toFixed(1)} m（楼高 ${(b.destroyed ? b.ruinH : b.intactH).toFixed(1)} m）`,
          footprints: b.footprints,
        };
      }
      return { eye: Math.max(base, alt), inBuilding: true, bldNote: `驻守建筑内` };
    }
    return { eye: base, inBuilding: false, bldNote: "" };
  }

  private syncSelectionOverlay(fast = false) {
    if (!this.replay || this.selectedNetId === null) return;
    const track = this.replay.unitByNetId.get(this.selectedNetId);
    const def = trackUnitDef(track);
    // 只有存活单位才显示射程圈 / 视野 / 选中环；阵亡（含残骸）后清掉，仅保留右侧详情卡
    const phase = track ? unitPhaseAt(track, this.tMs) : "absent";
    const sample = track && phase === "alive" ? sampleUnitAt(track, this.tMs) : null;
    if (!track || !def || phase !== "alive" || !sample || sample.inTransport || this.enemyVis(track.netId, track.team) === "hide") {
      this.overlay.clearSelection();
      return;
    }
    const su: SampledUnit = { track, ...sample, firing: false, phase: "alive" };
    const { eye, inBuilding, footprints } = this.resolveUnitEye(su);
    const pHex = this.colors.player(track.clientId, track.team);
    const ringList = this.radarWeaponRings(def, track);
    this.overlay.showReplayUnit(def, [sample.x, sample.y], eye, inBuilding, pHex, {
      ...this.inspectOpts,
      fast,
      ignoreFootprints: footprints,
      ringList,
    });
  }

  /**
   * 回放射程圈：
   * - 其余武器（非导弹、以及无雷达防空能力的单位）完全按原样画：对地圈 + 对空（低/高空取大）圈 + 视野圈（同 unitRings 规则）；
   * - 「带雷达的防空导弹」（单位有雷达能力 && 弹药 kind === "missile" && 有对空射程）不参与常规计算，单独处理：
   *   低空 / 高空各一个圈（圈标签第二行居中标注 低空 / 高空；两值相等时合并为一个圈标「低空」），
   *   雷达开启（0xd1 0x00 遥测为开）时按雷达能力倍率放大射程：低空 ×RadarLowAltWeaponRangeModifier、
   *   高空 ×RadarHighAltWeaponRangeModifier（近程 SHORAD = 1.25/1；远程重型 LongRange = 2/3），
   *   雷达开启期间只画放大后的圈，关闭后恢复原射程。
   */
  private radarWeaponRings(def: UnitDef, track: ReplayUnitTrack): Ring[] {
    const rings: Ring[] = [];
    if (def.vision[0] > 0) rings.push({ r: def.vision[0], kind: "vision", label: "视野" });
    const radarOn = radarOnAt(track, this.tMs) === true;
    let modLow = 0;
    let modHigh = 0;
    if (def.radarMod) { modLow = def.radarMod[0]; modHigh = def.radarMod[1]; }
    for (const mod of def.mods ?? []) {
      const optId = track.mods && track.mods[mod.id] !== undefined ? track.mods[mod.id] : mod.def;
      const opt = mod.opts.find((o) => o.id === optId) ?? mod.opts.find((o) => o.id === mod.def);
      if (opt?.radarMod) { modLow = opt.radarMod[0]; modHigh = opt.radarMod[1]; }
    }
    const hasRadar = modLow > 0 || modHigh > 0;
    const by = new Map<string, { r: number; names: string[]; kind: Ring["kind"]; alt?: string }>();
    const add = (r: number, kind: Ring["kind"], name: string, alt?: string) => {
      if (r <= 0) return;
      const key = `${kind}:${Math.round(r)}:${alt ?? ""}`;
      const e = by.get(key) ?? { r, names: [], kind, alt };
      if (!e.names.includes(name)) e.names.push(name);
      by.set(key, e);
    };
    for (const w of def.weapons) {
      const kind: Ring["kind"] = w.g && w.pen >= 200 ? "at" : "weapon";
      // 导弹与炮共用发射器名（如 2A46M-5-01），制导武器标弹药名更好认（与 unitRings 一致）
      const name = w.g && w.a ? w.a : w.n;
      const row = w.ammoId !== undefined ? ammoTable.get(w.ammoId) : undefined;
      const radarAA = hasRadar && row?.kind === "missile" && (w.r[1] > 0 || w.r[2] > 0);
      if (radarAA) {
        const low = radarOn ? w.r[1] * (modLow || 1) : w.r[1];
        const high = radarOn ? w.r[2] * (modHigh || 1) : w.r[2];
        if (low > 0 && high > 0 && Math.round(low) === Math.round(high)) add(low, "air", name, "低空");
        else {
          if (low > 0) add(low, "air", name, "低空");
          if (high > 0) add(high, "air", name, "高空");
        }
      } else {
        add(w.r[0], kind, name);
        add(Math.max(w.r[1], w.r[2]), "air", name);
      }
    }
    for (const e of by.values()) rings.push({ r: e.r, kind: e.kind, label: e.names.slice(0, 2).join(" / "), ...(e.alt ? { alt: e.alt } : {}) });
    return rings.sort((a, b) => a.r - b.r);
  }

  /** 播放/拖帧期间原地刷新右侧选中单位的观察高度与在场状态，不整卡重建 */
  private updateSelectedCardLive() {
    if (!this.replay || this.selectedNetId === null) return;
    this.updateCardAmmo();
    const box = document.getElementById("rcEyeBox");
    const sbox = document.getElementById("rcStatusBox");
    if (this.mergedSel && this.mergedSel.length > 1) {
      // 合并兵牌：刷新合计状态（血量合计 / 压制逐队 / 部件最严重），不整卡重建
      const tracks = this.mergedSel.map((id) => this.replay!.unitByNetId.get(id)).filter((x): x is ReplayUnitTrack => !!x);
      if (sbox) sbox.innerHTML = this.mergedStatusBoxHtml(tracks);
      if (box) {
        box.className = "uc-eye";
        box.innerHTML = `<span class="lbl-k">合并显示</span><b>${tracks.length} 支小队</b><span class="eye-note">名称处「折叠选择页」可选单支小队查看其状态与射程圈</span>`;
      }
      return;
    }
    if (!box) return;
    const track = this.replay.unitByNetId.get(this.selectedNetId);
    if (!track) return;
    if (sbox) sbox.innerHTML = this.statusBoxHtml(track);
    if (track.deathMs >= 0 && this.tMs >= track.deathMs) {
      const deathTxt = fmtTime(track.deathMs);
      if (unitPhaseAt(track, this.tMs) === "wreck") {
        box.className = "uc-eye";
        box.innerHTML = `<span class="lbl-k">当前状态</span><b>残骸</b><span class="eye-note">击毁于 ${deathTxt} · 点击「定位」跳到该单位出动时刻</span>`;
      } else {
        box.className = "uc-eye ruined";
        box.innerHTML = `<span class="lbl-k">当前状态</span><b>已阵亡</b><span class="eye-note">击毁于 ${deathTxt} · 点击「定位」跳到该单位出动时刻</span>`;
      }
      return;
    }
    const sample = sampleUnitAt(track, this.tMs);
    if (!sample) {
      box.className = "uc-eye ruined";
      box.innerHTML = `<span class="lbl-k">当前时刻不在场</span><span class="eye-note">点击「定位」跳到该单位出动时刻</span>`;
      return;
    }
    if (sample.inTransport) {
      box.className = "uc-eye";
      box.innerHTML = `<span class="lbl-k">当前状态</span><b>载具搭载中</b><span class="eye-note">下车后自动显示实时位置与视野</span>`;
      return;
    }
    const eyeInfo = this.resolveUnitEye({ track, ...sample, firing: false, phase: "alive" });
    box.className = "uc-eye";
    box.innerHTML = `<span class="lbl-k">当前观察</span><b>离地 ${eyeInfo.eye.toFixed(1)} m</b>${eyeInfo.bldNote ? `<span class="eye-note">${esc(eyeInfo.bldNote)}</span>` : ""}`;
  }

  /** 刷新详情卡里各武器后的剩余/上限（随播放/拖帧实时变化） */
  private updateCardAmmo() {
    const card = document.getElementById("replayCard");
    if (!card || !this.replay) return;
    for (const el of card.querySelectorAll<HTMLElement>(".wammo")) {
      const c = this.cardAmmo[Number(el.dataset.wi)];
      if (!c) { el.textContent = ""; continue; }
      if ("items" in c) {
        // 合并兵牌：各队同武器行的剩余 / 上限分别相加
        let left = 0;
        for (const it of c.items) left += it.pool ? ammoLeftAt(it.pool, this.tMs) : it.max;
        el.textContent = `${Math.min(left, c.max)}/${c.max}`;
      } else {
        const left = c.pool ? ammoLeftAt(c.pool, this.tMs) : c.max;
        el.textContent = `${Math.min(left, c.max)}/${c.max}`;
      }
    }
  }

  /**
   * 武器行 → 弹药读数（不再猜武器↔弹药池）：
   * - 满弹上限 = 单位库烘焙的 w.max（离线：步兵按班编成求和、载具按默认炮塔挂载 × Quantity），用观测池 max 取大兜底；
   * - 当前剩余 = 该单位 ammoId 相同的弹药池在 t 时刻最近一次 AmmoLeft（含导弹发射与补给插点）；没开过火 = 满弹；
   * - 查不到上限 → 不显示数字。
   */
  private resolveWeaponAmmo(track: ReplayUnitTrack, weapons: readonly { n: string; a?: string; ammoId?: number; max?: number }[]): ({ pool: AmmoPool | null; max: number } | null)[] {
    const r = this.replay;
    if (!r) return weapons.map(() => null);
    const mine = r.ammoPools.get(track.netId);
    // 按当前改装组合（track.mods）把各激活选项的弹药量按 ammoId 求和：挂架类选项（如 F/A-18 的 2x/4x 挂弹）
    // 同一弹药会由多个选项叠加（例如机身 2x AIM-120 + 外侧 4x AIM-120 = 6），合并行后的 w.max 只是单选项值。
    const conf = new Map<number, number>();
    const base = unitDef(track.unitId);
    const addRows = (rows: readonly { ammoId?: number; max?: number }[] | undefined) => {
      for (const row of rows ?? []) if (row.ammoId && row.max) conf.set(row.ammoId, (conf.get(row.ammoId) ?? 0) + row.max);
    };
    if (base) {
      const mods = base.mods ?? [];
      const pickOpt = (mod: (typeof mods)[number]) => {
        const optId = track.mods && track.mods[mod.id] !== undefined ? track.mods[mod.id] : mod.def;
        return mod.opts.find((o) => o.id === optId) ?? mod.opts.find((o) => o.id === mod.def);
      };
      const rep = mods.map(pickOpt).find((o) => o?.rep);
      if (rep) addRows(rep.w);
      else {
        let anyW = false;
        for (const mod of mods) {
          const o = pickOpt(mod);
          if (o?.w && o.w.length) { anyW = true; addRows(o.w); }
        }
        addRows(base.baseW);
        if (!anyW) addRows(base.weapons);
      }
    }
    return weapons.map((w) => {
      let pool: AmmoPool | null = null;
      if (w.ammoId && mine) pool = mine.get(w.ammoId) ?? null;
      if (!pool && !w.ammoId && mine) {
        const byName = [...mine.values()].filter((p) => p.name === (w.a ?? ""));
        if (byName.length === 1) pool = byName[0];
      }
      const max = Math.max(w.ammoId ? conf.get(w.ammoId) ?? 0 : 0, w.max ?? 0, pool?.max ?? 0);
      if (!max) return null;
      return { pool, max };
    });
  }

  /** 单位状态（移植自 BA-Briefing 兵牌）：血量 / 压制 / 部件等级 */
  private statusBoxHtml(track: ReplayUnitTrack): string {
    const def = trackUnitDef(track);
    if (!def) return "";
    // 阵亡后状态读数失效（BA-Briefing viewer.ts：readings 只在 t < death 有效）：
    // 血量/压制/部件不再显示最后一个样本，统一显示 —；状态显示「已阵亡」，残骸停留期间显示「残骸」。
    if (track.deathMs >= 0 && this.tMs >= track.deathMs) {
      const stateTxt = unitPhaseAt(track, this.tMs) === "wreck" ? "残骸" : "已阵亡";
      return `<div class="uc-stat"><span>状态</span><b>${stateTxt}</b></div>
      <div class="uc-stat"><span>血量</span><b>—</b></div>
      <div class="uc-stat"><span>压制</span><b>—</b></div>
      <div class="uc-stat"><span>部件</span><b>—</b></div>`;
    }
    const st = statusAt(track.status, def.type === "Infantry", this.tMs);
    const maxHp = st.maxHealth ?? (track.maxHp || undefined) ?? def.arm?.[0];
    const hpTxt =
      st.health != null
        ? `${Math.round(st.health * 10) / 10} / ${maxHp != null ? Math.round(maxHp * 10) / 10 : "—"}`
        : "—";
    const stressTxt =
      st.stressRatio != null
        ? `${st.stressLevel != null ? stressNames[st.stressLevel] : "—"} · ${Math.round(st.stressRatio * 100)}%`
        : st.stressImmune
          ? "镇定 · 免疫"
          : "—";
    const comp = st.components;
    let compTxt = "—";
    if (comp) {
      const bad = componentNames.map((n, i) => [n, comp[i + 1] ?? 0] as const).filter(([, lv]) => lv > 0);
      compTxt = bad.length ? bad.map(([n, lv]) => `${n}${damageNames[lv] ?? "受损"}`).join("、") : "全部正常";
    }
    const sample = sampleUnitAt(track, this.tMs);
    const stateTxt = sample ? (sample.inTransport ? "搭载中" : "在场") : this.tMs < track.spawnMs ? "未出动" : "已离场";
    // 状态栏追加：所在林/公路（按地图 landcover 分类实时查）+ 雷达开启（只写「开」；0xd1 0x00 观测到的开关）
    const stateParts = [stateTxt];
    if (sample && !sample.inTransport) {
      const cov = this.view.hf?.cover(sample.x, sample.y);
      if (cov === 2) stateParts.push("林地");
      else if (cov === 3) stateParts.push("公路");
      if (radarOnAt(track, this.tMs) === true) stateParts.push("雷达开启");
    }
    return `<div class="uc-stat"><span>状态</span><b>${stateParts.join("，")}</b></div>
      <div class="uc-stat"><span>血量</span><b>${hpTxt}</b></div>
      <div class="uc-stat"><span>压制</span><b>${stressTxt}</b></div>
      <div class="uc-stat"><span>部件</span><b>${esc(compTxt)}</b></div>`;
  }

  /** 合并兵牌详情卡：各队数值合计（血量 / 弹药），压制逐队列出；名称处折叠选择页可选单支小队（射程圈同步） */
  private renderMergedCard(card: HTMLElement) {
    if (!this.replay || !this.mergedSel) return;
    const tracks = this.mergedSel.map((id) => this.replay!.unitByNetId.get(id)).filter((x): x is ReplayUnitTrack => !!x);
    if (!tracks.length) { card.hidden = true; return; }
    const rep = tracks[0];
    const repDef = trackUnitDef(rep);
    if (!repDef) { card.hidden = true; return; }
    const pHex = this.colors.player(rep.clientId, rep.team);
    const teamTag = this.colors.name(rep.team);
    const colKey = this.colors.key(rep.team);
    const km = (v: number) => (v > 0 ? formatDist(v) : "—");
    const rows = this.mergedWeaponRows(tracks);
    this.cardAmmo = rows.map((x) => ({ max: x.max, items: x.items }));
    const weaponsHtml = rows.length
      ? `<table>${rows.map((w, i) => {
          const air = Math.max(w.r[1], w.r[2]);
          return `<tr><td>${esc(w.n)}<span class="wammo" data-wi="${i}"></span><br><span class="sub">${esc(w.a ?? "")}${w.g ? " · 制导" : ""}${w.at ? " · 攻顶" : ""}${w.pen ? ` · 穿深 ${w.pen}` : ""}</span></td>
            <td class="r">${w.r[0] ? `对地 ${km(w.r[0])}` : ""}${air ? `<br>对空 ${km(air)}` : ""}${w.min ? `<br>最小 ${km(w.min)}` : ""}</td></tr>`;
        }).join("")}</table>`
      : "";
    // 名称处的折叠选择页：全部（合并）+ 每支小队（名称 + id，id 用归属玩家配色标注）
    const picks = tracks.map((tr) => {
      const d = trackUnitDef(tr) ?? unitDef(tr.unitId);
      const p = this.replay!.players.get(tr.clientId);
      const c = this.colors.player(tr.clientId, tr.team);
      const alive = this.squadAlive(tr, this.tMs);
      return `<button type="button" class="uc-pick-item" data-pick="${tr.netId}"><i class="pdot" style="background:${c}"></i>${esc(d?.name ?? `#${tr.unitId}`)} <span class="uc-pid" style="color:${c}">#${tr.netId}</span>${alive != null ? `<span class="uc-pick-n">${alive} 人</span>` : ""}${p ? `<small>${esc(p.name)}</small>` : ""}</button>`;
    }).join("");
    const names = [...new Set(tracks.map((tr) => trackUnitDef(tr)?.name ?? `#${tr.unitId}`))];
    const summary = names.length === 1 ? `${names[0]} ×${tracks.length}` : `${names[0]} 等 ${tracks.length} 支`;
    const playersTxt = [...new Set(tracks.map((tr) => this.replay!.players.get(tr.clientId)?.name ?? "未知玩家"))].join(" / ");
    let aliveSum = 0;
    let aliveOk = true;
    let hpSum = 0;
    let hpMaxSum = 0;
    for (const tr of tracks) {
      const d = trackUnitDef(tr);
      const st = statusAt(tr.status, d?.type === "Infantry", this.tMs);
      if (d?.type === "Infantry" && st.health != null) aliveSum += Math.max(1, Math.ceil(st.health / 5));
      else aliveOk = false;
      if (st.health != null) hpSum += st.health;
      if (st.maxHealth != null) hpMaxSum += st.maxHealth;
    }
    const inBld = sampleUnitAt(rep, this.tMs)?.inBuilding;
    card.hidden = false;
    card.innerHTML = `<div class="uc-head">
        <span class="ms">${unitIcon(repDef, colKey, 28, pHex)}</span>
        <div class="uc-title">
          <details class="uc-group-pick">
            <summary><h3>${esc(summary)}</h3></summary>
            <div class="uc-pick-list">
              <button type="button" class="uc-pick-item on" data-pick="all">全部（合并 ${tracks.length} 支）</button>
              ${picks}
            </div>
          </details>
          <div class="sub"><i class="pdot" style="background:${pHex}"></i>${teamTag} · 合并兵牌 · ${esc(playersTxt)} · ${inBld ? "驻守建筑" : "在场"}</div>
          <div class="sub">${esc(NATION_ZH[repDef.nation] ?? "")} · ${esc(CAT_ZH[repDef.cat] ?? repDef.cat)} · 点上方名称展开折叠页选单支小队（射程圈同步）</div>
        </div>
        <button type="button" class="icon uc-close" data-act="close" aria-label="关闭">${UI_ICONS.close}</button>
      </div>
      <div class="uc-stats">
        <div class="uc-stat"><span>小队数</span><b>${tracks.length}</b><small>合并兵牌</small></div>
        <div class="uc-stat"><span>人数（合计）</span><b>${aliveOk ? aliveSum : "—"}</b><small>步兵存活人数（HP÷5）</small></div>
        <div class="uc-stat"><span>生命值（合计）</span><b>${hpMaxSum ? `${Math.round(hpSum * 10) / 10} / ${Math.round(hpMaxSum * 10) / 10}` : "—"}</b><small>各队血量相加</small></div>
      </div>
      <div class="uc-status" id="rcStatusBox">${this.mergedStatusBoxHtml(tracks)}</div>
      <div class="uc-eye" id="rcEyeBox"></div>
      ${weaponsHtml}
      <div class="opts">
        <label class="chk"><input type="checkbox" data-opt="rings" ${this.inspectOpts.rings ? "checked" : ""}/>射程圈</label>
        <label class="chk"><input type="checkbox" data-opt="viewshed" ${this.inspectOpts.viewshed ? "checked" : ""}/>真实视野（含烟幕）</label>
      </div>
      <div class="btns">
        <button type="button" data-act="focus">定位</button>
        <button type="button" data-act="follow" class="${this.followSelected ? "on" : ""}">${this.followSelected ? "跟随中" : "跟随视角"}</button>
        <button type="button" data-act="filter">${this.filterPlayerId === rep.clientId ? "全员" : "仅看此人"}</button>
      </div>`;
    this.updateSelectedCardLive();
    card.querySelector('[data-act="close"]')?.addEventListener("click", () => this.selectUnit(null));
    card.querySelectorAll<HTMLButtonElement>(".uc-pick-item").forEach((b) => {
      b.addEventListener("click", () => {
        const v = b.dataset.pick;
        if (!v || v === "all") {
          card.querySelectorAll(".uc-pick-item").forEach((x) => x.classList.toggle("on", x === b));
          return;
        }
        this.selectUnit(Number(v));
      });
    });
    card.querySelectorAll<HTMLInputElement>("input[data-opt]").forEach((el) => {
      el.addEventListener("change", () => {
        this.inspectOpts[el.dataset.opt as "rings" | "viewshed"] = el.checked;
        this.syncSelectionOverlay(false);
        this.renderUnitCard();
      });
    });
    card.querySelector('[data-act="focus"]')?.addEventListener("click", () => {
      const alive = unitPhaseAt(rep, this.tMs) === "alive";
      const s = (alive ? sampleUnitAt(rep, this.tMs) : null) ?? { x: rep.x[0], y: rep.y[0] };
      if (!alive) this.seek(rep.spawnMs + 500, true, false, true);
      this.flyToPoint(s.x, s.y, 1200);
    });
    card.querySelector('[data-act="follow"]')?.addEventListener("click", () => {
      this.host.onLocalCamera();
      this.followSelected = !this.followSelected;
      if (this.followSelected) {
        const s = unitPhaseAt(rep, this.tMs) === "alive" ? sampleUnitAt(rep, this.tMs) : null;
        if (!s) this.seek(rep.spawnMs + 500, true, false, true);
        else if (!s.inTransport) this.view.centerOn(s.x, s.y, 0.55);
      }
      const btn = card.querySelector<HTMLButtonElement>('[data-act="follow"]');
      if (btn) {
        btn.classList.toggle("on", this.followSelected);
        btn.textContent = this.followSelected ? "跟随中" : "跟随视角";
      }
    });
    card.querySelector('[data-act="filter"]')?.addEventListener("click", () => {
      this.filterPlayerId = this.filterPlayerId === rep.clientId ? null : rep.clientId;
      this.sync3D();
      this.placeLabels();
      this.renderUnitCard();
      this.renderDrawer();
    });
  }

  private renderUnitCard() {
    const card = $("replayCard");
    if (!this.replay || this.selectedNetId === null) {
      card.hidden = true;
      return;
    }
    if (this.mergedSel && this.mergedSel.length > 1) {
      this.renderMergedCard(card);
      return;
    }
    const track = this.replay.unitByNetId.get(this.selectedNetId);
    const baseDef = track && unitDef(track.unitId);
    const def = trackUnitDef(track);
    if (!track || !def || !baseDef) {
      card.hidden = true;
      return;
    }
    const pl = this.replay.players.get(track.clientId);
    const pHex = this.colors.player(track.clientId, track.team);
    const teamTag = this.colors.name(track.team);
    const colKey = this.colors.key(track.team);
    const km = (v: number) => (v > 0 ? formatDist(v) : "—");
    const presetOpts = VIEWSHED_PRESETS
      .map((p) => `<option value="${p.id}"${this.inspectOpts.preset === p.id ? " selected" : ""}>${esc(p.label)}</option>`)
      .join("");
    const lifeTxt = track.deathReason === 2
      ? `阵亡 @ ${fmtTime(track.deathMs >= 0 ? track.deathMs : track.despawnMs)}`
      : track.deathReason === 1
        ? `撤离/退还 @ ${fmtTime(track.despawnMs)}`
        : "存活至终局";
    const modSum = unitModSummary(baseDef, track.mods);
    const modsHtml = modSum.length
      ? `<div class="rc-mods"><div class="rc-mods-h">实际改装配置</div><div class="rc-mods-list">${modSum.map((x) => `<span class="rc-mod-chip"><small>${esc(x.slot)}</small>${esc(x.name)}</span>`).join("")}</div></div>`
      : "";
    const hpVal = track.maxHp ? Math.round(track.maxHp) : def.arm?.[0];
    const hasArmor = Boolean(def.arm && (def.arm[1] > 0 || def.arm[2] > 0));
    const armHtml = hasArmor || def.ab?.length
      ? `<div class="uc-armor">${hasArmor ? `<span class="arm-v">正面 动<b>${def.arm![1]}</b> / 破<b>${def.arm![2]}</b></span>` : ""}${def.ab?.length ? `<span class="uc-abs">${def.ab.map((t) => `<i class="uc-ab">${esc(t)}</i>`).join("")}</span>` : ""}</div>`
      : "";
    this.cardAmmo = this.resolveWeaponAmmo(track, def.weapons);
    const weaponsHtml = def.weapons.length
      ? `<table>${def.weapons.map((w, i) => {
          const air = Math.max(w.r[1], w.r[2]);
          return `<tr><td>${esc(w.n)}<span class="wammo" data-wi="${i}"></span><br><span class="sub">${esc(w.a ?? "")}${w.g ? " · 制导" : ""}${w.at ? " · 攻顶" : ""}${w.pen ? ` · 穿深 ${w.pen}` : ""}</span></td>
            <td class="r">${w.r[0] ? `对地 ${km(w.r[0])}` : ""}${air ? `<br>对空 ${km(air)}` : ""}${w.min ? `<br>最小 ${km(w.min)}` : ""}</td></tr>`;
        }).join("")}</table>`
      : "";

    card.hidden = false;
    card.innerHTML = `<div class="uc-head">
        <span class="ms">${unitIcon(def, colKey, 28, pHex)}</span>
        <div class="uc-title">
          <h3>${esc(def.name)}</h3>
          <div class="sub"><i class="pdot" style="background:${pHex}"></i>${teamTag} · <span style="color:color-mix(in srgb, ${pHex}, white 48%)">${esc(pl?.name ?? "未知玩家")}</span> · ${track.cost || def.cost} 点</div>
          <div class="sub">${NATION_ZH[def.nation] ?? ""} · ${CAT_ZH[def.cat] ?? def.cat} · 出动 ${fmtTime(track.spawnMs)} · ${lifeTxt}</div>
        </div>
        <button type="button" class="icon uc-close" data-act="close" aria-label="关闭">${UI_ICONS.close}</button>
      </div>
      <div class="uc-stats">
        <div class="uc-stat"><span>基础隐蔽</span><b>${def.stealth}</b><small>林/楼 ×2</small></div>
        <div class="uc-stat"><span>对地视野</span><b>${km(def.vision[0])}</b><small>低 ${km(def.vision[1])}</small></div>
        <div class="uc-stat"><span>生命值</span><b>${hpVal ?? "—"}</b><small>Net #${track.netId}</small></div>
      </div>
      ${armHtml}
      <div class="uc-status" id="rcStatusBox">${this.statusBoxHtml(track)}</div>
      <div class="uc-eye" id="rcEyeBox"></div>
      ${modsHtml}
      ${weaponsHtml}
      <div class="opts">
        <label class="chk"><input type="checkbox" data-opt="rings" ${this.inspectOpts.rings ? "checked" : ""}/>射程圈</label>
        <label class="chk"><input type="checkbox" data-opt="viewshed" ${this.inspectOpts.viewshed ? "checked" : ""}/>真实视野（含烟幕）</label>
      </div>
      ${this.inspectOpts.viewshed ? `<div class="vsrow"><span>视野目标</span><select data-opt="preset">${presetOpts}</select></div>` : ""}
      <div class="btns">
        <button type="button" data-act="focus">定位</button>
        <button type="button" data-act="follow" class="${this.followSelected ? "on" : ""}">${this.followSelected ? "跟随中" : "跟随视角"}</button>
        <button type="button" data-act="filter">${this.filterPlayerId === track.clientId ? "全员" : "仅看此人"}</button>
      </div>`;

    this.updateSelectedCardLive();

    card.querySelector('[data-act="close"]')?.addEventListener("click", () => this.selectUnit(null));
    card.querySelectorAll<HTMLInputElement>("input[data-opt]").forEach((el) => {
      el.addEventListener("change", () => {
        this.inspectOpts[el.dataset.opt as "rings" | "viewshed"] = el.checked;
        this.syncSelectionOverlay(false);
        this.renderUnitCard();
      });
    });
    card.querySelector<HTMLSelectElement>('select[data-opt="preset"]')?.addEventListener("change", (e) => {
      this.inspectOpts.preset = (e.target as HTMLSelectElement).value as ViewshedPreset;
      this.syncSelectionOverlay(false);
    });
    card.querySelector('[data-act="focus"]')?.addEventListener("click", () => {
      const alive = unitPhaseAt(track, this.tMs) === "alive";
      const s = (alive ? sampleUnitAt(track, this.tMs) : null) ?? { x: track.x[0], y: track.y[0] };
      if (!alive) this.seek(track.spawnMs + 500, true, false, true);
      this.flyToPoint(s.x, s.y, 1200);
    });
    card.querySelector('[data-act="follow"]')?.addEventListener("click", () => {
      this.host.onLocalCamera();
      this.followSelected = !this.followSelected;
      if (this.followSelected) {
        const s = unitPhaseAt(track, this.tMs) === "alive" ? sampleUnitAt(track, this.tMs) : null;
        if (!s) this.seek(track.spawnMs + 500, true, false, true);
        else if (!s.inTransport) this.view.centerOn(s.x, s.y, 0.55);
      }
      const btn = card.querySelector<HTMLButtonElement>('[data-act="follow"]');
      if (btn) {
        btn.classList.toggle("on", this.followSelected);
        btn.textContent = this.followSelected ? "跟随中" : "跟随视角";
      }
    });
    card.querySelector('[data-act="filter"]')?.addEventListener("click", () => {
      this.filterPlayerId = this.filterPlayerId === track.clientId ? null : track.clientId;
      this.sync3D();
      this.placeLabels();
      this.renderUnitCard();
      this.renderDrawer();
    });
  }

  private flyToPoint(x: number, y: number, h2d = 1400) {
    this.host.onLocalCamera();
    this.view.flyTo({ mode: this.view.mode, t: [x, y], h: h2d, o: [0, 750, 750] });
  }

  // ---------- 底部时间轴 & 左侧战报/击杀/出勤抽屉 ----------

  private syncPlayBtn() {
    const b = $("rpPlay");
    b.innerHTML = this.playing
      ? `<svg class="ico" width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`
      : `<svg class="ico" width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
    b.title = this.store.watchingLecture ? "播放和暂停由讲解师控制" : this.playing ? "暂停（Space，房间内全员同步）" : "播放（Space，房间内全员同步）";
  }

  private syncSpeedBtns() {
    for (const b of $("rpSpeed").querySelectorAll<HTMLButtonElement>("button")) {
      b.classList.toggle("on", Number(b.dataset.s) === this.speed);
    }
  }

  private syncTimelineUI(full: boolean, forceKd = false, skipScrubInput = false) {
    if (!full || !this.frame) return;
    $("rpTime").textContent = fmtTime(this.tMs);
    this.syncKillFeed();
    if (!skipScrubInput && !this.scrubbing) {
      $<HTMLInputElement>("rpScrub").value = String(Math.round(this.tMs));
    }
    const vp = this.frame.vp;
    const pt = this.frame.phaseTick;
    const diff = pt.alpha - pt.bravo;
    const ptHtml = diff > 0
      ? `<small class="pt t0" title="当前阶段 Alpha 占点领先值">+${diff}</small>`
      : diff < 0
        ? `<small class="pt t1" title="当前阶段 Bravo 占点领先值">+${-diff}</small>`
        : "";
    $("rpScore").innerHTML = `<span class="vp-k">VP</span><span class="t0">${vp.alpha}</span><em>:</em><span class="t1">${vp.bravo}</span>${ptHtml}`;
    if (this.activeTab === "overview") this.updateLiveStatsUI(forceKd);
    else if (this.activeTab === "sorties" && this.kdScope === "live" && (forceKd || performance.now() - this.lastKdSync > 700)) {
      this.lastKdSync = performance.now();
      this.renderDrawer();
    }
  }

  /** 图层菜单里的「击毁报幕」开关变化时立即刷新一次（暂停时也能切） */
  refreshKillFeed() {
    this.syncKillFeed();
  }

  /** 回放击毁报幕：最近 6 秒的击毁，最多 6 行（移植自 BA-Briefing 的 kill-feed） */
  private syncKillFeed() {
    const el = document.getElementById("rpKillFeed");
    if (!el) return;
    const cb = document.getElementById("lyKillFeed") as HTMLInputElement | null;
    if (!(cb?.checked ?? true) || !this.replay || !this.frame || !this.active) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const html = renderKillFeedHtml(this.replay, this.tMs, this.colors);
    if (html === this.lastKillFeedHtml) return;
    this.lastKillFeedHtml = html;
    el.innerHTML = html;
  }

  private updateLiveStatsUI(force = false) {
    if (!this.replay || this.activeTab !== "overview") return;
    const now = performance.now();
    if (!force && now - this.lastKdSync < 240) return;
    this.lastKdSync = now;
    const r = this.replay;
    const isLive = this.kdScope === "live";
    const queryT = isLive ? this.tMs : r.header.durationMs + 1000;
    const kd = computeLiveKD(r, queryT);
    const tot = kd.alphaKillPts + kd.bravoKillPts;
    const aPct = tot > 0 ? Math.round((kd.alphaKillPts / tot) * 100) : 50;
    const bPct = 100 - aPct;
    const aKd = fmtKdRatio(kd.alphaKillPts, kd.bravoKillPts);
    const bKd = fmtKdRatio(kd.bravoKillPts, kd.alphaKillPts);

    const metaEl = document.getElementById("rpKdMeta");
    if (metaEl) metaEl.textContent = isLive ? `${phaseLabel(this.tMs)} · 截至 ${fmtTime(this.tMs)}` : `全场总计 · ${fmtTime(r.header.durationMs)}`;
    const aPctEl = document.getElementById("rpKdAPct");
    const bPctEl = document.getElementById("rpKdBPct");
    if (aPctEl) aPctEl.textContent = tot > 0 ? `${aPct}%` : "50%";
    if (bPctEl) bPctEl.textContent = tot > 0 ? `${bPct}%` : "50%";
    const trackEl = document.getElementById("rpKdTrack");
    if (trackEl) trackEl.classList.toggle("empty", tot === 0);
    const barA = document.getElementById("rpKdBarA");
    if (barA) barA.style.width = `${aPct}%`;
    const aRatEl = document.getElementById("rpKdARat");
    const bRatEl = document.getElementById("rpKdBRat");
    if (aRatEl) aRatEl.textContent = aKd.short;
    if (bRatEl) bRatEl.textContent = bKd.short;
    const aPtsEl = document.getElementById("rpKdAPts");
    const bPtsEl = document.getElementById("rpKdBPts");
    if (aPtsEl) aPtsEl.textContent = `${fmtPts(kd.alphaKillPts)}点 · ${kd.alphaKills}杀`;
    if (bPtsEl) bPtsEl.textContent = `${fmtPts(kd.bravoKillPts)}点 · ${kd.bravoKills}杀`;

    const capEl = document.getElementById("rpCapStrip");
    if (capEl && r.capCount > 0) {
      let owners: (-1 | 0 | 1)[];
      if (isLive && this.frame) {
        owners = this.frame.capOwners;
      } else {
        owners = new Array(r.capCount).fill(-1);
        for (const ce of r.capEvents) owners[ce.capIdx] = ce.owner;
      }
      let c0 = 0, c1 = 0, cn = 0;
      for (const o of owners) {
        if (o === 0) c0++;
        else if (o === 1) c1++;
        else cn++;
      }
      capEl.innerHTML = `<span class="ck">占点控制</span><span class="cv"><i class="cd c0"></i>${this.colors.own === 0 ? "我方" : "敌方"} <b>${c0}</b><i class="cd cn"></i>中立 <b>${cn}</b><i class="cd c1"></i>${this.colors.own === 1 ? "我方" : "敌方"} <b>${c1}</b></span>`;
    }

    const body = $("rpBody");
    for (const [pid, st] of kd.byPlayer) {
      const pKd = fmtKdRatio(st.killPts, st.lossPts);
      const pill = body.querySelector<HTMLElement>(`[data-kd-pill="${pid}"]`);
      if (pill) {
        pill.textContent = pKd.text;
        pill.className = `kd-pill ${pKd.cls}`;
      }
      const cnt = body.querySelector<HTMLElement>(`[data-kd-cnt="${pid}"]`);
      if (cnt) cnt.textContent = `出 ${st.spawned} · 杀 ${st.kills} / 损 ${st.losses}`;
      const pts = body.querySelector<HTMLElement>(`[data-kd-pts="${pid}"]`);
      if (pts) pts.textContent = `+${fmtPts(st.killPts)} / -${fmtPts(st.lossPts)}`;
      const ec = samplePlayerEcon(r, pid, this.tMs);
      if (ec) {
        const ep = body.querySelector<HTMLElement>(`[data-econ-pts="${pid}"]`);
        const ei = body.querySelector<HTMLElement>(`[data-econ-inc="${pid}"]`);
        if (ep) ep.textContent = `点数 ${Math.round(ec.pts)}`;
        if (ei) ei.textContent = `收入 +${ec.inc.toFixed(1)}/s`;
      }
    }
  }

  private renderDrawer() {
    const body = $("rpBody");
    if (!this.replay) return;
    for (const b of $("rpTabs").querySelectorAll<HTMLButtonElement>("button")) {
      b.classList.toggle("on", b.dataset.tab === this.activeTab);
    }
    const r = this.replay;

    if (this.activeTab === "overview") {
      const alphas = [...r.players.values()].filter((p) => p.team === 0).sort((a, b) => a.slotIdx - b.slotIdx);
      const bravos = [...r.players.values()].filter((p) => p.team === 1).sort((a, b) => a.slotIdx - b.slotIdx);
      const scopeHint = this.kdScope === "live" ? "实时点数 K/D" : "全场点数 K/D";
      const renderTeam = (title: string, cls: string, list: typeof alphas) => `
        <div class="rp-sec-h ${cls}"><b>${title}</b><span>${scopeHint}</span></div>
        <div class="rp-plist">${list.map((p) => {
          const specTxt = p.specs.length ? p.specs.join("·") : p.country;
          const hasEcon = r.econ.has(p.id);
          return `
          <button type="button" class="rp-prow${this.filterPlayerId === p.id ? " on" : ""}" data-pid="${p.id}">
            <div class="rp-ptop">
              <span class="pn"><i class="pdot" style="background:${this.colors.player(p.id, p.team)}"></i><span class="pname">${esc(p.name)}</span>${p.id === this.colors.self ? '<small class="rp-me">我</small>' : ""}</span>
              ${p.elo ? `<span class="pelo" title="对局初始 Elo">${p.elo}</span>` : ""}
              <span class="kd-pill zero" data-kd-pill="${p.id}">KD —</span>
            </div>
            <div class="rp-pbot">
              <span class="pnat">${esc(specTxt)}</span>
              <span class="pcnt" data-kd-cnt="${p.id}">杀 0 / 损 0</span>
              <span class="ppts" data-kd-pts="${p.id}">+0 / -0</span>
            </div>
            ${hasEcon ? `<div class="rp-pecon"><span data-econ-pts="${p.id}">点数 —</span><span data-econ-inc="${p.id}">收入 —</span></div>` : ""}
          </button>`;
        }).join("")}
        </div>`;
      const smTip = r.stats.artySmokes > 0 ? `含炮击烟幕弹 ${r.stats.artySmokes} 发 + 载具/步兵自烟 ${r.smokes.length - r.stats.artySmokes} 次` : "";
      body.innerHTML = `
        <div class="rp-meta">
          <div><b>#${r.header.fightId}</b> · ${esc(r.header.lobbyType || "对局")}${r.header.eloLow ? ` · Elo ${r.header.eloLow}–${r.header.eloHigh}` : ""}</div>
          <div class="sub" title="${esc(smTip)}">单位${r.units.length} · 击杀${r.kills.length} · 补给${r.supplies.length} · 烟幕${r.smokes.length} · 拆楼${r.stats.buildingDestroys}</div>
        </div>
        <div class="rp-kd-card">
          <div class="rp-kd-head">
            <div class="rp-kd-title">
              <b>战损 K/D 占比</b>
              <span id="rpKdMeta">—</span>
            </div>
            <div class="rp-kd-seg" role="group" aria-label="统计区间">
              <button type="button" class="${this.kdScope === "live" ? "on" : ""}" data-scope="live">实时</button>
              <button type="button" class="${this.kdScope === "full" ? "on" : ""}" data-scope="full">全场</button>
            </div>
          </div>
          <div class="rp-kd-cols">
            <div class="rp-kd-side a">
              <div class="ks-top"><span class="t0">${this.colors.name(0)}</span><b class="rp-pct t0" id="rpKdAPct">50%</b></div>
              <div class="ks-mid">KD <strong id="rpKdARat">—</strong></div>
              <div class="ks-sub" id="rpKdAPts">0点 · 0杀</div>
            </div>
            <div class="rp-kd-side b">
              <div class="ks-top"><b class="rp-pct t1" id="rpKdBPct">50%</b><span class="t1">${this.colors.name(1)}</span></div>
              <div class="ks-mid">KD <strong id="rpKdBRat">—</strong></div>
              <div class="ks-sub" id="rpKdBPts">0点 · 0杀</div>
            </div>
          </div>
          <div class="rp-kd-track empty" id="rpKdTrack">
            <div class="rp-kd-a" id="rpKdBarA" style="width:50%"></div>
            <div class="rp-kd-b"></div>
            <i class="rp-kd-mid" aria-hidden="true"></i>
          </div>
          ${r.capCount > 0 ? `<div class="rp-cap-strip" id="rpCapStrip"></div>` : ""}
        </div>
        ${this.filterPlayerId !== null ? `<button type="button" class="rp-clear-filter" id="rpClearFilter">已筛选单人视角 · 点击恢复全员</button>` : ""}
        ${(this.teamView === "all" ? this.colors.own : this.teamView) === 1
          ? `${renderTeam(this.colors.name(1), "t1", bravos)}${renderTeam(this.colors.name(0), "t0", alphas)}`
          : `${renderTeam(this.colors.name(0), "t0", alphas)}${renderTeam(this.colors.name(1), "t1", bravos)}`}
        <div class="rp-tip">已排除返航退场（RTB），并同步还原单位武器改型、炮击烟幕与实时拆楼。快捷键：Space 播/停 · ←/→ 跳 10s · [/] 变速。</div>`;

      this.updateLiveStatsUI(true);

      body.querySelectorAll<HTMLButtonElement>(".rp-kd-seg button").forEach((b) => {
        b.onclick = () => {
          const sc = b.dataset.scope as "live" | "full";
          if (sc === this.kdScope) return;
          this.kdScope = sc;
          this.renderDrawer();
        };
      });
      body.querySelectorAll<HTMLButtonElement>(".rp-prow").forEach((b) => {
        b.onclick = () => {
          const pid = Number(b.dataset.pid);
          this.filterPlayerId = this.filterPlayerId === pid ? null : pid;
          this.sync3D();
          this.placeLabels();
          this.renderDrawer();
        };
      });
      body.querySelector("#rpClearFilter")?.addEventListener("click", () => {
        this.filterPlayerId = null;
        this.sync3D();
        this.placeLabels();
        this.renderDrawer();
      });
      return;
    }

    if (this.activeTab === "kills") {
      const fPl = this.filterPlayerId !== null ? r.players.get(this.filterPlayerId) : null;
      const filtered: { k: ParsedReplay["kills"][number]; idx: number }[] = [];
      r.kills.forEach((k, idx) => {
        if (this.killHighOnly && k.victimCost < 200) return;
        if (this.filterPlayerId !== null && this.killFollowPlayer && k.killerClientId !== this.filterPlayerId && k.victimClientId !== this.filterPlayerId) return;
        if (this.catFilter !== "all") {
          const ku = r.unitByNetId.get(k.killerNetId);
          const vu = r.unitByNetId.get(k.victimNetId);
          const kMatch = trackUnitDef(ku)?.cat === this.catFilter;
          const vMatch = trackUnitDef(vu)?.cat === this.catFilter;
          if (this.killCatRole === "killer" && !kMatch) return;
          if (this.killCatRole === "victim" && !vMatch) return;
          if (this.killCatRole === "any" && !kMatch && !vMatch) return;
        }
        filtered.push({ k, idx });
      });
      const roleTxt = this.killCatRole === "any" ? "全部相关" : this.killCatRole === "killer" ? "作为击杀方" : "作为阵亡方";
      const rows = filtered.map(({ k, idx }) => {
        const ku = r.unitByNetId.get(k.killerNetId);
        const vu = r.unitByNetId.get(k.victimNetId);
        const kd = trackUnitDef(ku);
        const vd = trackUnitDef(vu);
        const kp = ku && r.players.get(ku.clientId);
        const vp = vu && r.players.get(vu.clientId);
        const kc = ku ? this.colors.player(ku.clientId, ku.team) : "#a3a198";
        const vc = vu ? this.colors.player(vu.clientId, vu.team) : "#a3a198";
        const highCls = k.victimCost >= 200 ? " hi" : "";
        return `<button type="button" class="rp-krow${highCls}" data-kidx="${idx}">
          <span class="kt">${fmtTime(k.t)}</span>
          <span class="km">
            <span class="kline"><b style="color:color-mix(in srgb, ${kc}, white 48%)">${esc(kd?.name ?? (k.killerNetId ? `#${k.killerNetId}` : "未知"))}</b><em>→</em><b style="color:color-mix(in srgb, ${vc}, white 48%)">${esc(vd?.name ?? `#${k.victimNetId}`)}</b></span>
            <span class="ksub"><small>${esc(kp?.name ?? "")}${kp && vp ? " → " : ""}${esc(vp?.name ?? "")}</small>${k.victimCost ? `<span class="kcost${highCls}">${k.victimCost}点</span>` : ""}</span>
          </span>
        </button>`;
      }).join("");
      body.innerHTML = `
        <div class="rp-kbar">
          <button type="button" class="rp-chip${this.killHighOnly ? " on" : ""}" id="rpKillHigh">高价值 ≥200点</button>
          ${this.catFilter !== "all" ? `<button type="button" class="rp-chip on" id="rpKillCatRole" title="点击切换：全部相关 → 作为击杀方 → 作为阵亡方">${CAT_ZH[this.catFilter]}·${roleTxt}</button>` : ""}
          ${fPl ? `<button type="button" class="rp-chip${this.killFollowPlayer ? " on" : ""}" id="rpKillPl"><i class="pdot" style="background:${this.colors.player(fPl.id, fPl.team)}"></i>${esc(fPl.name)}</button>` : ""}
          <span class="rp-kcnt">${filtered.length}/${r.kills.length}</span>
        </div>
        <div class="rp-klist">${rows || `<div class="rp-empty">当前筛选条件下无击杀记录</div>`}</div>`;
      body.querySelector("#rpKillHigh")?.addEventListener("click", () => {
        this.killHighOnly = !this.killHighOnly;
        this.renderDrawer();
      });
      body.querySelector("#rpKillCatRole")?.addEventListener("click", () => {
        this.killCatRole = this.killCatRole === "any" ? "killer" : this.killCatRole === "killer" ? "victim" : "any";
        this.renderDrawer();
      });
      body.querySelector("#rpKillPl")?.addEventListener("click", () => {
        this.killFollowPlayer = !this.killFollowPlayer;
        this.renderDrawer();
      });
      body.querySelectorAll<HTMLButtonElement>(".rp-krow").forEach((b) => {
        b.onclick = () => {
          const k = r.kills[Number(b.dataset.kidx)];
          if (!k || this.store.watchingLecture) return;
          this.playing = false;
          this.syncPlayBtn();
          this.seek(Math.max(0, k.t - 1200), true, false, true);
          this.flyToPoint(k.x, k.y, 1100);
          if (k.killerNetId) this.selectUnit(k.killerNetId);
        };
      });
      return;
    }

    if (this.activeTab === "sorties") {
      const isLive = this.kdScope === "live";
      const scopeMs = isLive ? this.tMs : r.header.durationMs + 1000;
      const sum = computeSorties(r, scopeMs, this.tMs, {
        cat: this.catFilter,
        playerId: this.filterPlayerId,
        team: this.teamView,
      });
      const fPl = this.filterPlayerId !== null ? r.players.get(this.filterPlayerId) : null;
      const totHtml = this.teamView === 0
        ? `${this.colors.name(0)}出勤 <b class="t0">${sum.totalAlpha}</b>`
        : this.teamView === 1
          ? `${this.colors.name(1)}出勤 <b class="t1">${sum.totalBravo}</b>`
          : `${this.colors.name(0)} <b class="t0">${sum.totalAlpha}</b> / ${this.colors.name(1)} <b class="t1">${sum.totalBravo}</b>`;
      const catCells = CAT_ORDER.map((c) => {
        const st = sum.byCat[c];
        const val = this.teamView === 0
          ? `<span class="t0">${st.alpha}</span>`
          : this.teamView === 1
            ? `<span class="t1">${st.bravo}</span>`
            : `<span class="t0">${st.alpha}</span><em>/</em><span class="t1">${st.bravo}</span>`;
        return `<button type="button" class="rp-catcell${this.catFilter === c ? " on" : ""}" data-sc="${c}">
          <span>${CAT_ZH[c]}</span><b>${val}</b>
        </button>`;
      }).join("");
      const rowsHtml = sum.rows.map((row, idx) => {
        const base = unitDef(row.unitId);
        const def = base ? trackUnitDef(r.unitByNetId.get(row.netIds[0])) ?? base : undefined;
        const colKey = this.colors.key(row.team);
        const hex = fPl ? this.colors.player(fPl.id, fPl.team) : teamColor(row.team, this.colors.own);
        const kd = fmtKdRatio(row.killPts, row.lossPts);
        return `<button type="button" class="rp-srow" data-sidx="${idx}">
          <span class="ms">${def ? unitIcon(def, colKey, 16, hex) : "?"}</span>
          <span class="sm">
            <span class="stop">
              <span class="snm" title="${esc(row.name)}">${esc(row.name)}</span>
              <span class="scnt">×${row.count}</span>
            </span>
            <span class="sbot">
              <span>${row.cost}点</span>
              ${row.alive > 0 ? `<span class="salive">在场${row.alive}</span>` : ""}
              <span>杀${row.kills}/损${row.losses}</span>
              <span class="skd ${kd.cls}">${kd.text}</span>
            </span>
          </span>
        </button>`;
      }).join("");
      body.innerHTML = `
        <div class="rp-sbar">
          <span class="rp-stot">${totHtml}${fPl ? ` · ${esc(fPl.name)}` : ""}</span>
          <div class="rp-kd-seg" role="group" aria-label="统计区间">
            <button type="button" class="${isLive ? "on" : ""}" data-scope="live">实时</button>
            <button type="button" class="${!isLive ? "on" : ""}" data-scope="full">全场</button>
          </div>
        </div>
        <div class="rp-catgrid">${catCells}</div>
        <div class="rp-slist">${rowsHtml || `<div class="rp-empty">当前筛选条件下暂无出勤记录</div>`}</div>`;
      body.querySelectorAll<HTMLButtonElement>(".rp-kd-seg button").forEach((b) => {
        b.onclick = () => {
          const sc = b.dataset.scope as "live" | "full";
          if (sc === this.kdScope) return;
          this.kdScope = sc;
          this.renderDrawer();
        };
      });
      body.querySelectorAll<HTMLButtonElement>(".rp-catcell").forEach((b) => {
        b.onclick = () => {
          const c = b.dataset.sc as UnitDef["cat"];
          this.catFilter = this.catFilter === c ? "all" : c;
          this.syncCatBtns();
          this.sync3D();
          this.placeLabels();
          this.renderDrawer();
          this.view.requestRender();
        };
      });
      body.querySelectorAll<HTMLButtonElement>(".rp-srow").forEach((b) => {
        b.onclick = () => {
          const row = sum.rows[Number(b.dataset.sidx)];
          if (!row || !row.netIds.length) return;
          // 优先定位当前仍在场的实例，否则定位最近出动的实例
          let pick = row.netIds[row.netIds.length - 1];
          for (const nid of row.netIds) {
            const tr = r.unitByNetId.get(nid);
            if (tr && unitPhaseAt(tr, this.tMs) !== "absent") { pick = nid; break; }
          }
          const tr = r.unitByNetId.get(pick);
          if (!tr) return;
          const phase = unitPhaseAt(tr, this.tMs);
          const s = phase === "alive" ? sampleUnitAt(tr, this.tMs) : phase === "wreck" ? sampleUnitAt(tr, tr.deathMs) : null;
          if (!s) {
            if (this.store.watchingLecture) return;
            this.playing = false;
            this.syncPlayBtn();
            this.seek(tr.spawnMs + 500, true, false, true);
          }
          const pos = s ?? { x: tr.x[0], y: tr.y[0] };
          this.selectUnit(pick);
          this.flyToPoint(pos.x, pos.y, 1200);
        };
      });
    }
  }

  // ---------- 回放战斗音效（移植自 BA-Briefing 的 ReplayAudio） ----------

  /** 图层面板里的回放音量滑块：本地保存音量，用户手势里顺带解锁 AudioContext */
  private bindAudio() {
    const slider = $<HTMLInputElement>("audioVol");
    if (!slider) return;
    const label = document.getElementById("audioVolVal");
    try {
      const saved = localStorage.getItem("ba:replayVolume");
      if (saved !== null && /^\d{1,3}$/.test(saved) && Number(saved) <= 100) slider.value = saved;
    } catch { /* 存储不可用时仍可在本次回放中调整音量 */ }
    const apply = () => {
      const pct = Number(slider.value) || 0;
      this.audio.setVolume(pct / 100);
      if (label) label.textContent = `${pct}%`;
      slider.setAttribute("aria-valuetext", `${pct}%`);
    };
    apply();
    slider.addEventListener("input", () => {
      apply();
      if (this.playing && Number(slider.value) > 0) {
        void this.audio.unlock().catch(() => { /* 下次播放可重新载入音效 */ });
      }
    });
    slider.addEventListener("change", () => {
      try {
        localStorage.setItem("ba:replayVolume", slider.value);
      } catch { /* 仅在本次生效 */ }
    });
  }

  /** 扬声器位置：3D 用真实相机；2D 俯视相机在 5 万米高空，改取视点中心，否则全部声源会被衰减成静音 */
  private audioListener(): AudioListener {
    const cam = this.view.camera;
    const target = this.view.controls.target;
    const p = this.view.mode === "2d" ? target : cam.position;
    const right = this.audioRight.set(1, 0, 0).applyQuaternion(cam.quaternion);
    return { x: p.x, y: p.y, z: p.z, rightX: right.x, rightZ: right.z };
  }

  /** 声源的世界高度：地形高度（含垂直夸张） */
  private soundGround(x: number, y: number): number {
    const hf = this.view.hf;
    return (hf ? hf.ground(x, y) : 0) * this.view.exag;
  }

  private bindUI() {
    this.bindAudio();
    $("rpPlay").onclick = () => this.togglePlay();
    $("rpSpeed").addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-s]");
      if (b) this.setSpeed(Number(b.dataset.s));
    });
    const scrub = $<HTMLInputElement>("rpScrub");
    const beginScrub = () => {
      if (this.store.watchingLecture) return;
      this.scrubbing = true;
    };
    const endScrubPointer = () => {
      if (!this.scrubbing) return;
      const pending = this.pendingScrubMs;
      this.scrubbing = false;
      this.lastPerf = performance.now();
      if (pending !== null) this.commitScrub(pending);
    };
    scrub.addEventListener("pointerdown", beginScrub);
    scrub.addEventListener("mousedown", beginScrub);
    addEventListener("pointerup", endScrubPointer);
    addEventListener("mouseup", endScrubPointer);
    addEventListener("pointercancel", endScrubPointer);
    addEventListener("blur", endScrubPointer);
    scrub.addEventListener("input", () => {
      this.scheduleScrub(Number(scrub.value));
    });
    scrub.addEventListener("change", () => {
      this.commitScrub(Number(scrub.value));
    });
    $("rpTracersBtn").onclick = () => {
      this.showTracers = !this.showTracers;
      $("rpTracersBtn").classList.toggle("on", this.showTracers);
      this.sync3D();
      this.view.requestRender();
    };
    $("rpSmokesBtn").onclick = () => {
      this.showSmokes = !this.showSmokes;
      $("rpSmokesBtn").classList.toggle("on", this.showSmokes);
      this.lastSmokeSig = "";
      this.sync3D(true);
      this.placeLabels();
      this.syncSelectionOverlay();
      this.view.requestRender();
    };
    $("rpSupplyBtn").onclick = () => {
      this.showSupplies = !this.showSupplies;
      $("rpSupplyBtn").classList.toggle("on", this.showSupplies);
      this.sync3D();
      this.placeLabels();
      this.view.requestRender();
    };
    $("rpLabelsBtn").onclick = () => {
      this.showUnitNames = !this.showUnitNames;
      $("rpLabelsBtn").classList.toggle("on", this.showUnitNames);
      this.placeLabels();
    };
    $("rpDrawerBtn").onclick = () => {
      this.setDrawerOpen(!this.drawerOpen);
    };
    $("rpRetry").onclick = () => {
      if (!this.store.provider?.synced) {
        $("rpSyncError").querySelector("span")!.textContent = "正在重连房间，连接恢复后会自动重试";
        return;
      }
      void this.applyRoomState(true);
    };
    $("rpDismiss").onclick = () => { $("rpSyncError").hidden = true; };
    $("rpExitBtn").onclick = () => this.exit();
    $("rpColors").addEventListener("click", e => {
      if (this.store.watchingLecture) return;
      const side = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-own]")?.dataset.own;
      if (side && side !== String(this.colors.own)) this.applyColors(side === "1" ? 1 : 0);
    });
    $("rpColorEdit").onclick = () => this.openColorEditor();
    $<HTMLSelectElement>("rpSelf").onchange = e => {
      if (this.store.watchingLecture) return;
      const own = this.colors.own;
      this.selfByTeam[own] = Number((e.target as HTMLSelectElement).value);
      this.applyColors(own);
    };
    $("rpPovBar").addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-pov]");
      if (!b) return;
      const v = b.dataset.pov === "0" ? 0 : b.dataset.pov === "1" ? 1 : "all";
      if (v === this.teamView) return;
      this.teamView = v;
      // 切到固定阵营视角时，若此前单人筛选属于另一阵营则自动解除，以免挡住本方视角
      if (this.teamView !== "all" && this.filterPlayerId !== null && this.replay) {
        const pl = this.replay.players.get(this.filterPlayerId);
        if (pl && pl.team !== this.teamView) this.filterPlayerId = null;
      }
      this.syncPovBtns();
      this.sync3D(true);
      this.placeLabels();
      this.renderDrawer();
      this.view.requestRender();
    });
    $<HTMLInputElement>("rpFowMesh").addEventListener("change", (e) => {
      this.showTeamFog = (e.target as HTMLInputElement).checked;
      this.sync3D(true);
      this.view.requestRender();
    });
    $<HTMLInputElement>("rpFowHide").addEventListener("change", (e) => {
      this.hideUnspotted = (e.target as HTMLInputElement).checked;
      this.sync3D(true);
      this.placeLabels();
      this.view.requestRender();
    });
    $("rpTabs").addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-tab]");
      const tab = b?.dataset.tab;
      if (tab !== "overview" && tab !== "kills" && tab !== "sorties") return;
      this.activeTab = tab;
      this.renderDrawer();
    });
    $("rpCatBar").addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-cat]");
      if (!b) return;
      this.catFilter = b.dataset.cat as "all" | UnitDef["cat"];
      this.syncCatBtns();
      this.sync3D();
      this.placeLabels();
      this.renderDrawer();
      this.view.requestRender();
    });

    // 点选回放中的单位图标（绘图模式下由 passthrough 放行画笔）
    this.labelRoot.addEventListener("pointerdown", (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>(".rlbl");
      if (!el || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const ids = (el.dataset.ids ?? "").split(",").map(Number).filter((v) => Number.isFinite(v) && v > 0);
      if (!ids.length) return;
      if (ids.length === 1) {
        const already = this.selectedNetId === ids[0] && this.mergedSel === null;
        this.selectUnit(already ? null : ids[0]);
      } else {
        this.selectMerged(ids);
      }
    });
  }
}
