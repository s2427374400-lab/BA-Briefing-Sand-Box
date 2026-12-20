// 绘图工具与指针交互。
import { DEFAULT_SMOKE_R, DEFAULT_SUPPLY_R, pathLength, smokePuffs, UI_SCALE, type Overlay } from "./overlay";
import { getEffectColor } from "./replay-colors";
import { markColorHex, type Mark, type MarkColor, type Store } from "./store";
import type { View } from "./view";

export type Tool = "pan" | "pen" | "arrow" | "area" | "ring" | "mark" | "unit" | "smoke" | "supply" | "demolish" | "measure" | "route" | "eraser";

export type ToolGroup = "nav" | "tactical" | "draw";

export const TOOLS: { id: Tool; name: string; hint: string; key: string; group: ToolGroup }[] = [
  { id: "pan", name: "平移", hint: "拖动或 WASD 移动地图 · 点选单位查看射程与视野", key: "V", group: "nav" },
  { id: "unit", name: "单位", hint: "点选单位后点击地图放置（步兵自动进楼/进残骸）", key: "U", group: "tactical" },
  { id: "smoke", name: "烟幕", hint: "点击放单团烟幕 · 拖动拉连续烟墙", key: "K", group: "tactical" },
  { id: "supply", name: "补给", hint: "点击放置显式补给点（含 100 m 界面补给圈，双击改名）", key: "G", group: "tactical" },
  { id: "demolish", name: "拆楼", hint: "点击建筑摧毁成真实残骸或再次点击复原", key: "B", group: "tactical" },
  { id: "measure", name: "测距与通视", hint: "拖拽测距、查看穿林和通视，选弹种可估算飞行时间", key: "L", group: "tactical" },
  { id: "route", name: "机动规划", hint: "逐点点击或 Shift 连点 · 退格撤点 · 回车保存", key: "N", group: "tactical" },
  { id: "arrow", name: "箭头", hint: "拖拽绘制进攻/机动路线箭头", key: "Q", group: "draw" },
  { id: "pen", name: "画笔", hint: "自由绘制战线与手绘标注", key: "P", group: "draw" },
  { id: "area", name: "区域", hint: "拖拽绘制圆形控制/火力覆盖区", key: "C", group: "draw" },
  { id: "ring", name: "射程圈", hint: "输入半径后点击放置 · 可擦圆心或圆周", key: "R", group: "draw" },
  { id: "mark", name: "标记", hint: "点击地图放置文字坐标标记", key: "M", group: "draw" },
  { id: "eraser", name: "橡皮", hint: "点击或拖过标注/单位/烟幕/补给/废墟删除", key: "E", group: "draw" },
];

type P = [number, number];

/** Douglas–Peucker 折线简化 */
export function simplify(pts: P[], tol: number): P[] {
  if (pts.length <= 2) return pts;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  let idx = -1, max = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = segDist(pts[i], a, b);
    if (d > max) (max = d), (idx = i);
  }
  if (max <= tol) return [a, b];
  return [...simplify(pts.slice(0, idx + 1), tol).slice(0, -1), ...simplify(pts.slice(idx), tol)];
}

function segDist(p: P, a: P, b: P): number {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t);
}

export interface ToolHost {
  map(): string;
  author(): string;
  routePoint(p: P): void;
  hover(p: P | null): void;
  askLabel(sx: number, sy: number, initial: string): Promise<string | null>;
  /** 单位工具当前要放置的单位 id */
  pendingUnit(): number | null;
  /** 放置单位前吸附（步兵进楼），保证撤销是单步操作 */
  snapUnit(uid: number, p: P): { p: P; roof?: number };
  /** 放置单位后回调：keep = 按住 Alt 临时连放 */
  placedUnit(id: string, keep: boolean): void;
  /** 放置射程圈 / 标记等一次性标注后回调 */
  afterPlace(keep: boolean): void;
  /** 短按右键取消当前放置或退回平移 */
  rightCancel(): void;
  /** 拆楼工具悬停高亮目标建筑 */
  hoverDemolish(p: P | null): void;
  /** 拆楼工具点击摧毁或复原目标建筑 */
  toggleDemolish(p: P): void;
}

export class Tools {
  tool: Tool = "pan";
  color: MarkColor = "own";
  /** 射程圈预设半径（界面距离） */
  ringR = 2000;
  private drag: { pts: P[]; start: P } | null = null;
  private measure: { a: P; b: P } | null = null;
  private erasing = false;
  private shift = false;
  private rdown: [number, number] | null = null;
  private lastHover: P | null = null;

