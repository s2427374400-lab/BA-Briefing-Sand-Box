// 移植自 BA-Briefing src/replay/models.ts：每个兵种一个低多边形程序化模型，由二到五个简单几何体拼成
// （docs/reference/replay-visuals.md#单位模型）。射弹按种类各一个模型：白色弹体，弹头或尾焰提亮。
// 模型坐标：X 向右、Y 向上、+Z 为车头/机头/弹头。地面单位底面在 y = 0；空中单位与射弹以中心为原点。
// 几何在模块内缓存，沙盘兵模、回放与图鉴共用同一份网格。
// 顶点属性 tone：正值向白色提亮（识别部件；射弹上是弹头或尾焰），负值压暗（底盘、履带），由 minis.ts 的着色器使用。

import {
  BoxGeometry,
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  ExtrudeGeometry,
  Float32BufferAttribute,
  Shape,
  Vector2,
  Vector3,
} from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

import type { UnitClass } from "./unit-class";
import type { UnitVariant } from "./unit-kinds";

/** 射弹种类：导弹有实体轨迹；其余由开火记录的射手、目标与弹药推算飞行。枪弹只画曳光，没有模型。 */
export type ProjectileKind = "missile" | "bomb" | "indirect" | "rocket" | "shell" | "bullet";
export const projectileKinds: ProjectileKind[] = ["missile", "bomb", "indirect", "rocket", "shell", "bullet"];
export type ModelKind = UnitClass | UnitVariant | Exclude<ProjectileKind, "bullet">;

export interface ModelSpec {
  kind: ModelKind;
  label: string;
  /** 远看时靠什么认出来。 */
  cue: string;
  /** 组成模型的几何体，按绘制顺序。 */
  parts: string[];
  airborne: boolean;
  /** 默认视距下，模型最长边在屏幕上的像素长度（Briefing 视角用；fusion 兵模按 miniScale 定尺）。 */
  screenPx: number;
  /** 拉近后模型最长边不小于的世界尺寸（游戏坐标单位，接近实物大小）。 */
  minWorld: number;
}

