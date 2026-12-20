// 渲染：一个场景两台相机。世界坐标 X = 地图 x（东），Z = 地图 y（南），Y = 高度。
// 2D 是正交相机从正上方看（屏幕上方 = 北），3D 是透视相机绕目标点旋转。
import * as THREE from "three";
import { MapControls } from "three/examples/jsm/controls/MapControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { renderBuildingShadows, updateSun } from "./sun";
import { grassTexture, GRASS_FRAG } from "./grass";
import { overviewCamera } from "./overview";
import { FOREST, type HeightField } from "./heightfield";
import { GRID_STEP, type GridCell } from "./grid";
import type { MapData } from "./maps";

export type ViewMode = "2d" | "3d";

/** 镜头状态（房间里跟随别人用）：画面中心、2D 下可见高度（米）、3D 下相机相对中心的偏移 */
export interface CamState {
  mode: ViewMode;
  t: [number, number];
  h?: number;
  o?: [number, number, number];
}
export interface Layers {
  base: "terrain" | "tactical" | "brief";
  contours: boolean;
  grid: boolean;
  forest: boolean;
  buildings: boolean;
}

const MAX_SEGMENTS = 1024;

// 注入到 MeshStandardMaterial 的地形着色：颜色、逐像素法线（用全分辨率高程算）、等高线和网格。
// 颜色按 sRGB 写，最后转线性交给光照。
const TERRAIN_FRAG = /* glsl */ `
uniform sampler2D uH;      // r = 视线高度，g = 建筑高度
uniform sampler2D uLC;     // 地物分类拆成四个通道：r 水 g 林 b 路 a 建筑，线性采样得到平滑边界
uniform sampler2D uTac;    // 战术图
uniform vec2 uSize, uTexel, uDisp;
uniform vec2 uGridCell, uGridSub;
uniform bool uGridPing;
uniform float uPx, uExag, uGridStep;
uniform int uBase;         // 0 地形 1 战术图 2 深色模式
uniform bool uContours, uGrid, uBuildings, uForest;
uniform sampler2D uForestMask;
varying vec2 vXZ;

struct TerrainSample { vec3 color; vec3 normal; bool water; };

float hAt(vec2 uv) { vec4 t = texture2D(uH, uv); return t.r + (uBuildings ? t.g : 0.0); }

vec3 ramp(float t) {
  // 实景配色：都是草地/农田的绿色系，高处略偏黄、偏亮，起伏主要靠光照表现
  vec3 c0 = vec3(92., 118., 82.) / 255., c1 = vec3(106., 128., 84.) / 255., c2 = vec3(120., 136., 88.) / 255.,
       c3 = vec3(134., 140., 94.) / 255., c4 = vec3(146., 142., 104.) / 255.;
  t = clamp(t, 0., 1.) * 4.;
  if (t < 1.) return mix(c0, c1, t);
  if (t < 2.) return mix(c1, c2, t - 1.);
  if (t < 3.) return mix(c2, c3, t - 2.);
  return mix(c3, c4, t - 3.);
}

float lineAA(float v, float width) {
  float fw = max(fwidth(v), 1e-5);
  float d = abs(fract(v - 0.5) - 0.5) / fw;
  return 1.0 - clamp(d - width * 0.5 + 0.5, 0.0, 1.0);
}

// 便宜的值噪声，给大片同色地面一点起伏变化
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}

${GRASS_FRAG}
TerrainSample terrainSample() {
  TerrainSample ts;
  vec2 uv = vXZ / uSize;
  vec4 hb = texture2D(uH, uv);
  float h = hb.r, b = hb.g;
  float hl = hAt(uv - vec2(uTexel.x, 0.)), hr = hAt(uv + vec2(uTexel.x, 0.));
  float hu = hAt(uv - vec2(0., uTexel.y)), hd = hAt(uv + vec2(0., uTexel.y));
  ts.normal = normalize(vec3((hl - hr) * uExag, 2.0 * uPx, (hu - hd) * uExag));
  bool day = uBase == 0 && !isOrthographic;
  vec4 lc = smoothstep(0.35, 0.65, textureLod(uLC, uv, 0.));
  ts.water = lc.r > 0.5;
  float n = vnoise(vXZ / 60.) * 0.6 + vnoise(vXZ / 14.) * 0.4;

  vec3 col;
  if (uBase == 2) {
    // 深色模式使用与地形相同的高程和地物通道，只改变显示颜色。
    float z = clamp((h - uDisp.x) / max(uDisp.y - uDisp.x, 40.0), 0.0, 1.0);
    col = mix(vec3(0.13,0.18,0.24), vec3(0.23,0.30,0.38), z);
    col = mix(col, vec3(0.10,0.24,0.25), lc.g);
    col = mix(col, vec3(0.29,0.37,0.45), lc.b);
    col = mix(col, vec3(0.24,0.32,0.40), lc.a);
    if (uBuildings && b > 0.5) col = vec3(0.36,0.45,0.54);
    col = mix(col, vec3(0.055,0.105,0.17), lc.r);
    if (ts.water) ts.normal = vec3(0., 1., 0.);
  } else if (uBase == 1) {
    col = texture2D(uTac, uv).rgb;
  } else if (day) {
    // 日间沙盘：远处按屏幕像素内的覆盖率保留细路和窄林带。
    vec4 cover = texture2D(uLC, uv);
    float farMix = smoothstep(2., 9., length(fwidth(vXZ)));
    lc = mix(lc, smoothstep(vec4(.04), vec4(.96,.82,.62,.92), cover), farMix);
    ts.water = lc.r > .5;
    // 低地冷绿、高地黄绿。用宽基线的坡向补充细法线，不抬高几何体。
    float z = clamp((h - uDisp.x) / max(uDisp.y - uDisp.x, 22.), 0., 1.);
    vec2 stepUV = 5. * uTexel;
    vec2 slope = vec2(
      texture2D(uH, uv - vec2(stepUV.x, 0.)).r - texture2D(uH, uv + vec2(stepUV.x, 0.)).r,
      texture2D(uH, uv - vec2(0., stepUV.y)).r - texture2D(uH, uv + vec2(0., stepUV.y)).r
    ) / (10. * uPx);
    float relief = clamp(dot(slope, vec2(-1.1)), -.18, .115);
    col = meadow(vXZ, mix(vec3(.50,.64,.45), vec3(.72,.76,.49), z));
    // 远景树木分块剔除后，林地仍保留与树冠接近的明度和疏密变化。
    float crowns = texture2D(uGrass, vXZ / 105.).r - .5;
    vec3 canopy = vec3(.204,.35,.212) * (.75 + .50 * n + .32 * crowns);
    col = mix(col, canopy, lc.g);
    col *= 1. + relief;
    // 道路和硬化地面共用一个类别，近景只给细颗粒，避免凭空画车道线。
    float grit = texture2D(uGrass, vXZ / 31.).g - .5;
    col = mix(col, vec3(.43,.45,.46) * (1. + .105 * grit + .045 * (n - .5)), lc.b);
    col = mix(col, vec3(.43,.42,.39), lc.a);
    // 远景按周围建筑占地比例轻压地面亮度，衬出屋顶。
    float built = textureLod(uLC, uv, 2.5).a;
    col *= 1. - .20 * farMix * smoothstep(.0, .55, built);
    if (uBuildings && b > .5) col = vec3(.87,.82,.74);
    col = mix(col, vec3(.29,.50,.61), lc.r);
    if (ts.water) ts.normal = vec3(0., 1., 0.);
  } else {
    // 色带至少跨 40 m：几乎全平的地图不会被拉满成一片黄
    col = ramp((h - uDisp.x) / max(uDisp.y - uDisp.x, 40.0)) * (0.92 + 0.16 * n);
    col = mix(col, vec3(0.22, 0.30, 0.17), 0.7 * lc.g);
    col = mix(col, vec3(0.50, 0.49, 0.46) * (0.95 + 0.1 * n), lc.b);
    col = mix(col, mix(col, vec3(0.55, 0.53, 0.50), 0.6), lc.a);
    if (uBuildings && b > 0.5) col = vec3(0.62, 0.60, 0.57);
    col = mix(col, vec3(0.18, 0.29, 0.38) * (0.95 + 0.1 * n), lc.r);
    if (ts.water) ts.normal = vec3(0., 1., 0.);
  }

  if (uForest) {
    // 范围以地表网格为准，林缘描边画在林地一侧，不向相邻道路扩张。
    vec2 dx = dFdx(uv) * 1.45, dy = dFdy(uv) * 1.45;
    float f = texture2D(uForestMask,uv).r;
    float edge = min(min(texture2D(uForestMask,uv+dx).r,texture2D(uForestMask,uv-dx).r),
                     min(texture2D(uForestMask,uv+dy).r,texture2D(uForestMask,uv-dy).r));
    vec3 fill = uBase == 2 ? vec3(.05,.35,.32) : vec3(.105,.395,.29);
    col = mix(col, fill, smoothstep(.08,.72,f) * .93);
    col = mix(col, vec3(.68,.95,.69), smoothstep(.1,.85,f-edge));
  }
  if (uContours && !ts.water) {
    float t2 = lineAA(h / 2.0, 1.0) * (1.0 - smoothstep(0.25, 0.6, fwidth(h / 2.0)));
    float t10 = lineAA(h / 10.0, 1.6) * (1.0 - smoothstep(0.35, 0.8, fwidth(h / 10.0)));
    col = mix(col, vec3(1.0, 0.84, 0.47), t2 * 0.5);
    col = mix(col, vec3(1.0, 0.72, 0.30), t10 * 0.85);
  }
  if (uGrid) {
    vec2 g = vXZ / uGridStep;
    float gl = max(lineAA(g.x, 1.2), lineAA(g.y, 1.2));
    col = mix(col, vec3(1.0), gl * (uBase == 2 ? 0.105 : (day ? 0.22 : 0.4)));
  }
  // 贴地高亮跟着地形起伏走，行列指引延伸至边框。手动定位也可在关闭网格时使用。
  if (uGridCell.x >= 0. && (uGrid || uGridPing)) {
    vec2 lo = uGridCell * uGridStep;
    vec2 hi = min(lo + uGridStep, uSize);
    vec2 px = max(fwidth(vXZ), vec2(.001));
    vec2 d = min(vXZ - lo, hi - vXZ) / px;
    float edge = min(d.x, d.y);
    float corner = 1. - smoothstep(5., 8., max(d.x, d.y));
    float line = 1. - smoothstep(.3, 1.4, abs(edge) - corner);
    float guide = 1. - smoothstep(.0, 1.1, min(abs(d.x), abs(d.y)));
    float fill = smoothstep(-.5, .5, edge);
    float alpha = max(uGrid ? guide * .26 : 0., max(line * (.72 + .28 * corner), fill * .065));
    // 仅展开当前格。细线随缩放淡出，远景仍能看见选中小格。
    if (uGridSub.x >= 0.) {
      vec2 stepSize = (hi - lo) / 3.;
      vec2 cellPx = stepSize / px;
      float detail = smoothstep(7., 27., min(cellPx.x, cellPx.y));
      vec2 divs = abs(abs(vXZ - (lo + hi) * .5) - stepSize * .5) / px;
      float thin = 1. - smoothstep(.1, 1., min(divs.x, divs.y));
      float cross = 1. - smoothstep(2., 4., max(divs.x, divs.y));
      vec2 c = lo + (uGridSub + .5) * stepSize;
      vec2 inside = (stepSize * .5 - abs(vXZ - c)) / px;
      float inner = min(inside.x, inside.y);
      float rim = 1. - smoothstep(.52, 1.55, abs(inner));
      // 日间浅色地形给选中区细线衬一道深边。
      float ink = (1. - smoothstep(1.3, 2.45, abs(inner))) * detail;
      col *= 1. - ink * .49;
      float wash = smoothstep(-.5, .5, inner);
      alpha = max(alpha * .78, thin * fill * detail * (.68 + .32 * cross));
      alpha = max(alpha, max(rim * .97, wash * .22));
    }
    col = mix(col, vec3(1.,.84,.46), min(1.,alpha * (uGridPing ? 1.6 : 1.)));
  }
  ts.color = pow(col, vec3(2.2));
  return ts;
}
`;