  constructor(private view: View, private overlay: Overlay, private store: Store, private host: ToolHost) {
    const c = view.canvas;
    c.addEventListener("pointerdown", (e) => this.down(e));
    c.addEventListener("pointermove", (e) => this.move(e));
    c.addEventListener("pointerup", (e) => this.up(e));
    c.addEventListener("pointercancel", () => this.cancel());
    c.addEventListener("pointerleave", () => {
      this.lastHover = null;
      this.overlay.setPreview(null);
      host.hover(null);
    });
    c.addEventListener("dblclick", (e) => this.editLabel(e));
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    addEventListener("keydown", (e) => {
      if (e.key === "Shift") this.setTempPan("shift", true);
    });
    addEventListener("keyup", (e) => {
      if (e.key === "Shift") this.setTempPan("shift", false);
    });
    addEventListener("blur", () => {
      this.shift = false;
      this.syncInput();
    });
  }

  setTool(t: Tool) {
    this.cancel();
    this.tool = t;
    if (t !== "measure") this.clearMeasure();
    this.syncInput();
  }

  /** 根据当前工具、待放单位和临时平移键同步左键行为、光标、名牌穿透与预览 */
  syncInput() {
    const hasPending = this.tool !== "unit" || this.host.pendingUnit() !== null;
    const canPan = this.tool === "pan" || this.shiftPan || !hasPending;
    this.view.setLeftPan(canPan);
    this.view.canvas.dataset.tool = canPan ? "pan" : this.tool;
    const drawing = this.tool !== "pan" && this.tool !== "eraser" && hasPending;
    document.getElementById("labels")?.classList.toggle("passthrough", drawing);
    document.getElementById("replayLabels")?.classList.toggle("passthrough", drawing);
    this.updatePreview(this.lastHover);
  }

  clearMeasure() {
    this.measure = null;
    this.overlay.setMeasure(null);
  }

  private setTempPan(which: "shift", on: boolean) {
    if (this[which] === on) return;
    this[which] = on;
    this.syncInput();
  }

  private at(e: PointerEvent | MouseEvent): P | null {
    const r = this.view.canvas.getBoundingClientRect();
    return this.view.pick(e.clientX - r.left, e.clientY - r.top);
  }

  private get shiftPan() {
    return this.shift && this.tool !== "route";
  }

  private active(e: PointerEvent) {
    return e.button === 0 && !this.shiftPan && this.tool !== "pan"
      && (this.tool !== "unit" || this.host.pendingUnit() !== null);
  }

  private draft(type: Mark["type"], pts: P[], r?: number): Mark {
    return { id: "draft", map: this.host.map(), type, color: markColorHex(this.color), pts, r, at: 0 };
  }

  private updatePreview(p: P | null) {
    if (!p || this.drag || this.erasing || this.shiftPan) {
      this.overlay.setPreview(null);
      return;
    }
    if (this.tool === "unit") {
      const uid = this.host.pendingUnit();
      if (uid === null) return this.overlay.setPreview(null);
      const q = this.host.snapUnit(uid, p);
      this.overlay.setPreview({ id: "preview", map: this.host.map(), type: "unit", color: markColorHex(this.color), pts: [q.p], unitId: uid, roof: q.roof, at: 0 });
    } else if (this.tool === "route") {
      // 只提示目标点，实际路径由后台计算，避免用直线预告一条不可走的路。
      this.overlay.setPreview(this.draft("mark", [p]));
    } else if (this.tool === "ring") {
      if (!this.ringR) return this.overlay.setPreview(null);
      this.overlay.setPreview({ id: "preview", map: this.host.map(), type: "ring", color: markColorHex(this.color), pts: [p], r: this.ringR / UI_SCALE, at: 0 });
    } else if (this.tool === "mark") {
      this.overlay.setPreview({ id: "preview", map: this.host.map(), type: "mark", color: markColorHex(this.color), pts: [p], at: 0 });
    } else if (this.tool === "smoke") {
      this.overlay.setPreview({ id: "preview", map: this.host.map(), type: "smoke", color: getEffectColor("smoke"), pts: [p], r: DEFAULT_SMOKE_R, at: 0 });
    } else if (this.tool === "supply") {
      this.overlay.setPreview({ id: "preview", map: this.host.map(), type: "supply", color: markColorHex(this.color), pts: [p], r: DEFAULT_SUPPLY_R, at: 0 });
    } else if (this.tool === "demolish") {
      this.host.hoverDemolish(p);
    } else {
      this.overlay.setPreview(null);
    }
  }