export const modelSpecs: Record<ModelKind, ModelSpec> = {
  recon: { kind: "recon", label: "侦察", cue: "低矮轻车上立一根桅杆，顶端是一对亮色镜筒", parts: ["楔形车体", "桅杆", "双目镜筒"], airborne: false, screenPx: 20, minWorld: 6 },
  infantry: { kind: "infantry", label: "步兵", cue: "三枚菱形人偶呈三角队形，没有车体", parts: ["领队人偶", "左翼人偶", "右翼人偶"], airborne: false, screenPx: 16, minWorld: 5 },
  tank: { kind: "tank", label: "坦克", cue: "低宽车体，长炮管水平伸出车首", parts: ["车体", "六角炮塔", "长炮管"], airborne: false, screenPx: 25, minWorld: 10 },
  ifv: { kind: "ifv", label: "步战", cue: "高车体配小炮塔和短炮，炮塔侧挂亮色导弹箱", parts: ["高车体", "小炮塔", "短炮", "导弹箱"], airborne: false, screenPx: 22, minWorld: 8 },
  transport: { kind: "transport", label: "运输", cue: "前置驾驶室加一节篷布货厢，没有武器", parts: ["底盘", "驾驶室", "篷布货厢"], airborne: false, screenPx: 22, minWorld: 8 },
  supply: { kind: "supply", label: "补给", cue: "前置驾驶室，后面堆着三只亮色货箱", parts: ["底盘", "驾驶室", "下层货箱 ×2", "上层货箱"], airborne: false, screenPx: 22, minWorld: 8 },
  airDefense: { kind: "airDefense", label: "远程防空", cue: "两枚亮色导弹陡峭地斜指天空，车尾立雷达板", parts: ["车体", "转台", "双联导弹", "雷达板"], airborne: false, screenPx: 23, minWorld: 9 },
  artillery: { kind: "artillery", label: "火炮", cue: "后置大方炮塔，长炮管低角度扬起越过车首", parts: ["车体", "后置炮塔", "扬起的炮管"], airborne: false, screenPx: 26, minWorld: 11 },
  helicopter: { kind: "helicopter", label: "直升机", cue: "亮色交叉桨叶压在尖头机身上，后拖细尾梁", parts: ["机身", "尾梁与尾翼", "交叉旋翼"], airborne: true, screenPx: 27, minWorld: 16 },
  jet: { kind: "jet", label: "固定翼", cue: "后掠三角翼与尖机身组成箭头，带一片垂尾", parts: ["机身", "三角翼", "垂尾"], airborne: true, screenPx: 30, minWorld: 18 },
  atgmCarrier: { kind: "atgmCarrier", label: "反坦克车", cue: "低矮轻车顶上一根短支柱，架着一对朝前的亮色长发射筒", parts: ["轻车体", "支柱", "双联发射筒"], airborne: false, screenPx: 20, minWorld: 6.5 },
  mlrs: { kind: "mlrs", label: "火箭炮", cue: "驾驶室后方斜举一只窄长的发射箱，前端压过驾驶室，箱口一面发亮", parts: ["底盘", "驾驶室", "发射箱", "亮色箱口"], airborne: false, screenPx: 24, minWorld: 10 },
  mortar: { kind: "mortar", label: "迫击炮", cue: "方箱车体中部竖起一根粗短的亮色炮管，仰角约 60°", parts: ["车体", "炮座", "粗短炮管"], airborne: false, screenPx: 22, minWorld: 7 },
  shorad: { kind: "shorad", label: "近程防空", cue: "炮塔两侧向外伸出一对上扬的亮色发射箱，塔后立雷达板", parts: ["车体", "炮塔与横轴", "发射箱 ×2", "雷达板"], airborne: false, screenPx: 23, minWorld: 8 },
  attackHeli: { kind: "attackHeli", label: "武装直升机", cue: "窄长机身伸出一对短翼，翼下挂两只亮色武器吊舱", parts: ["窄机身", "尾梁与尾翼", "交叉旋翼", "短翼", "武器吊舱 ×2"], airborne: true, screenPx: 27, minWorld: 16 },
  bomber: { kind: "bomber", label: "轰炸机", cue: "长机身配大展弦比后掠翼，翼下四个亮色发动机短舱", parts: ["机身", "后掠翼", "发动机短舱 ×4", "垂尾"], airborne: true, screenPx: 36, minWorld: 40 },
  reconFoot: { kind: "reconFoot", label: "侦察（徒步）", cue: "两枚人偶，领队举着一对亮色镜筒", parts: ["领队人偶与镜筒", "僚员人偶"], airborne: false, screenPx: 16, minWorld: 5 },
  reconTank: { kind: "reconTank", label: "侦察（坦克）", cue: "坦克的车体与长炮管，炮塔上加一根顶着亮色镜筒的桅杆", parts: ["车体", "六角炮塔", "长炮管", "桅杆", "双目镜筒"], airborne: false, screenPx: 25, minWorld: 10 },
  reconIfv: { kind: "reconIfv", label: "侦察（步战）", cue: "步战的高车体、小炮塔和短炮，导弹箱换成顶着亮色镜筒的桅杆", parts: ["高车体", "小炮塔", "短炮", "桅杆", "双目镜筒"], airborne: false, screenPx: 22, minWorld: 8 },
  drone: { kind: "drone", label: "无人机", cue: "细长机身配一副平直的长翼和 V 形尾翼，机头下挂亮色光电球", parts: ["机身", "平直长翼", "V 形尾翼", "光电球"], airborne: true, screenPx: 27, minWorld: 14 },
  rotorDrone: { kind: "rotorDrone", label: "旋翼无人机", cue: "小机身伸出 X 形四臂，臂端是四块亮色旋翼", parts: ["机身", "X 形机臂", "旋翼 ×4", "光电球"], airborne: true, screenPx: 19, minWorld: 5 },
  other: { kind: "other", label: "其他", cue: "六角底座上悬一枚菱形，表示无法归类的单位", parts: ["六角底座", "菱形标记"], airborne: false, screenPx: 15, minWorld: 5 },
  missile: { kind: "missile", label: "导弹", cue: "细长白色弹体，四片尾翼，弹头发亮", parts: ["弹体", "发亮的弹头", "十字尾翼"], airborne: true, screenPx: 17, minWorld: 5 },
  bomb: { kind: "bomb", label: "航弹", cue: "粗短的水滴形弹体，红色弹头朝下坠落", parts: ["弹体", "发亮的弹头", "尾锥与尾翼"], airborne: true, screenPx: 14, minWorld: 3 },
  indirect: { kind: "indirect", label: "间瞄炮弹", cue: "短粗的炮弹，橙色引信头，沿高抛弧线飞行", parts: ["弹体", "发亮的引信头"], airborne: true, screenPx: 12, minWorld: 2 },
  rocket: { kind: "rocket", label: "火箭弹", cue: "细弹体拖一截橙色尾焰，直线飞行", parts: ["弹体", "弹头", "尾焰"], airborne: true, screenPx: 13, minWorld: 2.5 },
  shell: { kind: "shell", label: "炮弹", cue: "整根发亮的白色方柱，像曳光弹一样直飞", parts: ["曳光弹体"], airborne: true, screenPx: 12, minWorld: 3 },
};