/** 3D 远景色：作战室的暗暖色调，桌面远处渐隐进去 */
const BRIEF_BG = new THREE.Color(0x0b121d);
const HAZE = new THREE.Color(0x2a221c);

function skyTexture(): THREE.Texture {
  const c = document.createElement("canvas");
  c.width = 2; c.height = 256;
  const g = c.getContext("2d")!;
  const grad = g.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, "#0e0b09");
  grad.addColorStop(0.6, "#1f1915");
  grad.addColorStop(1, "#2a221c");
  g.fillStyle = grad;
  g.fillRect(0, 0, 2, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export class View {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 200000);
  readonly persp = new THREE.PerspectiveCamera(45, 1, 1, 200000);
  /** 标注、占领点等叠加物；scale.y = 垂直夸张 */
  readonly overlay = new THREE.Group();
  controls!: MapControls;
  mode: ViewMode = "2d";
  exag = 1;
  hf: HeightField | null = null;
  private terrain: THREE.Mesh | null = null;
  private uniforms: Record<string, THREE.IUniform> | null = null;
  private dirty = true;
  private atFit = false;
  private frameHooks: (() => void)[] = [];
  private beforeHooks: (() => void)[] = [];
  readonly sun = new THREE.DirectionalLight(0xfff1dc, 2.4);
  readonly hemi = new THREE.HemisphereLight(0xdde8f3, 0x5d5444, 1.15);
  private sky = skyTexture();
  shadows = true;
  private shadowCenter = new THREE.Vector3();
  private shadowRadius = 0;
  envMap: THREE.Texture | null = null;
  private resizeHooks: ((w: number, h: number) => void)[] = [];
  private panLeft = true;
  private camGoal: CamState | null = null;
  private userMoveHooks: (() => void)[] = [];
  private panKeys = new Set<string>();
  private panShift = false;
  /** 2D 正交视图的平面旋转角（弧度，0 = 正北朝上） */
  private orthoRoll = 0;

  constructor(readonly el: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setClearColor(0x0d0f11);
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    el.appendChild(this.renderer.domElement);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    this.scene.add(this.sun, this.sun.target, this.hemi);
    // 环境光照贴图：只给写实兵模用（材质多带金属度，没有环境贴图会发黑），不影响地形和建筑
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.ortho.up.set(0, 0, -1);
    this.scene.add(this.overlay);
    this.makeControls();
    this.bindWasdPan();
    this.bindOrthoRotate();
    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
    let lastT = performance.now();
    const loop = () => {
      requestAnimationFrame(loop);
      const now = performance.now(), dt = Math.min(now - lastT, 1000);
      lastT = now;
      if (this.panKeys.size && this.hf) this.stepWasdPan(dt);
      // 按时间插值：约 0.3 秒到位，帧率低时也不会拖很久
      if (this.camGoal) this.stepCam(1 - Math.exp(-dt / 100));
      if (!this.dirty) return;
      this.dirty = false;
      this.updateClipping();
      const day = this.mode === "3d" && this.uniforms?.uBase.value === 0;
      updateSun(this.sun, this.controls.target, this.viewSpan(), this.shadows, day, this.shadowCenter, this.shadowRadius);
      for (const f of this.beforeHooks) f();
      const shadow = this.sun.shadow;
      if (!shadow.autoUpdate && shadow.needsUpdate) {
        renderBuildingShadows(this.scene, () => this.renderer.render(this.scene, this.camera));
      } else {
        this.renderer.render(this.scene, this.camera);
      }
      for (const f of this.frameHooks) f();
    };
    loop();
  }

  get camera(): THREE.Camera {
    return this.mode === "2d" ? this.ortho : this.persp;
  }

  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  requestRender() {
    this.dirty = true;
  }

  onFrame(f: () => void) {
    this.frameHooks.push(f);
  }

  /** 每帧渲染前调用（实景层按距离剔除等） */
  onBeforeRender(f: () => void) {
    this.beforeHooks.push(f);
  }

  onResize(f: (w: number, h: number) => void) {
    this.resizeHooks.push(f);
  }

  private makeControls() {
    const target = this.controls?.target.clone();
    this.controls?.dispose();
    const c = new MapControls(this.camera, this.canvas);
    c.enableDamping = false;
    c.zoomToCursor = true;
    if (this.mode === "2d") {
      c.enableRotate = false;
      c.screenSpacePanning = true;
      c.minZoom = 0.8; // 最远看到地图外两成，再远就是桌面摆件以外的空白
      c.maxZoom = 400;
    } else {
      c.screenSpacePanning = false;
      c.maxPolarAngle = 1.45;
      c.minDistance = 30;
      c.maxDistance = this.hf ? Math.max(this.hf.W, this.hf.H) * 1.6 : 15000;
    }
    if (target) c.target.copy(target);
    c.addEventListener("change", () => {
      this.atFit = false;
      this.requestRender();
    });
    // 用户自己拖动 / 缩放 / 旋转（不含代码里改镜头）
    c.addEventListener("start", () => {
      this.camGoal = null;
      for (const f of this.userMoveHooks) f();
    });
    this.controls = c;
    this.setLeftPan(this.panLeft);
  }

  /**
   * BA-Briefing 式的键位：左键拖动旋转（2D 平面旋转 / 3D 环绕），中键拖动平移，滚轮缩放。
   * 左键被绘图工具占用时（on=false）左键留给工具；右键不再绑定任何相机操作，避免触发布局手势。
   */
  setLeftPan(on: boolean) {
    this.panLeft = on;
    const c = this.controls;
    c.mouseButtons = {
      LEFT: on && this.mode === "3d" ? THREE.MOUSE.ROTATE : (null as unknown as THREE.MOUSE),
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: null as unknown as THREE.MOUSE,
    };
    c.touches = {
      ONE: on ? THREE.TOUCH.PAN : (null as unknown as THREE.TOUCH),
      TWO: THREE.TOUCH.DOLLY_ROTATE,
    };
  }

  /** 2D 正交地图旋转：绕视线轴滚转 ortho.up，使地图在屏幕平面内旋转（3D 交给 OrbitControls 旋转） */
  private bindOrthoRotate() {
    let drag: { id: number; x: number } | null = null;
    this.canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || this.mode !== "2d" || !this.panLeft) return;
      drag = { id: e.pointerId, x: e.clientX };
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    });
    this.canvas.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      drag.x = e.clientX;
      if (!dx) return;
      this.orthoRoll -= dx * 0.005;
      this.applyOrthoRoll();
    });
    const finish = (e: PointerEvent) => {
      if (drag && e.pointerId === drag.id) drag = null;
    };
    this.canvas.addEventListener("pointerup", finish);
    this.canvas.addEventListener("pointercancel", finish);
    // 右键不参与相机操作；阻止浏览器上下文菜单（含触控板手势）
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    this.canvas.addEventListener("mousedown", (e) => { if (e.button === 1 || e.button === 2) e.preventDefault(); });
  }

  private applyOrthoRoll() {
    this.ortho.up.set(Math.sin(this.orthoRoll), 0, -Math.cos(this.orthoRoll));
    this.ortho.lookAt(this.controls.target);
    this.requestRender();
  }

  private resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.persp.aspect = w / h;
    this.persp.updateProjectionMatrix();
    this.setOrthoFrustum();
    if (this.atFit) this.fit();
    for (const f of this.resizeHooks) f(w, h);
    this.requestRender();
  }

  private setOrthoFrustum() {
    const w = this.el.clientWidth || 1, h = this.el.clientHeight || 1;
    const span = this.hf ? Math.max(this.hf.H, this.hf.W * (h / w)) * 0.55 : 5000;
    this.ortho.top = span;
    this.ortho.bottom = -span;
    this.ortho.left = -span * (w / h);
    this.ortho.right = span * (w / h);
    this.ortho.updateProjectionMatrix();
  }

  /** 3D 下按距离调整近远裁剪面，保证深度精度 */
  private updateClipping() {
    if (this.mode !== "3d") {
      this.scene.fog = null;
      this.scene.background = this.uniforms?.uBase.value === 2 ? BRIEF_BG : null;
      return;
    }
    const d = this.persp.position.distanceTo(this.controls.target);
    this.persp.near = Math.min(Math.max(d * 0.01, 0.5), 100);
    this.persp.far = d * 6 + 30000;
    this.persp.updateProjectionMatrix();
    const fog = (this.scene.fog as THREE.Fog | null) ?? (this.scene.fog = new THREE.Fog(HAZE, 1, 2));
    fog.near = d * 1.1 + 500;
    fog.far = d * 3.2 + 7000;
    const brief = this.uniforms?.uBase.value === 2;
    fog.color.copy(brief ? BRIEF_BG : HAZE);
    this.scene.background = brief ? BRIEF_BG : this.sky;
  }

  /** 视野可见范围（米），用来决定阴影覆盖多大、要不要开阴影 */
  viewSpan(): number {
    if (this.mode === "2d") return (this.ortho.top - this.ortho.bottom) / this.ortho.zoom;
    return this.persp.position.distanceTo(this.controls.target) * 1.6;
  }

  invalidateShadows() {
    this.sun.shadow.needsUpdate = true;
    this.requestRender();
  }

  setMap(hf: HeightField, data: MapData) {
    if (this.terrain) {
      this.scene.remove(this.terrain);
      this.terrain.geometry.dispose();
      for (const u of Object.values(this.uniforms ?? {})) (u.value as THREE.Texture)?.dispose?.();
      (this.terrain.material as THREE.Material).dispose();
    }
    this.hf = hf;
    const { info } = data;
    this.shadowCenter.set(hf.W / 2, hf.ground(hf.W / 2, hf.H / 2) * this.exag, hf.H / 2);
    this.shadowRadius = Math.hypot(hf.W, hf.H) / 2 + 150;
    this.invalidateShadows();
    const verts = hf.buildMesh(MAX_SEGMENTS);
    const nw = hf.meshW, nh = hf.meshH;
    const pos = new Float32Array(nw * nh * 3);
    const sx = hf.W / (nw - 1), sy = hf.H / (nh - 1);
    for (let j = 0, k = 0; j < nh; j++)
      for (let i = 0; i < nw; i++, k++) {
        pos[k * 3] = i * sx;
        pos[k * 3 + 1] = verts[k];
        pos[k * 3 + 2] = j * sy;
      }
    const idx = new Uint32Array((nw - 1) * (nh - 1) * 6);
    for (let j = 0, k = 0; j < nh - 1; j++)
      for (let i = 0; i < nw - 1; i++) {
        const a = j * nw + i, b = a + 1, c = a + nw, d = c + 1;
        idx.set([a, c, b, b, c, d], k);
        k += 6;
      }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    const n = info.height.w * info.height.h;
    const rg = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      rg[i * 2] = data.height[i];
      rg[i * 2 + 1] = data.building[i];
    }
    const hTex = new THREE.DataTexture(rg, info.height.w, info.height.h, THREE.RGFormat, THREE.FloatType);
    hTex.magFilter = hTex.minFilter = THREE.NearestFilter;
    hTex.needsUpdate = true;
    // 地物分类拆成四个 0/255 通道（水、林、路、建筑），线性过滤后在着色器里取阈值，边界就是平滑曲线
    const lcN = info.landcover.w * info.landcover.h, oneHot = new Uint8Array(lcN * 4);
    for (let i = 0; i < lcN; i++) {
      const c = data.landcover[i];
      if (c >= 1 && c <= 4) oneHot[i * 4 + c - 1] = 255;
      else if (c === 5) { oneHot[i * 4] = 128; oneHot[i * 4 + 1] = 128; } // 湿地：一半水色一半林色
      else if (c === 6) oneHot[i * 4 + 2] = 255; // 硬化地面按路面画
    }
    const lcTex = new THREE.DataTexture(oneHot, info.landcover.w, info.landcover.h, THREE.RGBAFormat, THREE.UnsignedByteType);
    lcTex.magFilter = THREE.LinearFilter;
    lcTex.generateMipmaps = true;
    lcTex.minFilter = THREE.LinearMipmapLinearFilter;
    lcTex.needsUpdate = true;
    let tacTex: THREE.Texture;
    if (data.tactical) {
      tacTex = new THREE.Texture(data.tactical);
      tacTex.flipY = false;
      tacTex.colorSpace = THREE.NoColorSpace;
      tacTex.anisotropy = 8;
      tacTex.needsUpdate = true;
    } else {
      tacTex = new THREE.DataTexture(new Uint8Array([14, 16, 18, 255]), 1, 1);
      tacTex.needsUpdate = true;
    }
    const prev = this.uniforms;
    this.uniforms = {
      uH: { value: hTex },
      uLC: { value: lcTex },
      uGrass: { value: grassTexture() },
      uTac: { value: tacTex },
      uSize: { value: new THREE.Vector2(hf.W, hf.H) },
      uTexel: { value: new THREE.Vector2(1 / info.height.w, 1 / info.height.h) },
      uDisp: { value: new THREE.Vector2(...info.height.display) },
      uPx: { value: info.height.px },
      uExag: { value: this.exag },
      uGridStep: { value: GRID_STEP },
      uGridCell: { value: new THREE.Vector2(-1, -1) },
      uGridSub: { value: new THREE.Vector2(-1, -1) },
      uGridPing: { value: false },
      uBase: { value: prev?.uBase.value ?? 0 },
      uContours: { value: prev?.uContours.value ?? false },
      uGrid: { value: prev?.uGrid.value ?? true },
      uForest: { value: false },
      uForestMask: { value: null },
      uBuildings: { value: prev?.uBuildings.value ?? true },
    };
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.93, metalness: 0 });
    const uniforms = this.uniforms;
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, uniforms);
      sh.vertexShader = sh.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec2 vXZ;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvXZ = position.xz;");
      sh.fragmentShader = sh.fragmentShader
        .replace("#include <common>", "#include <common>\n" + TERRAIN_FRAG)
        .replace("#include <color_fragment>", "#include <color_fragment>\nTerrainSample ts = terrainSample();\ndiffuseColor.rgb = ts.color;")
        .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nif (ts.water) roughnessFactor = 0.62;")
        .replace("#include <opaque_fragment>", "if (uBase == 2 && ts.water) outgoingLight = ts.color;\n#include <opaque_fragment>")
        .replace("#include <normal_fragment_begin>", "#include <normal_fragment_begin>\nnormal = normalize((viewMatrix * vec4(ts.normal, 0.0)).xyz);");
    };
    this.terrain = new THREE.Mesh(geo, mat);
    this.terrain.receiveShadow = true;
    this.terrain.scale.y = this.exag;
    this.scene.add(this.terrain);
    this.setOrthoFrustum();
    this.fit();
  }

  highlightGrid(cell: GridCell | null, ping = false) {
    const u = this.uniforms;
    if (!u) return;
    const pos = u.uGridCell.value as THREE.Vector2;
    const x = cell?.col ?? -1, y = cell?.row ?? -1;
    const part = u.uGridSub.value as THREE.Vector2;
    const sub = cell?.sub ?? -1, sx = sub % 3, sy = Math.floor(sub / 3);
    if (pos.x === x && pos.y === y && part.x === sx && part.y === sy && u.uGridPing.value === ping) return;
    part.set(sx, sy);
    pos.set(x, y);
    u.uGridPing.value = ping;
    this.requestRender();
  }

  setLayers(l: Partial<Layers>) {
    const u = this.uniforms;
    if (!u) return;
    if (l.base) u.uBase.value = l.base === "brief" ? 2 : l.base === "tactical" ? 1 : 0;
    if (l.contours !== undefined) u.uContours.value = l.contours;
    if (l.grid !== undefined) u.uGrid.value = l.grid;
    if (l.forest !== undefined) u.uForest.value = l.forest;
    if (l.forest && this.hf && !u.uForestMask.value) {
      // 按需建图，不能直接使用 uLC 的绿色通道，那里还混有半强度湿地。
      const { landcover, info } = this.hf.data;
      const mask = new Uint8Array(landcover.length);
      for (let i = 0; i < mask.length; i++) if (landcover[i] === FOREST) mask[i] = 255;
      const tex = new THREE.DataTexture(mask, info.landcover.w, info.landcover.h, THREE.RedFormat);
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.NearestFilter;
      tex.needsUpdate = true;
      u.uForestMask.value = tex;
    }
    if (l.buildings !== undefined) u.uBuildings.value = l.buildings;
    this.invalidateShadows();
  }

  setExag(v: number) {
    this.shadowCenter.y *= v / this.exag;
    this.exag = v;
    this.invalidateShadows();
    if (this.terrain) this.terrain.scale.y = v;
    this.overlay.scale.y = v;
    if (this.uniforms) this.uniforms.uExag.value = v;
    if (this.mode === "3d" && this.hf) {
      const t = this.controls.target;
      const dy = this.hf.ground(t.x, t.z) * v - t.y;
      t.y += dy;
      this.persp.position.y += dy;
      this.controls.update();
    }
    this.requestRender();
  }

  /** 用户自己动了镜头时回调（用来退出跟随） */
  onUserMove(f: () => void) {
    this.userMoveHooks.push(f);
  }

  getCam(): CamState {
    const t = this.controls.target;
    if (this.mode === "2d") return { mode: "2d", t: [t.x, t.z], h: (this.ortho.top - this.ortho.bottom) / this.ortho.zoom };
    const o = this.persp.position.clone().sub(t);
    return { mode: "3d", t: [t.x, t.z], o: [o.x, o.y, o.z] };
  }

  /** 平滑移到给定镜头；模式不同时由调用方先切好（setMode），这里只处理同模式 */
  flyTo(s: CamState, instant = false) {
    this.camGoal = s;
    if (instant) this.stepCam(1);
    this.requestRender();
  }

  stopFlight() {
    this.camGoal = null;
  }

  private stepCam(k: number) {
    const s = this.camGoal, hf = this.hf;
    if (!s || !hf || s.mode !== this.mode) {
      this.camGoal = null;
      return;
    }
    const c = this.controls, t = c.target;
    let err = Math.hypot(s.t[0] - t.x, s.t[1] - t.z);
    if (this.mode === "2d") {
      const goal = THREE.MathUtils.clamp((this.ortho.top - this.ortho.bottom) / (s.h ?? 1), 0.8, 400);
      this.ortho.zoom *= Math.pow(goal / this.ortho.zoom, k);
      err += Math.abs(Math.log(goal / this.ortho.zoom)) * 100;
      t.x += (s.t[0] - t.x) * k;
      t.z += (s.t[1] - t.z) * k;
      t.y = 0;
      this.ortho.position.set(t.x, 50000, t.z);
      this.ortho.updateProjectionMatrix();
    } else {
      const off = this.persp.position.clone().sub(t);
      const go = new THREE.Vector3(...(s.o ?? [0, 1000, 1000]));
      err += off.distanceTo(go) * 0.1;
      off.lerp(go, k);
      t.x += (s.t[0] - t.x) * k;
      t.z += (s.t[1] - t.z) * k;
      t.y += (hf.ground(t.x, t.z) * this.exag - t.y) * k;
      this.persp.position.copy(t).add(off);
    }
    c.update();
    if (err < 0.5) this.camGoal = null;
    this.requestRender();
  }

  /** 平滑把镜头中心移到 (x, y)，保持当前缩放比例与 3D 观察角不变（用于回放单位跟随） */
  centerOn(x: number, y: number, alpha = 0.22) {
    if (!this.hf) return;
    this.camGoal = null;
    const c = this.controls;
    if (this.mode === "2d") {
      const nx = c.target.x + (x - c.target.x) * alpha;
      const nz = c.target.z + (y - c.target.z) * alpha;
      c.target.set(nx, 0, nz);
      this.ortho.position.set(nx, 50000, nz);
      this.ortho.lookAt(nx, 0, nz);
    } else {
      const off = this.persp.position.clone().sub(c.target);
      const gy = this.hf.ground(x, y) * this.exag;
      const nx = c.target.x + (x - c.target.x) * alpha;
      const ny = c.target.y + (gy - c.target.y) * alpha;
      const nz = c.target.z + (y - c.target.z) * alpha;
      c.target.set(nx, ny, nz);
      this.persp.position.set(nx + off.x, ny + off.y, nz + off.z);
    }
    c.update();
    this.requestRender();
  }

  /** 整张图居中 */
  fit() {
    if (!this.hf) return;
    const cx = this.hf.W / 2, cz = this.hf.H / 2;
    this.ortho.zoom = 1;
    this.ortho.position.set(cx, 50000, cz);
    this.ortho.lookAt(cx, 0, cz);
    this.ortho.updateProjectionMatrix();
    if (this.mode === "2d") {
      this.controls.target.set(cx, 0, cz);
    } else {
      const { W, H } = this.hf;
      const frame = overviewCamera(W, H, this.persp.aspect, this.persp.fov);
      const gy = this.hf.ground(cx, frame.targetZ) * this.exag;
      this.controls.maxDistance = Math.max(Math.max(W, H) * 1.6, frame.distance * 1.05);
      this.controls.target.set(cx, gy, frame.targetZ);
      this.persp.position.set(cx, gy + frame.dy, frame.targetZ + frame.dz);
    }
    this.controls.update();
    this.atFit = true;
    this.requestRender();
  }

  setMode(mode: ViewMode) {
    if (mode === this.mode || !this.hf) return;
    if (this.atFit) {
      this.mode = mode;
      this.makeControls();
      this.fit();
      return;
    }
    const t = this.controls.target.clone();
    const hf = this.hf;
    if (mode === "3d") {
      // 用当前 2D 可见高度推算 3D 距离，镜头从南往北看
      const visH = (this.ortho.top - this.ortho.bottom) / this.ortho.zoom;
      const d = visH / 2 / Math.tan(THREE.MathUtils.degToRad(this.persp.fov / 2));
      const gy = hf.ground(t.x, t.z) * this.exag;
      t.y = gy;
      this.persp.position.set(t.x, gy + d * Math.cos(0.85), t.z + d * Math.sin(0.85));
      this.persp.up.set(0, 1, 0);
    } else {
      const d = this.persp.position.distanceTo(t);
      const visH = 2 * d * Math.tan(THREE.MathUtils.degToRad(this.persp.fov / 2));
      this.ortho.zoom = THREE.MathUtils.clamp((this.ortho.top - this.ortho.bottom) / visH, 0.8, 400);
      this.ortho.position.set(t.x, 50000, t.z);
      this.ortho.lookAt(t.x, 0, t.z);
      this.ortho.updateProjectionMatrix();
      t.y = 0;
    }
    this.mode = mode;
    this.controls.target.copy(t);
    this.makeControls();
    this.controls.target.copy(t);
    this.controls.update();
    this.requestRender();
  }

  /** 屏幕坐标（相对画布）→ 地图坐标 */
  pick(sx: number, sy: number): [number, number] | null {
    if (!this.hf) return null;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    const ndc = new THREE.Vector2((sx / w) * 2 - 1, -(sy / h) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const o = ray.ray.origin, d = ray.ray.direction;
    if (this.mode === "2d") return [o.x, o.z];
    return this.hf.raycast([o.x, o.y, o.z], [d.x, d.y, d.z], this.exag);
  }

  /** 地图坐标 → 屏幕坐标；lift 为离地高度（米） */
  project(x: number, y: number, lift = 0): { x: number; y: number; visible: boolean } {
    const h = this.hf ? this.hf.meshHeight(x, y) : 0;
    const v = new THREE.Vector3(x, (h + lift) * this.exag, y).project(this.camera);
    const w = this.canvas.clientWidth, hh = this.canvas.clientHeight;
    return { x: (v.x + 1) * 0.5 * w, y: (1 - v.y) * 0.5 * hh, visible: v.z > -1 && v.z < 1 };
  }

  /** 视野中心附近每个屏幕像素约多少米 */
  metersPerPixel(): number {
    const h = this.canvas.clientHeight || 1;
    if (this.mode === "2d") return (this.ortho.top - this.ortho.bottom) / this.ortho.zoom / h;
    const d = this.persp.position.distanceTo(this.controls.target);
    return (2 * d * Math.tan(THREE.MathUtils.degToRad(this.persp.fov / 2))) / h;
  }

  /** WASD 平滑移动地图（2D 按正北/东西，3D 按当前画面水平朝向，按住 Shift 加速；输入框与组合键自动放行） */
  private bindWasdPan() {
    const WASD = new Set(["KeyW", "KeyA", "KeyS", "KeyD"]);
    const clear = () => {
      this.panKeys.clear();
      this.panShift = false;
    };
    addEventListener("keydown", (e) => {
      if (e.key === "Shift") {
        this.panShift = true;
        return;
      }
      if (!WASD.has(e.code)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tgt = e.target as HTMLElement | null;
      if (tgt?.closest?.("input, select, textarea, [contenteditable]")) return;
      e.preventDefault();
      this.panShift = e.shiftKey;
      const first = this.panKeys.size === 0;
      this.panKeys.add(e.code);
      if (first) {
        this.camGoal = null;
        for (const f of this.userMoveHooks) f();
      }
    });
    addEventListener("keyup", (e) => {
      if (e.key === "Shift") this.panShift = false;
      this.panKeys.delete(e.code);
    });
    addEventListener("blur", clear);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) clear();
    });
    addEventListener("focusin", (e) => {
      const tgt = e.target as HTMLElement | null;
      if (tgt?.closest?.("input, select, textarea, [contenteditable]")) clear();
    });
  }

  private stepWasdPan(dtMs: number) {
    const hf = this.hf;
    if (!hf) return;
    const rx = (this.panKeys.has("KeyD") ? 1 : 0) - (this.panKeys.has("KeyA") ? 1 : 0);
    const uy = (this.panKeys.has("KeyW") ? 1 : 0) - (this.panKeys.has("KeyS") ? 1 : 0);
    if (rx === 0 && uy === 0) return;
    const len = Math.hypot(rx, uy);
    const pxPerSec = this.panShift ? 1560 : 720;
    const distM = pxPerSec * (Math.min(dtMs, 64) / 1000) * this.metersPerPixel();
    const rightM = (rx / len) * distM;
    const fwdM = (uy / len) * distM;
    const t = this.controls.target;
    const minX = -hf.W * 0.25, maxX = hf.W * 1.25;
    const minZ = -hf.H * 0.25, maxZ = hf.H * 1.25;

    if (this.mode === "2d") {
      const nx = THREE.MathUtils.clamp(t.x + rightM, minX, maxX);
      const nz = THREE.MathUtils.clamp(t.z - fwdM, minZ, maxZ);
      t.set(nx, 0, nz);
      this.ortho.position.set(nx, 50000, nz);
      this.ortho.lookAt(nx, 0, nz);
    } else {
      let fx = t.x - this.persp.position.x;
      let fz = t.z - this.persp.position.z;
      const fl = Math.hypot(fx, fz);
      if (fl > 1e-4) {
        fx /= fl;
        fz /= fl;
      } else {
        fx = 0;
        fz = -1;
      }
      // 水平右向量 = forward × (0, 1, 0) = (-fz, 0, fx)
      const dx = -fz * rightM + fx * fwdM;
      const dz = fx * rightM + fz * fwdM;
      const nx = THREE.MathUtils.clamp(t.x + dx, minX, maxX);
      const nz = THREE.MathUtils.clamp(t.z + dz, minZ, maxZ);
      const adx = nx - t.x;
      const adz = nz - t.z;
      const gy = hf.ground(THREE.MathUtils.clamp(nx, 0, hf.W), THREE.MathUtils.clamp(nz, 0, hf.H)) * this.exag;
      const ady = (gy - t.y) * 0.25;
      t.set(nx, t.y + ady, nz);
      this.persp.position.x += adx;
      this.persp.position.y += ady;
      this.persp.position.z += adz;
    }
    this.controls.update();
    this.requestRender();
  }

  /** 3D 下把北向朝上并转回俯视角 */
  resetNorth() {
    if (this.mode !== "3d") return;
    const t = this.controls.target, d = this.persp.position.distanceTo(t);
    this.persp.position.set(t.x, t.y + d * Math.cos(0.85), t.z + d * Math.sin(0.85));
    this.controls.update();
  }
}
