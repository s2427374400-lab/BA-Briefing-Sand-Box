import { assetUrl } from "./assets";
import { formatDist, type Overlay } from "./overlay";
import { estimateRoute, gameSpeed, routeTime, setRoadMode, type Point, type RoadMode, type RoutePlan } from "./route";
import { makeGrid, snapPoint, type MoveMode, type NavGrid, type NavInit, type PathReply, type PathRequest, type PathResult } from "./navigation";
import type { Mark, MarkColor, Store } from "./store";
import { loadUnits, resolveUnit, unitDef, type UnitDef } from "./units";
import type { View } from "./view";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

interface Leg {
  mode: RoadMode;
  move?: PathResult;
  fast?: PathResult;
  speedKey?: string;
}

export class RouteUI {
  onChange?: () => void;
  private panel = $("routeOpts");
  private vehicle = $<HTMLSelectElement>("routeVehicle");
  private road = $<HTMLInputElement>("routeRoad");
  private off = $<HTMLInputElement>("routeOff");
  private graphMode = $<HTMLInputElement>("routeGraph");
  private graphFailed = false;
  private buttons = $("routeModes").querySelectorAll<HTMLButtonElement>("button");
  private pts: Point[] = [];
  private legs: Leg[] = [];
  private mode: MoveMode = "move";
  private selected?: UnitDef;
  private grid?: NavGrid;
  private worker?: Worker;
  private serial = 0;
  private busy = false;
  private notice = "";
  private saveWhenReady = false;

  constructor(private view: View, private overlay: Overlay, private store: Store,
    private base: () => { map: string; color: MarkColor; by: string }, private exit: () => void) {
    this.graphMode.checked = true;
    this.graphMode.onchange = () => {
      this.stopWorker();
      this.legs = this.legs.map(({mode}) => ({mode}));
      this.notice = "";
      this.overlay.setDraft(null);
      this.graphMode.blur();
      this.render();
    };
    $("routeClose").onclick = exit;
    $("routeSave").onclick = () => this.save();
    $("routeUndo").onclick = () => this.back();
    for (const btn of this.buttons) btn.onclick = () => {
      this.mode = btn.dataset.move as MoveMode;
      this.saveWhenReady = false;
      btn.blur();
      this.render();
    };
    this.vehicle.onchange = () => {
      if (this.preset) this.fill(this.preset);
      this.vehicle.blur();
      this.saveWhenReady = false;
      this.render();
    };
    for (const input of [this.road, this.off]) {
      input.oninput = () => {
        this.vehicle.value = "";
        this.saveWhenReady = false;
        this.render();
      };
      input.onkeydown = e => {
        if (e.key === "Enter") this.save();
        if (e.key === "Escape") this.exit();
      };
    }
  }

  async init() {
    const units = (await loadUnits()).filter(mobile).sort((a, b) => a.name.localeCompare(b.name));
    for (const u of units) this.vehicle.add(new Option(u.name, String(u.id)));
  }

  private get preset() {
    if (!this.vehicle.value) return undefined;
    return this.vehicle.value === "selected" ? this.selected : unitDef(Number(this.vehicle.value));
  }

  private fill(u: UnitDef) {
    this.road.value = String(u.speed[0]);
    this.off.value = String(u.speed[1]);
  }

  open(mark?: Mark) {
    this.panel.hidden = false;
    this.vehicle.querySelector('[value="selected"]')?.remove();
    this.selected = undefined;
    const u = mark?.type === "unit" && unitDef(mark.unitId);
    if (u && mobile(u) && mark.map === this.base().map) {
      this.selected = resolveUnit(u, mark.mods);
      this.vehicle.add(new Option(this.selected.name + " · 已选", "selected"), 1);
      this.vehicle.value = "selected";
      this.fill(this.selected);
      return this.add(mark.pts[0]);
    }
    this.render();
  }

  private stopWorker() {
    this.serial++;
    this.worker?.terminate();
    this.worker = undefined;
    this.graphFailed = this.busy = this.saveWhenReady = false;
  }

  close() {
    this.panel.hidden = true;
    this.stopWorker();
    this.grid = undefined;
    this.notice = "";
    this.pts = [];
    this.legs = [];
    this.onChange?.();
  }

  get last() { return this.pts.at(-1); }