// 变体排在母体旁边：图鉴、列阵对照按这个顺序
export const unitModelKinds: ModelKind[] = [
  "tank", "ifv", "atgmCarrier", "recon", "reconFoot", "reconTank", "reconIfv", "drone", "rotorDrone",
  "transport", "supply", "artillery", "mlrs", "mortar", "airDefense", "shorad",
  "infantry", "helicopter", "attackHeli", "jet", "bomber", "other",
];
export const projectileModelKinds = ["missile", "bomb", "indirect", "rocket", "shell"] as const;

// ---------------------------------------------------------------- 基本几何体

type V2 = [number, number];
interface Part { geometry: BufferGeometry; tone: number }

/** 长方体，底面在 y = 0。 */
const box = (w: number, h: number, l: number) => new BoxGeometry(w, h, l).translate(0, h / 2, 0);

/** 侧视轮廓 (z, y) 沿 X 拉伸成宽 width 的棱柱，左右居中。 */
function side(points: V2[], width: number) {
  return new ExtrudeGeometry(new Shape(points.map(([z, y]) => new Vector2(z, y))), { depth: width, bevelEnabled: false })
    .rotateY(-Math.PI / 2).translate(width / 2, 0, 0);
}

/** 俯视轮廓 (x, z) 向上拉伸 height，底面在 y = 0。 */
function plan(points: V2[], height: number) {
  return new ExtrudeGeometry(new Shape(points.map(([x, z]) => new Vector2(x, z))), { depth: height, bevelEnabled: false })
    .rotateX(Math.PI / 2).translate(0, height, 0);
}

/** 正视轮廓 (x, y) 沿 Z 拉伸 length，前后居中。 */
function front(points: V2[], length: number) {
  return new ExtrudeGeometry(new Shape(points.map(([x, y]) => new Vector2(x, y))), { depth: length, bevelEnabled: false })
    .translate(0, 0, -length / 2);
}

/** 由顶点和面拼出凸多面体；面的朝向按体心自动校正为向外。 */
function solid(vertices: [number, number, number][], faces: number[][]) {
  const v = vertices.map(([x, y, z]) => new Vector3(x, y, z));
  const center = v.reduce((sum, p) => sum.add(p), new Vector3()).divideScalar(v.length);
  const out: number[] = [];
  const ab = new Vector3(), ac = new Vector3(), n = new Vector3(), mid = new Vector3();
  for (const [a, b, c] of faces) {
    ab.subVectors(v[b], v[a]); ac.subVectors(v[c], v[a]); n.crossVectors(ab, ac);
    mid.copy(v[a]).add(v[b]).add(v[c]).divideScalar(3).sub(center);
    const order = n.dot(mid) >= 0 ? [a, b, c] : [a, c, b];
    for (const i of order) out.push(v[i].x, v[i].y, v[i].z);
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(out, 3));
  return g;
}

