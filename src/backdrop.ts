// 地图外的静态场景：作战室里摆在桌上的沙盘。
// 沙盘四周是土层剖面，外面一圈刻着网格坐标的木框，再外面是作战桌和桌上的文件。贴图都用 canvas 程序生成。
import * as THREE from "three";
import type { HeightField } from "./heightfield";
import type { MapInfo } from "./maps";
import { GRID_STEP } from "./grid";
import { loadIndex, template } from "./minis";

/**
 * 桌上的冷战摆件（Poly Haven CC0、Sketchfab CC-BY，见 CREDITS.md）。
 * len = 真实尺寸（米，取最长边）；at = 位置（相对地图的倍数，x 按宽、y 按高；负数和 >1 在框外）；
 * rot = 绕竖轴转角；flat = 原模型是立着建的，放倒平躺。
 */
const PROPS: { key: string; len: number; at: [number, number]; rot: number; flat?: boolean }[] = [
  { key: "prop_phone", len: 0.24, at: [1.13, -0.16], rot: -0.5 },
  { key: "prop_radio", len: 0.32, at: [-0.16, 1.02], rot: 0.35 },
  { key: "russian_food_cans_01", len: 0.14, at: [-0.08, 1.16], rot: 1.1 },
  { key: "vintage_binocular", len: 0.19, at: [-0.14, 0.72], rot: 0.9 },
  { key: "cigarette_pack", len: 0.1, at: [1.07, 0.02], rot: 0.3, flat: true },
  { key: "vintage_lighter", len: 0.07, at: [1.1, 0.09], rot: -0.6 },
  { key: "round_spectacles", len: 0.15, at: [1.17, 0.66], rot: 2.4 },
  { key: "vintage_pocket_watch", len: 0.06, at: [-0.05, -0.12], rot: 0.4, flat: true },
  { key: "magnifying_glass_01", len: 0.27, at: [0.18, 1.1], rot: -0.8, flat: true },
  { key: "chess_set", len: 0.4, at: [1.2, 1.12], rot: 0.25 },
];
/** 桌面比例：沙盘的长边相当于真实世界里多少米 */
const BOARD_REAL = 1.4;

/** 沙盘底面比地图最低点低多少（米） */
const BOARD_DEPTH = 160;
/** 木框宽度（米）、比地图最高处高出多少 */
const FRAME_W = 300;
const FRAME_RISE = 12;