  private down(e: PointerEvent) {
    if (e.button === 2) {
      this.rdown = [e.clientX, e.clientY];
      return;
    }
    if (!this.active(e)) return;
    e.preventDefault(); // 阻止随后的 mousedown 改变焦点（标记文字框要立刻拿到焦点）
    if (this.tool === "route" || this.tool === "ring") {
      (document.activeElement as HTMLElement | null)?.blur();
    }
    const p = this.at(e);
    if (!p) return;
    switch (this.tool) {
      case "pen":
      case "arrow":
      case "area":
        this.view.canvas.setPointerCapture(e.pointerId);
        this.drag = { pts: [p], start: p };
        break;
      case "smoke":
        this.view.canvas.setPointerCapture(e.pointerId);
        this.drag = { pts: [p], start: p };
        this.overlay.setPreview(null);
        this.overlay.setDraft(this.draft("smoke", [p], DEFAULT_SMOKE_R));
        break;
      case "demolish":
        this.host.toggleDemolish(p);
        this.host.hoverDemolish(p);
        break;
      case "measure":
        this.view.canvas.setPointerCapture(e.pointerId);
        this.clearMeasure();
        this.measure = { a: p, b: p };
        this.drag = { pts: [p], start: p };
        break;
      case "eraser":
        this.view.canvas.setPointerCapture(e.pointerId);
        this.erasing = true;
        this.eraseAt(p);
        break;
      case "route":
        this.host.routePoint(round(p));
        break;
      case "ring":
        if (!this.ringR) break;
        // ringR 是界面距离，换回引擎单位存储
        this.store.add({ map: this.host.map(), type: "ring", color: markColorHex(this.color), pts: [round(p)], r: this.ringR / UI_SCALE, by: this.host.author() });
        this.host.afterPlace(e.altKey);
        break;
      case "supply":
        this.store.add({ map: this.host.map(), type: "supply", color: markColorHex(this.color), pts: [round(p)], r: DEFAULT_SUPPLY_R, by: this.host.author() });
        this.host.afterPlace(e.altKey);
        break;
      case "unit": {
        const uid = this.host.pendingUnit();
        if (uid === null) break;
        const q = this.host.snapUnit(uid, p);
        const m = this.store.add({
          map: this.host.map(), type: "unit", color: markColorHex(this.color),
          pts: [round(q.p)], unitId: uid, roof: q.roof, by: this.host.author(),
        });
        this.host.placedUnit(m.id, e.altKey);
        break;
      }
      case "mark": {
        const r = this.view.canvas.getBoundingClientRect();
        const keep = e.altKey;
        this.overlay.setPreview(null);
        this.host.askLabel(e.clientX - r.left, e.clientY - r.top, "").then((label) => {
          if (label !== null)
            this.store.add({ map: this.host.map(), type: "mark", color: markColorHex(this.color), pts: [round(p)], label: label || undefined, by: this.host.author() });
          this.host.afterPlace(keep && label !== null);
        });
        break;
      }
    }
  }