  add(p: Point) {
    const data = this.view.hf?.data;
    if (!data || this.panel.hidden) return;
    this.grid ??= makeGrid(data.info.landcover, data.landcover, data.building, data.roadPatches);
    const q = snapPoint(p, this.grid);
    this.saveWhenReady = false;
    this.overlay.setPreview(null);
    if (!q) {
      this.notice = "点位不可通行，请改点附近的陆地或道路。";
      return this.render();
    }
    const a = this.last;
    if (a && Math.hypot(a[0] - q[0], a[1] - q[1]) < 0.5) return;
    this.notice = q === p ? "" : "点位在障碍内，已移到附近可通行处。";
    if (a) this.legs.push({ mode: "auto" });
    this.pts.push(q);
    this.render();
  }

  back() {
    this.pts.pop();
    this.legs.pop();
    this.saveWhenReady = false;
    this.notice = "";
    this.overlay.setPreview(null);
    this.render();
  }

  private get speed(): [number, number] {
    return [this.road.valueAsNumber, this.off.valueAsNumber];
  }

  // 十秒后的位置也取决于绝对速度，同速比换车仍须重算。
  private speedKey(speed: [number, number]) {
    return speed.map(gameSpeed).join("/");
  }

  private valid() {
    return this.road.validity.valid && this.off.validity.valid;
  }

  // 同时保留两个方案。每次只排下一段，快速连点或改车速时不会积压过期任务。
  private schedule() {
    if (this.busy || !this.valid() || !this.grid) return;
    const speed = this.speed, key = this.speedKey(speed);
    for (const mode of ["move", "fast"] as const) {
      const i = this.legs.findIndex(l => !l[mode] || (mode === "fast" && l.speedKey !== key));
      if (i < 0) continue;
      const leg = this.legs[i], id = ++this.serial;
      const fail = () => {
        if (id !== this.serial) return;
        this.busy = this.saveWhenReady = false;
        this.worker?.terminate();
        this.worker = undefined;
        this.notice = "寻路未能启动，请退出规划后重试。";
        $("routeAlert").hidden = false;
        $("routeAlert").textContent = this.notice;
      };
      try {
        if (!this.worker) {
          this.worker = new Worker(new URL("./navigation-worker.ts", import.meta.url), { type: "module" });
          const slug = this.view.hf!.data.info.slug;
          const url = new URL(assetUrl(`maps/${slug}/navigation.bin`), document.baseURI).href;
          const graphs = this.graphMode.checked ? {slug,url} : undefined;
          this.worker.postMessage({grid:this.grid, graphs} satisfies NavInit);
        }
        this.busy = true;
        this.worker.onerror = fail;
        this.worker.onmessage = ({ data }: MessageEvent<PathReply>) => {
          if (data.id !== id || this.serial !== id) return;
          if (data.failed) return fail();
          this.graphFailed = !!data.loadFailed;
          this.busy = false;
          if (this.legs[i] === leg) {
            if (!data.result) {
              this.legs.length = i;
              this.pts.length = i + 1;
              this.notice = `第 ${i + 1} 段没有连通的陆路，请重新选点。`;
              this.saveWhenReady = false;
            } else {
              leg[mode] = data.result;
              if (mode === "fast") leg.speedKey = key;
            }
          }
          this.render();
        };
        const a = this.pts[i], b = this.pts[i + 1], hf = this.view.hf!;
        const startHeight = hf.ground(...a), elevation = startHeight - hf.ground(...b);
        this.worker.postMessage({ id, mode, speed, a, b, startHeight, elevation, baseline: leg.move } satisfies PathRequest);
      } catch { fail(); }
      return;
    }
  }

  private plan(mode: MoveMode) {
    const speed = this.speed;
    const route: RoutePlan = { mode, vehicle: this.preset?.name, speed, legs: [] };
    const pts = this.pts.slice(0, 1);
    for (const leg of this.legs) {
      const result = leg[mode];
      if (!result || (mode === "fast" && leg.speedKey !== this.speedKey(speed))) break;
      pts.push(...result.path.slice(1));
      const { roadFraction, forestFraction } = result;
      route.legs.push(setRoadMode({ roadFraction, forestFraction, check: false, end: pts.length - 1 }, leg.mode));
    }
    const ready = route.legs.length === this.legs.length;
    return { pts, route, ready, totals: this.valid() ? estimateRoute(pts, route) : null };
  }