function canvasTex(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, srgb = true): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  draw(c.getContext("2d")!);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/** 深色胡桃木纹 */
function woodTexture(base = "#3a2518", light = "#5a3a24"): THREE.CanvasTexture {
  return canvasTex(1024, 1024, (g) => {
    g.fillStyle = base;
    g.fillRect(0, 0, 1024, 1024);
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 260; i++) {
      const y0 = rnd() * 1024, amp = 4 + rnd() * 18, freq = 0.002 + rnd() * 0.006, w = 0.6 + rnd() * 2.6;
      g.strokeStyle = rnd() < 0.5 ? light : "#24160e";
      g.globalAlpha = 0.08 + rnd() * 0.18;
      g.lineWidth = w;
      g.beginPath();
      for (let x = 0; x <= 1024; x += 8) {
        const y = y0 + Math.sin(x * freq + i) * amp + Math.sin(x * freq * 3.1) * amp * 0.3;
        if (x === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
    }
    g.globalAlpha = 1;
  });
}

/** 一张作战文件：标题、几行字、可选红色印章 */
function paperTexture(title: string, lines: string[], stamp?: string, rot = 0): THREE.CanvasTexture {
  return canvasTex(768, 1024, (g) => {
    g.fillStyle = "#e9e1cc";
    g.fillRect(0, 0, 768, 1024);
    const grd = g.createRadialGradient(384, 512, 200, 384, 512, 700);
    grd.addColorStop(0, "rgba(0,0,0,0)");
    grd.addColorStop(1, "rgba(90,70,40,0.35)");
    g.fillStyle = grd;
    g.fillRect(0, 0, 768, 1024);
    g.fillStyle = "#2b2620";
    g.font = "bold 44px 'Noto Serif SC', 'Songti SC', serif";
    g.fillText(title, 64, 120);
    g.fillRect(64, 145, 640, 3);
    g.font = "28px 'Noto Serif SC', 'Songti SC', serif";
    lines.forEach((l, i) => g.fillText(l, 64, 210 + i * 52));
    // 模糊的"正文"
    g.globalAlpha = 0.35;
    for (let i = 0; i < 9; i++) g.fillRect(64, 210 + lines.length * 52 + 30 + i * 40, 520 + ((i * 97) % 120), 10);
    g.globalAlpha = 1;
    if (stamp) {
      g.save();
      g.translate(560, 860);
      g.rotate(rot);
      g.strokeStyle = "rgba(170,30,30,0.8)";
      g.fillStyle = "rgba(170,30,30,0.8)";
      g.lineWidth = 8;
      g.strokeRect(-150, -60, 300, 120);
      g.font = "bold 72px 'Noto Serif SC', 'Songti SC', serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(stamp, 0, 4);
      g.restore();
    }
  });
}

function compassTexture(): THREE.CanvasTexture {
  return canvasTex(1024, 1024, (g) => {
    g.translate(512, 512);
    g.strokeStyle = "rgba(225,205,160,0.85)";
    g.fillStyle = "rgba(225,205,160,0.85)";
    g.lineWidth = 6;
    for (const r of [440, 400, 250]) {
      g.beginPath();
      g.arc(0, 0, r, 0, Math.PI * 2);
      g.stroke();
    }
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * Math.PI * 2, l = i % 9 === 0 ? 40 : 18;
      g.beginPath();
      g.moveTo(Math.sin(a) * 400, -Math.cos(a) * 400);
      g.lineTo(Math.sin(a) * (400 - l), -Math.cos(a) * (400 - l));
      g.stroke();
    }
    for (let k = 0; k < 4; k++) {
      g.save();
      g.rotate((k * Math.PI) / 2);
      g.globalAlpha = k === 0 ? 1 : 0.65;
      g.beginPath();
      g.moveTo(0, -380);
      g.lineTo(46, 0);
      g.lineTo(-46, 0);
      g.closePath();
      g.fill();
      g.restore();
    }
    g.globalAlpha = 1;
    g.font = "bold 90px serif";
    g.textAlign = "center";
    g.fillText("北", 0, -450 + 10);
  });
}

/** 木框顶面：木纹 + 沿边刻网格坐标。along = 框长（米），labels 每格一个，offset = 第一个格中心离框起点的距离 */
function frameTopTexture(along: number, labels: string[], offset: number, innerAtTop: boolean, ends: boolean): THREE.CanvasTexture {
  const W = 4096, H = Math.round(W * FRAME_W / along);
  const wood = woodTexture("#43342a", "#775239");
  const t = canvasTex(W, H, (g) => {
    for (let x = 0; x < W; x += 1024) g.drawImage(wood.image, x, 0, 1024, H);
    const line = (y: number, height: number, color: string) => {
      g.fillStyle = color;
      g.fillRect(0, y * H, W, Math.max(1, height * H));
    };
    // 窄胡桃木压边、深色刻度条和黄铜嵌线。刻度从靠地图的一侧向外量。
    g.save();
    if (!innerAtTop) { g.translate(0,H); g.scale(1,-1); }
    line(0, .055, "#171816");
    line(.055, .024, "#c8aa77");
    line(.079, .73, "#282925");
    line(.81, .018, "#a18a62");
    line(.84, .04, "#241c16");
    line(.89, .027, "#77553a");
    line(.975, .025, "#1c1815");
    const spacing = W * GRID_STEP / along;
    const start = W * offset / along - .5 * spacing;
    for (let i = 0; i <= labels.length * 3; i++) {
      const x = start + i * spacing / 3;
      const major = i % 3 === 0;
      g.fillStyle = major ? "#e4c28a" : "#9c927c";
      const w = Math.max(1.7, H * (major ? .037 : .019));
      g.fillRect(x - w / 2, H * .08, w, H * (major ? .23 : .12));
    }
    g.restore();
    g.fillStyle = "#f3dfb4";
    g.font = `600 ${Math.round(H * .50)}px "IBM Plex Sans", sans-serif`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    labels.forEach((l,i) => g.fillText(l,start + (i + .5) * spacing,H * (innerAtTop ? .51 : .52)));
    if (ends) for (const x of [H * .5, W - H * .5]) {
      g.save();
      g.translate(x, H * .5);
      g.rotate(Math.PI / 4);
      g.fillStyle = "#b19565";
      g.fillRect(-.12*H,-.12*H,.24*H,.24*H);
      g.fillStyle = "#393730";
      g.fillRect(-.075*H,-.075*H,.15*H,.15*H);
      g.restore();
    }
  });
  wood.dispose();
  return t;
}