/** 菱形长体：机身、弹体。原点在中心，front/back 为 +Z/−Z 端点。 */
function lozenge(w: number, h: number, frontZ: number, backZ: number) {
  return solid(
    [[0, 0, frontZ], [0, 0, backZ], [-w / 2, 0, 0], [w / 2, 0, 0], [0, h / 2, 0], [0, -h / 2, 0]],
    [[0, 3, 4], [0, 4, 2], [0, 2, 5], [0, 5, 3], [1, 4, 3], [1, 2, 4], [1, 5, 2], [1, 3, 5]],
  );
}

/** 直立菱形人偶：底尖、腰部四点、顶尖。 */
function pawn(height: number, radius: number) {
  const waist = height * 0.56;
  return solid(
    [[0, 0, 0], [0, height, 0], [radius, waist, 0], [0, waist, radius], [-radius, waist, 0], [0, waist, -radius]],
    [[0, 2, 3], [0, 3, 4], [0, 4, 5], [0, 5, 2], [1, 2, 3], [1, 3, 4], [1, 4, 5], [1, 5, 2]],
  );
}

/** 方截面导弹：弹体加四棱锥弹头，沿 +Z，从 z = 0 起。 */
function missile(width: number, length: number, tip: number) {
  const body = box(width, width, length).translate(0, -width / 2, length / 2);
  const head = new ConeGeometry(width / Math.SQRT2, tip, 4).rotateY(Math.PI / 4).rotateX(Math.PI / 2).translate(0, 0, length + tip / 2);
  return mergeGeometries([flat(body), flat(head)]);
}

function flat(g: BufferGeometry) {
  const out = g.index ? g.toNonIndexed() : g;
  for (const name of Object.keys(out.attributes)) if (name !== "position") out.deleteAttribute(name);
  return out;
}

/** tone：正值向白色提亮（识别部件；射弹上是弹头或尾焰），负值压暗（底盘、履带）。 */
const p = (geometry: BufferGeometry, tone = 0): Part => ({ geometry, tone });

/** 沿 +Z 的圆柱段，从 z0 到 z1。 */
const tube = (r: number, z0: number, z1: number, sides = 6) =>
  flat(new CylinderGeometry(r, r, z1 - z0, sides).rotateX(Math.PI / 2).translate(0, 0, (z0 + z1) / 2));
/** 沿 +Z 的锥，底面在 z0，尖在 z1（z1 < z0 时朝后）。 */
const cone = (r: number, z0: number, z1: number, sides = 6) =>
  flat(new ConeGeometry(r, Math.abs(z1 - z0), sides).rotateX(z1 > z0 ? Math.PI / 2 : -Math.PI / 2).translate(0, 0, (z0 + z1) / 2));
/** 十字尾翼：两片薄板，中心在 z。 */
const fins = (span: number, chord: number, z: number) =>
  mergeGeometries([0, Math.PI / 2].map(a => flat(new BoxGeometry(span, 0.012, chord).rotateZ(a).translate(0, 0, z))));

// ---------------------------------------------------------------- 各兵种

const truckChassis = () => p(box(0.42, 0.12, 1.0), -0.35);
const truckCab = () => p(side([[0.16, 0.12], [0.5, 0.12], [0.5, 0.26], [0.42, 0.36], [0.16, 0.36]], 0.44));

/** 侦察类的识别部件：一根桅杆，顶端横杆上一对亮色镜筒。base 为桅杆底面高度。 */
function periscope(x: number, base: number, z: number, height: number): Part[] {
  const top = base + height;
  const lenses = mergeGeometries([0.07, -0.07].map(dx => flat(new CylinderGeometry(0.065, 0.065, 0.16, 6).rotateX(Math.PI / 2).translate(x + dx, top + 0.04, z + 0.05))));
  return [
    p(box(0.06, height, 0.06).translate(x, base, z), -0.1),
    p(mergeGeometries([lenses, flat(box(0.2, 0.06, 0.07).translate(x, top + 0.01, z))]), 0.6),
  ];
}