  private move(e: PointerEvent) {
    const p = this.at(e);
    this.lastHover = p;
    this.host.hover(p);
    if (!p) {
      this.overlay.setPreview(null);
      return;
    }
    if (this.erasing) return this.eraseAt(p);
    if (!this.drag) {
      this.updatePreview(p);
      return;
    }
    const d = this.drag, mpp = this.view.metersPerPixel();
    switch (this.tool) {
      case "pen":
      case "arrow": {
        const last = d.pts[d.pts.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) > 2 * mpp) d.pts.push(p);
        this.overlay.setDraft(this.draft(this.tool, d.pts));
        break;
      }
      case "area":
        this.overlay.setDraft(this.draft("area", [d.start], Math.hypot(p[0] - d.start[0], p[1] - d.start[1])));
        break;
      case "smoke": {
        const len = Math.hypot(p[0] - d.start[0], p[1] - d.start[1]);
        this.overlay.setDraft(this.draft("smoke", len > 15 ? [d.start, p] : [d.start], DEFAULT_SMOKE_R));
        break;
      }
      case "measure":
        this.measure = { a: d.start, b: p };
        this.overlay.setMeasure({ a: d.start, b: p, los: this.view.hf!.lineOfSight(d.start, p) });
        break;
    }
  }

  private up(e: PointerEvent) {
    if (e.button === 2) {
      const r = this.rdown;
      this.rdown = null;
      if (r && Math.hypot(e.clientX - r[0], e.clientY - r[1]) < 5) this.host.rightCancel();
      return;
    }
    if (this.erasing) {
      this.erasing = false;
      return;
    }
    const d = this.drag;
    if (!d || e.button !== 0) return;
    this.drag = null;
    this.overlay.setDraft(null);
    const mpp = this.view.metersPerPixel(), base = { map: this.host.map(), color: markColorHex(this.color), by: this.host.author() };
    switch (this.tool) {
      case "pen":
      case "arrow": {
        const pts = simplify(d.pts, 1.5 * mpp);
        if (pts.length >= 2 && pathLength(pts) > 6 * mpp)
          this.store.add({ ...base, type: this.tool, pts: pts.map(round) });
        break;
      }
      case "area": {
        const p = this.at(e) ?? d.start;
        const r = Math.hypot(p[0] - d.start[0], p[1] - d.start[1]);
        if (r > 6 * mpp) this.store.add({ ...base, type: "area", pts: [round(d.start)], r: Math.round(r) });
        break;
      }
      case "smoke": {
        const p = this.at(e) ?? d.start;
        const len = Math.hypot(p[0] - d.start[0], p[1] - d.start[1]);
        this.store.add({
          ...base,
          color: getEffectColor("smoke"),
          type: "smoke",
          pts: len > 15 ? [round(d.start), round(p)] : [round(d.start)],
          r: DEFAULT_SMOKE_R,
        });
        break;
      }
    }
  }

  private cancel() {
    this.drag = null;
    this.erasing = false;
    this.rdown = null;
    this.overlay.setDraft(null);
    this.overlay.setPreview(null);
  }

  /** 光标下最近的标注 */
  hit(p: P): Mark | null {
    const tol = 10 * this.view.metersPerPixel();
    let best: Mark | null = null, bestScore = Infinity;
    for (const m of this.store.forMap(this.host.map())) {
      let s = Infinity;
      const c = m.pts[0];
      const dc = Math.hypot(p[0] - c[0], p[1] - c[1]);
      if (m.type === "pen" || m.type === "arrow") {
        for (let i = 1; i < m.pts.length; i++) s = Math.min(s, segDist(p, m.pts[i - 1], m.pts[i]));
        if (m.pts.length === 1) s = dc;
      } else if (m.type === "ring") s = Math.min(dc, Math.abs(dc - (m.r ?? 0)));
      else if (m.type === "area") s = dc <= (m.r ?? 0) ? tol * 0.8 : dc - (m.r ?? 0);
      else if (m.type === "smoke") {
        for (const pf of smokePuffs(m.pts, m.r ?? DEFAULT_SMOKE_R)) {
          const dp = Math.hypot(p[0] - pf.x, p[1] - pf.y);
          s = Math.min(s, dp <= pf.r ? tol * 0.8 : dp - pf.r);
        }
      } else if (m.type === "supply") s = dc <= Math.max(tol, 24) ? dc * 0.5 : Math.abs(dc - (m.r ?? DEFAULT_SUPPLY_R));
      else if (m.type === "rubble") s = dc <= Math.max(tol, 22) ? dc * 0.5 : Infinity;
      else s = dc * 0.7;
      if (s <= tol && s <= bestScore) (best = m), (bestScore = s);
    }
    return best;
  }

  private eraseAt(p: P) {
    const m = this.hit(p);
    if (m) this.store.remove([m.id]);
  }

  private async editLabel(e: MouseEvent) {
    if (this.tool === "route") return;
    const p = this.at(e);
    if (!p) return;
    const m = this.hit(p);
    if (!m || m.type === "rubble") return;
    const r = this.view.canvas.getBoundingClientRect();
    const label = await this.host.askLabel(e.clientX - r.left, e.clientY - r.top, m.label ?? "");
    if (label !== null) this.store.update(m.id, { label: label || undefined });
  }

  /** 地图切换或视角切换后，测距线需要重画 */
  redrawMeasure() {
    if (this.measure && this.view.hf) this.overlay.setMeasure({ ...this.measure, los: this.view.hf.lineOfSight(this.measure.a, this.measure.b) });
  }
}

function round(p: P): P {
  return [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10];
}