  save(): void {
    if (!this.legs.length || !this.valid()) return;
    const { pts, route, ready } = this.plan(this.mode);
    if (!ready) {
      this.saveWhenReady = true;
      return this.render();
    }
    this.store.add({ ...this.base(), type: "arrow", pts, route });
    this.exit();
  }

  render(): void {
    if (this.panel.hidden) return;
    this.onChange?.();
    const { pts, route, ready, totals } = this.plan(this.mode);
    if (ready && this.saveWhenReady) return this.save();
    const hasLeg = !!this.legs.length;
    for (const btn of this.buttons) {
      const mode = btn.dataset.move as MoveMode;
      const plan = mode === this.mode ? { ready, totals } : this.plan(mode);
      btn.setAttribute("aria-pressed", String(mode === this.mode));
      btn.querySelector("small")!.textContent = !hasLeg || !this.valid() ? (mode === "move" ? "少绕路" : "用时优先")
        : plan.ready && plan.totals ? "约 " + routeTime(plan.totals.seconds) : "寻路中…";
    }
    $<HTMLButtonElement>("routeUndo").disabled = !this.last;
    $<HTMLButtonElement>("routeSave").disabled = !totals || !hasLeg || !ready;
    $("routeDistance").textContent = totals && ready && hasLeg ? formatDist(totals.road + totals.off) : "总里程";
    $("routeTime").textContent = totals && ready && hasLeg ? "约 " + routeTime(totals.seconds) : "预计用时";
    $("routeSplit").textContent = !this.valid() ? "请填写 1 至 500 km/h 的速度"
      : !this.last ? "点击地图设置起点，或先选中载具再按 N"
      : !hasLeg ? "已设起点，继续点击地图添加途经点"
      : !ready ? (this.saveWhenReady ? "寻路完成后自动保存…" : `正在计算第 ${route.legs.length + 1} 段…`)
      : totals ? `公路 ${formatDist(totals.road)} · 越野 ${formatDist(totals.off)}` : "";
    const forest = $("routeForest");
    const woodedDistance = totals?.forest ?? 0;
    forest.hidden = !ready || woodedDistance < 0.25;
    forest.textContent = forest.hidden ? "" : `其中穿林 ${formatDist(woodedDistance)}，按越野半速计时`;
    const list = $("routeLegs"), scroll = list.scrollTop, previous = list.childElementCount;
    list.replaceChildren();
    totals?.stops.forEach(({ distance, seconds }, i) => {
      const row = document.createElement("div");
      const leg = this.legs[i];
      const select = document.createElement("select");
      select.setAttribute("aria-label", `第 ${i + 1} 段路况`);
      select.add(new Option(`公路 ${Math.round(leg[this.mode]!.roadFraction * 100)}%`, "auto"));
      select.add(new Option("全程公路", "road"));
      select.add(new Option("全程越野", "off"));
      const wooded = Math.round(leg[this.mode]!.forestFraction * 100);
      select.title = `自动识别的林地占比为 ${wooded}%。手动指定整段路况后不再计算林地减速。`;
      select.value = leg.mode;
      select.onchange = () => {
        leg.mode = select.value as RoadMode;
        this.render();
      };
      const index = document.createElement("b");
      index.textContent = String(i + 1);
      const length = document.createElement("span"), time = document.createElement("span");
      length.textContent = formatDist(distance);
      time.textContent = "T+" + routeTime(seconds);
      row.append(index, select, length, time);
      list.append(row);
    });
    list.scrollTop = list.childElementCount > previous ? list.scrollHeight : scroll;
    const graphWarning = this.graphFailed ? "导航图加载失败，已切回地表寻路。"
      : this.legs.some(l => l[this.mode]?.source === "fallback") ? "部分路段未能接入导航图，已用地表寻路补全。" : "";
    const warning = this.notice || graphWarning || (this.view.hf && !this.view.hf.data.roadPatches.length
      ? "未加载补充路网，部分桥梁可能无法识别。" : "");
    $("routeAlert").hidden = !warning;
    $("routeAlert").textContent = warning;
    this.overlay.setDraft(this.last ? {
      ...this.base(), id: "draft", at: 0, type: "arrow", pts, route: this.valid() ? route : undefined,
    } : null);
    this.schedule();
  }
}

function mobile(u: UnitDef) {
  return u.type === "Vehicle" && u.speed.every(v => v > 0);
}