const tankParts = () => [
  p(side([[-0.5, 0], [0.42, 0], [0.52, 0.12], [0.4, 0.19], [-0.5, 0.19]], 0.62)),
  p(plan([[-0.2, -0.2], [0.2, -0.2], [0.24, 0], [0.15, 0.18], [-0.15, 0.18], [-0.24, 0]], 0.14).translate(0, 0.19, -0.06), 0.08),
  p(box(0.055, 0.055, 0.62).translate(0, 0.225, 0.41), 0.12),
];
const ifvParts = () => [
  p(side([[-0.46, 0], [0.34, 0], [0.48, 0.12], [0.3, 0.28], [-0.46, 0.28]], 0.56)),
  p(box(0.26, 0.1, 0.26).translate(-0.03, 0.28, -0.02), 0.08),
  p(box(0.04, 0.04, 0.34).translate(-0.03, 0.31, 0.28), 0.1),
];

function partsOf(kind: ModelKind): Part[] {
  switch (kind) {
    case "tank":
      return tankParts();
    case "reconTank":
      // 桅杆立在炮塔后部偏右，俯视时不挡炮管
      return [...tankParts(), ...periscope(0.1, 0.33, -0.18, 0.24)];
    case "ifv":
      return [...ifvParts(), p(box(0.07, 0.08, 0.22).translate(0.15, 0.29, -0.03), 0.45)];
    case "reconIfv":
      return [...ifvParts(), ...periscope(0.15, 0.28, -0.12, 0.26)];
    case "transport":
      return [
        truckChassis(),
        truckCab(),
        p(front([[-0.25, 0.12], [0.25, 0.12], [0.25, 0.33], [0.16, 0.42], [-0.16, 0.42], [-0.25, 0.33]], 0.6).translate(0, 0, -0.17), 0.12),
      ];
    case "supply":
      return [
        truckChassis(),
        truckCab(),
        p(box(0.44, 0.18, 0.29).translate(0, 0.12, -0.32), 0.38),
        p(box(0.44, 0.18, 0.29).translate(0, 0.12, -0.01), 0.38),
        p(box(0.38, 0.16, 0.3).rotateY(0.2).translate(0, 0.3, -0.17), 0.5),
      ];
    case "airDefense": {
      const pair = mergeGeometries([0.09, -0.09].map(x => missile(0.07, 0.46, 0.11).rotateX(-0.84).translate(x, 0.3, -0.24)));
      return [
        p(side([[-0.48, 0], [0.4, 0], [0.5, 0.11], [0.38, 0.19], [-0.48, 0.19]], 0.58)),
        p(box(0.36, 0.08, 0.36).translate(0, 0.19, -0.12)),
        p(pair, 0.55),
        p(box(0.26, 0.17, 0.03).rotateX(-0.26).translate(0, 0.19, -0.42), 0.2),
      ];
    }
    case "artillery": {
      const barrel = mergeGeometries([
        flat(box(0.07, 0.07, 0.82).translate(0, -0.035, 0.41)),
        flat(box(0.11, 0.11, 0.07).translate(0, -0.055, 0.8)),
      ]);
      return [
        p(side([[-0.5, 0], [0.4, 0], [0.5, 0.11], [0.38, 0.19], [-0.5, 0.19]], 0.62)),
        p(box(0.52, 0.22, 0.5).translate(0, 0.19, -0.2), 0.06),
        p(barrel.rotateX(-0.38).translate(0, 0.32, 0.03), 0.18),
      ];
    }
    case "atgmCarrier": {
      // 发射筒长而水平、居中前伸，和侦察车桅杆顶上的小镜筒、步战炮塔侧面的短导弹箱分开
      const tubes = mergeGeometries([0.055, -0.055].map(x => flat(box(0.075, 0.075, 0.5).translate(x, -0.0375, 0))));
      return [
        p(side([[-0.44, 0], [0.34, 0], [0.48, 0.1], [0.3, 0.21], [-0.44, 0.21]], 0.5)),
        p(box(0.07, 0.17, 0.07).translate(0, 0.21, -0.18), -0.1),
        p(tubes.rotateX(-0.1).translate(0, 0.42, -0.05), 0.55),
      ];
    }
    case "mlrs": {
      // 发射箱比底盘窄，以车尾为轴扬起约 31°，前端压过驾驶室后部：和补给车满宽、平放的货箱分开。
      // 箱口面朝前上方，斜视时最亮
      const raise = (g: BufferGeometry) => g.rotateX(-0.55).translate(0, 0.14, -0.44);
      return [
        truckChassis(),
        truckCab(),
        p(raise(box(0.3, 0.18, 0.74).translate(0, 0, 0.37)), 0.22),
        p(raise(box(0.34, 0.22, 0.035).translate(0, -0.02, 0.7575)), 0.72),
      ];
    }
    case "mortar":
      return [
        p(side([[-0.46, 0], [0.36, 0], [0.48, 0.11], [0.34, 0.25], [-0.46, 0.25]], 0.54)),
        p(box(0.3, 0.06, 0.3).translate(0, 0.25, -0.1), 0.06),
        p(tube(0.07, 0, 0.44).rotateX(-1.08).translate(0, 0.29, -0.16), 0.5),
      ];
    case "shorad": {
      // 发射箱装在穿过炮塔的横轴两端，伸到车体外侧：俯视时是一对“耳朵”，和远程防空并排斜立的两枚导弹分开
      const pods = mergeGeometries([0.27, -0.27].map(x => flat(box(0.09, 0.13, 0.26).translate(0, -0.065, 0).rotateX(-0.42).translate(x, 0.29, -0.04))));
      return [
        p(side([[-0.48, 0], [0.4, 0], [0.5, 0.11], [0.38, 0.2], [-0.48, 0.2]], 0.58)),
        p(mergeGeometries([flat(box(0.3, 0.14, 0.3).translate(0, 0.2, -0.06)), flat(box(0.5, 0.04, 0.05).translate(0, 0.27, -0.04))]), 0.04),
        p(pods, 0.55),
        p(box(0.24, 0.12, 0.025).rotateX(-0.3).translate(0, 0.34, -0.2)),
      ];
    }
    case "recon":
      return [p(side([[-0.42, 0], [0.32, 0], [0.46, 0.1], [0.26, 0.2], [-0.42, 0.2]], 0.46)), ...periscope(0, 0.2, -0.2, 0.42)];
    case "infantry":
      return [p(figure(0, 0.16, 1.1), 0.12), p(figure(-0.17, -0.12, 1)), p(figure(0.17, -0.12, 1))];
    case "reconFoot": {
      const lenses = mergeGeometries([0.045, -0.045].map(x => flat(new CylinderGeometry(0.04, 0.04, 0.11, 6).rotateX(Math.PI / 2).translate(x, 0.44, 0.13))));
      return [
        p(mergeGeometries([figure(0, 0.06, 1.15), lenses]), 0.15),
        p(figure(0.2, -0.16, 0.95)),
      ];
    }
    case "helicopter": {
      // 旋翼画成交叉的两片桨叶，与应用里的直升机图标一致；圆环会和选中圈、圆形目标区混淆
      const rotor = mergeGeometries([Math.PI / 4, -Math.PI / 4].map(a => flat(box(1.04, 0.022, 0.085).rotateY(a).translate(0, 0.15, -0.02))));
      return [
        p(lozenge(0.3, 0.26, 0.42, -0.24)),
        p(mergeGeometries([flat(box(0.07, 0.07, 0.48).translate(0, -0.025, -0.44)), flat(box(0.03, 0.16, 0.11).translate(0, -0.01, -0.64))]), -0.05),
        p(mergeGeometries([rotor, flat(box(0.09, 0.05, 0.09).translate(0, 0.12, -0.02))]), 0.24),
      ];
    }
    case "attackHeli": {
      // 识别部件是短翼下的吊舱，旋翼不再提亮；机身比直升机窄一半
      const rotor = mergeGeometries([Math.PI / 4, -Math.PI / 4].map(a => flat(box(1.0, 0.02, 0.08).rotateY(a).translate(0, 0.12, -0.02))));
      const pods = mergeGeometries([0.23, -0.23].map(x => flat(box(0.075, 0.075, 0.22).translate(x, -0.13, 0.02))));
      return [
        p(lozenge(0.16, 0.24, 0.46, -0.22)),
        p(side([[-0.18, -0.05], [-0.62, -0.01], [-0.68, 0.14], [-0.6, 0.14], [-0.57, 0.03], [-0.18, 0.03]], 0.05), -0.05),
        p(rotor, 0.08),
        p(box(0.52, 0.025, 0.1).translate(0, -0.05, 0.01)),
        p(pods, 0.55),
      ];
    }
    case "bomber": {
      // 后掠翼前缘 z = 0.16 − 0.58·|x|；短舱挂在 |x| = 0.2、0.4 处的前缘下方
      const nacelles = mergeGeometries([0.2, 0.4, -0.2, -0.4].map(x =>
        flat(box(0.055, 0.05, 0.17).translate(x, -0.07, 0.16 - 0.58 * Math.abs(x) - 0.03))));
      return [
        p(lozenge(0.12, 0.12, 0.62, -0.6)),
        p(plan([[0, 0.16], [0.62, -0.2], [0.6, -0.28], [0, -0.06], [-0.6, -0.28], [-0.62, -0.2]], 0.022).translate(0, -0.02, 0), 0.06),
        p(nacelles, 0.5),
        p(side([[-0.6, 0], [-0.4, 0], [-0.5, 0.2], [-0.6, 0.2]], 0.02)),
      ];
    }
    case "jet":
      return [
        p(lozenge(0.13, 0.11, 0.62, -0.5)),
        p(plan([[0, 0.26], [0.5, -0.22], [0.44, -0.3], [0, -0.2], [-0.44, -0.3], [-0.5, -0.22]], 0.025).translate(0, -0.02, 0), 0.08),
        p(side([[-0.5, 0], [-0.28, 0], [-0.42, 0.22], [-0.52, 0.22]], 0.022).translate(0, 0.03, 0), 0.22),
      ];
    case "drone": {
      // 平直的大展弦比机翼与 V 形尾翼：和固定翼的后掠三角翼一眼分开
      const tail = mergeGeometries([0.62, Math.PI - 0.62].map(a => flat(box(0.22, 0.014, 0.1).translate(0.11, 0, 0).rotateZ(a).translate(0, 0.01, -0.42))));
      return [
        p(lozenge(0.1, 0.1, 0.4, -0.48)),
        p(plan([[0, 0.12], [0.62, 0.05], [0.62, 0], [0, -0.06], [-0.62, 0], [-0.62, 0.05]], 0.02).translate(0, 0, 0.04), 0.08),
        p(tail, 0.1),
        p(lozenge(0.1, 0.1, 0.05, -0.05).translate(0, -0.06, 0.28), 0.7),
      ];
    }
    case "rotorDrone": {
      const arms = mergeGeometries([Math.PI / 4, -Math.PI / 4].map(a => flat(box(0.86, 0.03, 0.05).rotateY(a))));
      const rotors = mergeGeometries([[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([sx, sz]) =>
        flat(box(0.2, 0.016, 0.2).rotateY(Math.PI / 4).translate(sx * 0.3, 0.035, sz * 0.3))));
      return [
        p(box(0.2, 0.09, 0.28).translate(0, -0.04, 0)),
        p(arms, -0.05),
        p(rotors, 0.5),
        p(lozenge(0.08, 0.08, 0.04, -0.04).translate(0, -0.08, 0.12), 0.7),
      ];
    }
    case "other":
      return [
        p(new CylinderGeometry(0.24, 0.24, 0.09, 6).translate(0, 0.045, 0), -0.12),
        p(lozenge(0.2, 0.28, 0.1, -0.1).translate(0, 0.27, 0), 0.4),
      ];
    case "missile":
      return [
        p(tube(0.05, -0.5, 0.36)),
        p(cone(0.05, 0.36, 0.6), 1),
        p(fins(0.24, 0.12, -0.42)),
      ];
    case "bomb":
      return [
        p(tube(0.11, -0.16, 0.2, 8)),
        p(cone(0.11, 0.2, 0.36, 8), 1),
        p(mergeGeometries([cone(0.11, -0.16, -0.36, 8), fins(0.3, 0.1, -0.33)])),
      ];
    case "indirect":
      return [
        p(tube(0.085, -0.22, 0.1, 8)),
        p(cone(0.085, 0.1, 0.3, 8), 1),
      ];
    case "rocket":
      return [
        p(tube(0.045, -0.3, 0.26)),
        p(cone(0.045, 0.26, 0.36)),
        p(cone(0.07, -0.3, -0.58), 1),
      ];
    case "shell":
      return [p(flat(new BoxGeometry(0.11, 0.11, 0.9)), 1)];
  }
}

/** 一枚人偶加头部，s 为缩放。 */
function figure(x: number, z: number, s: number) {
  return mergeGeometries([
    flat(pawn(0.32 * s, 0.075 * s)),
    flat(pawn(0.1 * s, 0.05 * s).translate(0, 0.34 * s, 0)),
  ]).translate(x, 0, z);
}

// ---------------------------------------------------------------- 合并与缓存

/**
 * 轮廓方向：同一位置各面法线的合成方向，长度按“每个面都恰好外推 1”放大（尖角处封顶）。
 * 着色器沿这个方向按屏幕像素外推背面，得到不随缩放变粗变细的描边（驻守建筑的描边用它）。
 */
export function edgeDirections(g: BufferGeometry) {
  const pos = g.getAttribute("position"), nor = g.getAttribute("normal");
  const key = (i: number) => `${pos.getX(i).toFixed(4)},${pos.getY(i).toFixed(4)},${pos.getZ(i).toFixed(4)}`;
  const groups = new Map<string, Vector3[]>();
  for (let i = 0; i < pos.count; i++) {
    const n = new Vector3(nor.getX(i), nor.getY(i), nor.getZ(i));
    const list = groups.get(key(i)) ?? [];
    if (!list.some(m => m.dot(n) > 0.999)) list.push(n);
    groups.set(key(i), list);
  }
  const dirs = new Map<string, Vector3>();
  for (const [k, normals] of groups) {
    const d = normals.reduce((s, n) => s.add(n), new Vector3()).normalize();
    const reach = Math.min(...normals.map(n => n.dot(d)));
    dirs.set(k, d.multiplyScalar(1 / Math.max(reach, 0.4)));
  }
  const out = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) dirs.get(key(i))!.toArray(out, i * 3);
  return new Float32BufferAttribute(out, 3);
}