export class Backdrop {
  readonly group = new THREE.Group();
  /** 摆件单独一组：不跟着垂直夸张拉伸，只把高度跟上桌面 */
  readonly props = new THREE.Group();
  private textures: THREE.Texture[] = [];
  private tableY = 0;
  private buildSeq = 0;

  constructor(scene: THREE.Scene) {
    scene.add(this.group, this.props);
  }

  private dispose() {
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
      (m.material as THREE.Material | undefined)?.dispose?.();
    });
    for (const t of this.textures) t.dispose();
    this.textures = [];
    this.group.clear();
    this.props.clear(); // 摆件是共享模板的克隆，不单独释放
  }

  build(hf: HeightField, info: MapInfo, exag: number) {
    this.dispose();
    const { W, H } = hf;
    const base = info.height.min - BOARD_DEPTH;
    const top = info.height.max + FRAME_RISE;

    // 1. 土层剖面：沿四条边从地表垂到底面，按高度分层上色
    const strata = ["#3b2c1f", "#5a4330", "#7a6247", "#8f7a5c", "#6e6253", "#5b5248"];
    const wallGeo = (pts: [number, number][]) => {
      const rows = strata.length + 1;
      const pos: number[] = [], col: number[] = [], idx: number[] = [];
      const c = new THREE.Color();
      pts.forEach(([x, y], i) => {
        const h = hf.meshHeight(x, y);
        for (let r = 0; r < rows; r++) {
          const t = r / (rows - 1);
          // 表土层薄，下层厚
          const yy = h - (h - base) * Math.pow(t, 1.6);
          pos.push(x, yy, y);
          c.set(strata[Math.min(r, strata.length - 1)]).convertSRGBToLinear();
          col.push(c.r, c.g, c.b);
          if (i > 0 && r > 0) {
            const a = (i - 1) * rows + r - 1, b = i * rows + r - 1;
            idx.push(a, b, a + 1, b, b + 1, a + 1);
          }
        }
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      return g;
    };
    const edge = (n: number, f: (t: number) => [number, number]) => Array.from({ length: n + 1 }, (_, i) => f(i / n));
    const n = Math.round(Math.max(W, H) / hf.meshStep);
    const wallMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, side: THREE.DoubleSide });
    for (const pts of [
      edge(n, (t) => [t * W, 0]), edge(n, (t) => [t * W, H]),
      edge(n, (t) => [0, t * H]), edge(n, (t) => [W, t * H]),
    ]) this.group.add(new THREE.Mesh(wallGeo(pts), wallMat));

    // 2. 木框：四条带木纹的盒子，顶面刻坐标
    const woodSide = woodTexture("#3c2e24", "#694832");
    this.textures.push(woodSide);
    const sideMat = new THREE.MeshStandardMaterial({ map: woodSide, roughness: 0.6 });
    const cols = Array.from({ length: Math.ceil(W / GRID_STEP) }, (_, i) => String.fromCharCode(65 + i));
    const rows = Array.from({ length: Math.ceil(H / GRID_STEP) }, (_, i) => String(i + 1));
    const fh = top - base + 8;
    const bar = (x0: number, z0: number, x1: number, z1: number, topTex: THREE.Texture, rotTop: boolean) => {
      const g = new THREE.BoxGeometry(x1 - x0, fh, z1 - z0);
      if (rotTop) {
        // 竖向的边：把顶面 UV 转 90°，文字沿框方向排列
        const uv = g.getAttribute("uv") as THREE.BufferAttribute;
        for (let i = 8; i < 12; i++) uv.setXY(i, uv.getY(i), 1 - uv.getX(i));
      }
      const topMat = new THREE.MeshStandardMaterial({ map: topTex, roughness: 0.55 });
      const mats = [sideMat, sideMat, topMat, sideMat, sideMat, sideMat];
      const m = new THREE.Mesh(g, mats);
      m.position.set((x0 + x1) / 2, base - 8 + fh / 2, (z0 + z1) / 2);
      // 木框比地形高，投影会在地图边缘压出一条暗带，所以只接收不投射
      m.receiveShadow = true;
      this.group.add(m);
    };
    const F = FRAME_W;
    const tTop = frameTopTexture(W + 2 * F, cols, F + GRID_STEP / 2, false, true);
    const tBottom = frameTopTexture(W + 2 * F, cols, F + GRID_STEP / 2, true, true);
    // 竖边顶面的 UV 转了 90°，贴图上从左到右对应地图从南到北，所以行号倒序写（第 1 行在北，和状态栏一致）
    const tLeft = frameTopTexture(H, [...rows].reverse(), GRID_STEP / 2, false, false);
    const tRight = frameTopTexture(H, [...rows].reverse(), GRID_STEP / 2, true, false);
    this.textures.push(tTop, tBottom, tLeft, tRight);
    bar(-F, -F, W + F, 0, tTop, false);
    bar(-F, H, W + F, H + F, tBottom, false);
    bar(-F, 0, 0, H, tLeft, true);
    bar(W, 0, W + F, H, tRight, true);

    // 3. 作战桌
    const tableTex = woodTexture("#342a24", "#503e32");
    tableTex.wrapS = tableTex.wrapT = THREE.RepeatWrapping;
    const S = Math.max(W, H) * 7;
    tableTex.repeat.set(S / 3000, S / 3000);
    this.textures.push(tableTex);
    const table = new THREE.Mesh(new THREE.PlaneGeometry(S, S).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ map: tableTex, roughness: 0.7, metalness: 0 }));
    table.position.set(W / 2, base - 8, H / 2);
    table.receiveShadow = true;
    this.group.add(table);

    // 4. 桌上的文件和指北针（贴着桌面，略微抬高避免闪烁）
    const deco = (tex: THREE.Texture, w: number, h: number, x: number, z: number, rot: number, lift: number, transparent = false) => {
      this.textures.push(tex);
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ map: tex, roughness: 0.9, transparent, depthWrite: !transparent }));
      m.rotation.y = rot;
      m.position.set(x, base - 8 + lift, z);
      m.receiveShadow = true;
      this.group.add(m);
    };
    const P = Math.max(W, H) * 0.3;
    deco(paperTexture("作战命令", [`地域：${info.nameZh}`, info.name, `图幅 ${cols[0]}1–${cols[cols.length - 1]}${rows.length}`, "发起时刻：H 时"], "绝密", -0.2),
      P * 0.75, P, W + F + P * 0.6, H * 0.25, -0.12, 2);
    deco(paperTexture("敌情通报", ["敌主力动向不明", "注意制高点与林缘", "侦察分队前出"], "机密", 0.15),
      P * 0.75, P, W + F + P * 0.75, H * 0.62, 0.2, 3);
    deco(paperTexture("火力计划", ["炮兵阵地待定", "对空警戒：全程", "通信：按规定频率"]),
      P * 0.75, P, -F - P * 0.6, H * 0.4, 0.1, 2);
    deco(compassTexture(), P * 0.9, P * 0.9, -F - P * 0.65, -F - P * 0.3, 0, 1.5, true);

    this.tableY = base - 8;
    this.setExag(exag);
    this.placeProps(W, H);
  }

  private async placeProps(W: number, H: number) {
    const seq = ++this.buildSeq;
    const idx = await loadIndex();
    const k = Math.max(W, H) / BOARD_REAL; // 每米多少地图单位
    for (const p of PROPS) {
      const info = idx[p.key];
      if (!info) continue;
      template(p.key).then((t) => {
        if (!t || seq !== this.buildSeq) return;
        const o = t.clone();
        const [sx, sy, sz] = info.size;
        const s = (p.len * k) / Math.max(sx, sy, sz);
        const holder = new THREE.Group();
        if (p.flat) {
          // 放倒：绕 X 转 -90°，原来的高度方向变成水平，抬起半个厚度让底面贴桌
          o.rotation.x = -Math.PI / 2;
          o.position.y = (sz / 2) * s;
        }
        o.scale.setScalar(s);
        holder.add(o);
        holder.rotation.y = p.rot;
        holder.position.set(p.at[0] * W, 0, p.at[1] * H);
        this.props.add(holder);
      });
    }
  }

  setExag(v: number) {
    this.group.scale.y = v;
    this.props.position.y = this.tableY * v;
  }
}