function finish(part: Part) {
  const g = flat(part.geometry);
  g.computeVertexNormals();
  g.setAttribute("tone", new Float32BufferAttribute(new Float32Array(g.getAttribute("position").count).fill(part.tone), 1));
  return g;
}

export interface UnitModel {
  spec: ModelSpec;
  geometry: BufferGeometry;
  triangles: number;
  /** 俯视下最长边（模型单位），用于换算屏幕尺寸。 */
  extent: number;
  /** 包围球半径（模型单位），用于选中圈和点选。 */
  radius: number;
}

const cache = new Map<ModelKind, UnitModel>();

export function unitModel(kind: ModelKind): UnitModel {
  let model = cache.get(kind);
  if (model) return model;
  const geometry = mergeGeometries(partsOf(kind).map(finish));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  const size = geometry.boundingBox!.getSize(new Vector3());
  model = {
    spec: modelSpecs[kind],
    geometry,
    triangles: geometry.getAttribute("position").count / 3,
    extent: Math.max(size.x, size.z),
    radius: geometry.boundingSphere!.radius,
  };
  cache.set(kind, model);
  return model;
}

/** 世界坐标下模型的缩放：按屏幕像素换算，拉近到接近实物大小后不再缩小（Briefing 视角用；fusion 用 miniScale 定尺）。 */
export function modelScale(model: UnitModel, worldPerPixel: number, density = 1) {
  return Math.max(model.spec.screenPx * density * worldPerPixel, model.spec.minWorld) / model.extent;
}
