import "./style.css";
import { HeightField, RUBBLE_HEIGHT, type SmokePuff } from "./heightfield";
import { COVER_NAMES, loadIndex, loadMap, type MapEntry } from "./maps";
import { Scenery } from "./scenery";
import { Backdrop } from "./backdrop";
import { UnitUI } from "./unitui";
import { Minis } from "./minis";
import { parseRoomKey, Room } from "./room";
import { RoomChat } from "./chat";
import { iconMode, initIcons, setIconMode, type IconMode } from "./icons";
import { DEFAULT_SMOKE_R, formatDist, Overlay, smokePuffs, UI_SCALE } from "./overlay";
import { ReplayPlayer } from "./replay-view";
import { getEffectColor, getLocalSlotPalette, getSlotPalette, resetSlotPalette, setEffectColor, setSlotColor, setSlotPaletteOverride } from "./replay-colors";
import { COLORS, markColorHex, Store, type Mark, type MarkColor } from "./store";
import { mountColorEditor } from "./color-editor";
import { initFlight } from "./flight-ui";
import { RouteUI } from "./route-ui";
import { TOOLS, Tools, type Tool } from "./tools";
import { TOOL_ICONS } from "./ui-icons";
import type { GridCell } from "./grid";
import { GridUI } from "./grid-ui";
import { View, type Layers, type ViewMode } from "./view";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- 偏好（只是本机的便利设置，读写失败也能正常用） ----------
const PREF_KEY = "ba-sandbox:prefs";
interface Prefs {
  map?: string;
  view?: ViewMode;
  layers?: Partial<Layers> & { objectives?: boolean; trees?: boolean; shadows?: boolean; killFeed?: boolean };
  exag?: number;
  color?: MarkColor;
  ringR?: number;
  miniScale?: number;
  icons?: IconMode;
  peer?: { name: string; color: string };
}
function loadPrefs(): Prefs {
  try {
    return JSON.parse(localStorage.getItem(PREF_KEY) || "{}");
  } catch {
    return {};
  }
}
const prefs = loadPrefs();
function savePrefs(p: Partial<Prefs>) {
  Object.assign(prefs, p);
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch {
    /* 隐私模式等情况下忽略 */
  }
}

// ---------- 主体 ----------
const view = new View($("stage"));
const overlay = new Overlay(view, $("labels"));
const scenery = new Scenery(view.scene);
const backdrop = new Backdrop(view.scene);
const minis = new Minis(view);
view.onBeforeRender(() => scenery.update(view.camera.position, view.mode, view.metersPerPixel()));
const store = new Store();
minis.marks = { get: (id) => store.marks.get(id) }; // 进出房间会换文档，每次现取
overlay.unitTop = (m) => minis.topOf(m);
let maps: MapEntry[] = [];
let slug = "";
let hf: HeightField | null = null;
let loadSeq = 0;
let loadingMap: Promise<void> = Promise.resolve();
let loadingSlug = "";
let lastLoadError = "";
let readySlug = "";

const tools = new Tools(view, overlay, store, {
  map: () => slug,
  author: () => room?.name || "我",
  routePoint: p => route.add(p),
  hover: (p) => {
    grid.updatePoint(p);
    room.cursor(p);
  },
  askLabel,
  pendingUnit: () => unitUI.pendingUnit(),
  snapUnit: (uid, p) => unitUI.snapById(uid, p),
  placedUnit: (id, keep) => unitUI.placed(id, keep),
  afterPlace: (keep) => {
    if (!keep) setTool("pan");
  },
  rightCancel: () => cancelAction(),
  hoverDemolish: (p) => {
    if (!p || !hf) return overlay.setDemolishPreview(null);
    const b = scenery.findBuilding(p[0], p[1], 18, { includeNonEnterable: true, includeDestroyed: true });
    if (!b) return overlay.setDemolishPreview(null);
    overlay.setDemolishPreview({
      x: b.x,
      y: b.y,
      intactH: b.intactH,
      ruinH: b.ruinH,
      intactEye: b.intactEye,
      ruinEye: b.ruinEye,
      intactCap: b.intactCap,
      ruinCap: b.ruinCap,
      dur: b.dur,
      name: b.name,
      enterable: b.enterable,
      ruinEnterable: b.ruinEnterable,
      gameDestructible: b.gameDestructible,
      destroyed: b.destroyed,
      footprints: b.footprints,
    });
  },
  toggleDemolish: (p) => {
    if (!hf) return;
    const b = scenery.findBuilding(p[0], p[1], 18, { includeNonEnterable: true, includeDestroyed: true });
    if (!b) return;
    const existing = store.forMap(slug).find(
      (m) => m.type === "rubble" && (m.bldIdx === b.idx || (m.bldIdx === undefined && Math.hypot(m.pts[0][0] - b.x, m.pts[0][1] - b.y) < 12)),
    );
    if (existing) store.remove([existing.id]);
    else
      store.add({
        map: slug,
        type: "rubble",
        color: getEffectColor("rubble"),
        pts: [[Math.round(b.x * 10) / 10, Math.round(b.y * 10) / 10]],
        bldIdx: b.idx,
        by: room?.name || "我",
      });
  },
});
const route: RouteUI = new RouteUI(view, overlay, store, () => ({
  map: slug, color: markColorHex(tools.color), by: room?.name || "我",
}), () => setTool("pan"));
route.onChange = updateUndoButtons;
store.onDocChange(() => { if (tools.tool === "route") setTool("pan"); });

const unitUI = new UnitUI(view, overlay, store, tools, () => slug);
unitUI.onPendingChange = () => tools.syncInput();
unitUI.onExit = () => setTool("pan");
unitUI.onRoute = () => setTool("route");
const garrisonInfo = (m: Mark) => scenery.garrisonAt(m.pts[0][0], m.pts[0][1]);
const standHeight = (m: Mark) => {
  const b = garrisonInfo(m);
  if (b) return b.canEnterNow ? b.standH : 0;
  const r = m.roof ?? 0;
  return r > 0 && !scenery.isDestroyedAt(m.pts[0][0], m.pts[0][1]) ? r : 0;
};
const garrisonEye = (m: Mark) => {
  const b = garrisonInfo(m);
  if (b) return b.canEnterNow ? b.eye : 0;
  const r = m.roof ?? 0;
  return r > 2 && !scenery.isDestroyedAt(m.pts[0][0], m.pts[0][1]) ? r : 0;
};
minis.effectiveRoof = standHeight;
overlay.garrisonEye = garrisonEye;
overlay.garrisonInfo = garrisonInfo;
unitUI.garrisonInfo = garrisonInfo;
let manualSmokes: SmokePuff[] = [];
let manualRubbleIds: number[] = [];
function syncAllSmokes() {
  if (!hf) return;
  const rp = replay.active ? replay.activeSmokes() : [];
  hf.setSmokes(rp.length ? [...manualSmokes, ...rp] : manualSmokes);
}
function syncAllRubble() {
  if (!hf) return;
  const rpIds = replay.active ? replay.activeDestroyedBuildings() : [];
  const merged = rpIds.length ? [...manualRubbleIds, ...rpIds] : manualRubbleIds;
  const r = scenery.setDestroyed(merged);
  if (r.changed) view.invalidateShadows();
  hf.setRubble(r.footprints, r.sig);
}
const replay = new ReplayPlayer(view, overlay, scenery, store, {
  maps: () => maps,
  currentSlug: () => slug,
  author: () => room?.name || "我",
  onLocalCamera: () => room.stopFollow(),
  async ensureMap(target, signal) {
    // 分享链接打开时，进房、回放下载和初始地图加载可能同时完成。
    await loadingMap;
    signal.throwIfAborted();
    if (target && readySlug !== target) await openMap(target, store.watchingLecture);
    if (!readySlug || (target && readySlug !== target)) {
      throw new Error(
        `回放地图未加载完成${lastLoadError ? `：${lastLoadError}` : "（本地服务可能已停止，请重新运行 start.cmd 后刷新页面）"}`,
      );
    }
  },
  onModeChange: (active) => {
    closePopovers();
    $("replayBtn").classList.toggle("on", active);
    if (!active) minis.clearReplay();
    setTool("pan");
    unitUI.select(null);
    tools.clearMeasure();
    syncAllRubble();
    syncAllSmokes();
    redrawMarks();
  },
  onSmokesChanged: () => syncAllSmokes(),
  onRubbleChanged: () => syncAllRubble(),
  syncReplayMinis: (units) => minis.syncReplay(units),
  setLoading: (text) => {
    $("loading").hidden = text === null;
    if (text !== null) $("loading").textContent = text;
  },
});
// 多人房间：在线成员、光标和正在画的线
const room = new Room(store, () => slug, prefs.peer ?? {}, (peer) => savePrefs({ peer }));
const chat = new RoomChat(store, () => replay.sharedSecond);
const grid = new GridUI(view, chat, () => !!store.room, () => {
  room.stopFollow();
  replay.stopFollow();
}, closePopovers, showStatus);
room.onPeers = (peers) => overlay.setRemote(peers);
overlay.onDraft = (m) => room.draft(m);
room.mapName = (s) => maps.find((m) => m.slug === s)?.nameZh ?? s;
room.onFollow = (p) => goToPeer(p.id);
room.onStopFollow = () => view.stopFlight();
store.onLecture(() => {
  for (const id of ["mapSel", "replayBtn", "replayFile"]) {
    $<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>(id).disabled = store.watchingLecture;
  }
  if (store.watchingLecture) $("dropOverlay").hidden = true;
  view.requestRender();
});
view.onFrame(() => store.room && room.camera(view.getCam()));
view.onUserMove(() => {
  room.stopFollow();
  replay.stopFollow();
});
/** 跳到某人的地图和镜头（跟随 / 召集时"过去看看"） */
async function goToPeer(id: number) {
  const following = room.following === id;
  if (!readySlug) await loadingMap;
  const stillHere = () => !following || room.following === id;
  let v = room.peer(id)?.view;
  if (!v || !v.map || !stillHere()) return;
  replay.stopFollow();
  let instant = false;
  if (v.map !== slug) {
    await openMap(v.map, true);
    v = room.peer(id)?.view;
    if (!v || v.map !== slug || !stillHere()) return;
    instant = true;
  }
  if (v.mode !== view.mode) {
    setMode(v.mode, true);
    instant = true;
  }
  view.flyTo(v, instant);
}
room.onRoomChange = () => {
  grid.reset();
  if (!$("gridPanel").hidden) closePopovers();
  unitUI.select(null);
  tools.clearMeasure();
  writeHash();
  redrawMarks();
  view.requestRender(); // 渲染一帧，把自己的镜头广播出去，别人才能跟随
};
/** 步兵吸附进楼/进残骸：和可进人轮廓相距 SNAP_R 米以内就吸到中心（兵模站顶、视野按游戏真实 ShootPosition 算） */
const SNAP_R = 25;
unitUI.snap = (u, p) => {
  if (u.type !== "Infantry" || !hf) return { p };
  const b = scenery.findBuilding(p[0], p[1], SNAP_R);
  if (!b) return { p };
  return { p: [b.x, b.y], roof: Math.max(0, Math.round(b.standH * 10) / 10) };
};

function showStatus(p: [number, number] | null, cell: GridCell | null) {
  if (!p || !hf || !cell) {
    $("stGrid").textContent = "";
    $("stXY").textContent = $("stH").textContent = $("stCover").textContent = "";
    return;
  }
  const [x, y] = p;
  $("stGrid").textContent = cell.code;
  $("stXY").textContent = `x ${Math.round(x)}  y ${Math.round(y)}`;
  $("stH").textContent = `高程 ${hf.ground(x, y).toFixed(1)} m`;
  const b = hf.building(x, y);
  const cov = hf.cover(x, y);
  const tags: string[] = [COVER_NAMES[cov] ?? "未知"];
  if (hf.isRubble(x, y)) tags.push(b > RUBBLE_HEIGHT ? `残骸高 ${b.toFixed(1)} m` : "废墟（已摧毁）");
  else if (b > RUBBLE_HEIGHT) tags.push(`${cov === 4 ? "建筑" : "障碍"}高 ${b.toFixed(1)} m`);
  if (hf.smokeAt(x, y)) tags.push("烟幕覆盖");
  $("stCover").textContent = tags.join(" · ");
}

const ruler = $("stScale");
const scaleLine = ruler.querySelector("i")!;
const scaleText = ruler.querySelector("b")!;
view.onFrame(() => {
  const scale = view.metersPerPixel() * UI_SCALE;
  // 取 1、2、5 的整倍数，表示镜头中心水平距离。
  const power = 10 ** Math.floor(Math.log10(scale * 94));
  const span = (scale * 94 >= 5 * power ? 5 : scale * 94 >= 2 * power ? 2 : 1) * power;
  const width = Math.round(span / scale) + "px";
  if (scaleLine.style.width !== width) scaleLine.style.width = width;
  const label = span >= 1000 ? `${span / 1000} km` : `${span} m`;
  if (scaleText.textContent !== label) scaleText.textContent = label;
  ruler.title = `视野中心，1 px ≈ ${scale < 1 ? scale.toFixed(2) + " m" : formatDist(scale / UI_SCALE)}`;
});

function redrawMarks() {
  if (slug) {
    const list = store.forMap(slug);
    const rubbleIds: number[] = [];
    for (const m of list) {
      if (m.type !== "rubble") continue;
      const idx = m.bldIdx !== undefined && scenery.hasBuilding(m.bldIdx)
        ? m.bldIdx
        : scenery.findBuilding(m.pts[0][0], m.pts[0][1], 25, { includeNonEnterable: true, includeDestroyed: true })?.idx;
      if (idx !== undefined) rubbleIds.push(idx);
    }
    manualRubbleIds = rubbleIds;
    manualSmokes = list.filter((m) => m.type === "smoke").flatMap((m) => smokePuffs(m.pts, m.r ?? DEFAULT_SMOKE_R));
    if (hf) {
      syncAllRubble();
      syncAllSmokes();
    }
    minis.sync(list);
    overlay.setMarks(list);
    tools.redrawMeasure();
  }
  updateUndoButtons();
}
function updateUndoButtons() {
  $<HTMLButtonElement>("undoBtn").disabled = !route.last && !store.undo.canUndo();
  $<HTMLButtonElement>("redoBtn").disabled = !store.undo.canRedo();
}
store.onChange(redrawMarks);

/** byFollow：跟随别人时自动切图（不退出跟随） */
function openMap(s: string, byFollow = false) {
  if (s && s === loadingSlug) return loadingMap;
  loadingSlug = s;
  loadingMap = loadScene(s, byFollow).finally(() => {
    if (loadingSlug === s) loadingSlug = "";
  });
  return loadingMap;
}

async function loadScene(s: string, byFollow: boolean) {
  if (!byFollow) room.stopFollow();
  const entry = maps.find((m) => m.slug === s) ?? maps[0];
  if (!entry) return;
  grid.reset();
  if (!$("gridPanel").hidden) closePopovers();
  if (tools.tool === "route") setTool("pan");
  const seq = ++loadSeq;
  readySlug = "";
  lastLoadError = "";
  $("loading").hidden = false;
  $("loading").textContent = `加载 ${entry.nameZh}…`;
  try {
    const data = await loadMap(entry.slug);
    if (seq !== loadSeq) return;
    slug = entry.slug;
    hf = new HeightField(data);
    view.setMap(hf, data);
    backdrop.build(hf, data.info, view.exag);
    minis.setMap(hf);
    overlay.setMap(hf, data.info);
    room.mapChanged();
    $("loading").textContent = `加载 ${entry.nameZh} 的建筑和树木…`;
    await scenery.load(data.info, hf, view.exag);
    if (seq !== loadSeq) return;
    applyLayers();
    tools.clearMeasure();
    redrawMarks();
    $<HTMLSelectElement>("mapSel").value = slug;
    $("mapZh").textContent = entry.nameZh;
    $("mapEn").textContent = entry.name;
    $<HTMLOptionElement>("baseSel").querySelector<HTMLOptionElement>('[value="tactical"]')!.disabled = !data.info.tactical;
    savePrefs({ map: slug });
    writeHash();
    readySlug = slug;
    document.title = `${entry.nameZh} · 断箭战术沙盘`;
  } catch (err) {
    if (seq !== loadSeq) return;
    console.error(err);
    lastLoadError = (err as Error).message;
    $("loading").textContent = `加载失败：${lastLoadError}`;
    return;
  }
  $("loading").hidden = true;
}

function setMode(m: ViewMode, byFollow = false) {
  if (!byFollow) room.stopFollow();
  view.setMode(m);
  for (const b of $("viewSeg").querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", b.dataset.v === m);
  $("northBtn").hidden = m !== "3d";
  overlay.refresh();
  route.render();
  tools.redrawMeasure();
  replay.refresh3D();
  savePrefs({ view: m });
  writeHash();
}

/** 网址：#地图[/3d][;room=密钥]。密钥在 # 后面，不会发给服务器 */
function writeHash() {
  const r = store.room ? `;room=${store.room.key}` : "";
  history.replaceState(null, "", `#${slug}${view.mode === "3d" ? "/3d" : ""}${r}`);
}

function readHash(): { map?: string; view?: ViewMode; room?: string | null } {
  const [path, ...rest] = location.hash.slice(1).split(";");
  const [m, v] = path.split("/");
  return { map: m || undefined, view: v === "3d" ? "3d" : m ? "2d" : undefined, room: parseRoomKey(rest.join(";")) };
}

// ---------- 文字输入框 ----------
function askLabel(sx: number, sy: number, initial: string): Promise<string | null> {
  const box = $("labelInput"), input = box.querySelector("input")!;
  box.hidden = false;
  box.style.left = `${Math.min(sx + 12, view.canvas.clientWidth - 240)}px`;
  box.style.top = `${Math.min(sy + 12, view.canvas.clientHeight - 40)}px`;
  input.value = initial;
  return new Promise((resolve) => {
    const done = (v: string | null) => {
      input.removeEventListener("blur", onBlur);
      input.blur(); // 先失焦再隐藏，否则后续快捷键会被当成输入框里的按键
      box.hidden = true;
      input.removeEventListener("keydown", onKey);
      resolve(v === null ? null : v.trim());
    };
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Enter") done(input.value);
      else if (e.key === "Escape") done(null);
    };
    const onBlur = () => done(null);
    input.addEventListener("keydown", onKey);
    input.addEventListener("blur", onBlur);
    input.focus(); // 同步聚焦：工具在 pointerdown 里 preventDefault 了，浏览器不会再抢走焦点
  });
}

// ---------- 悬浮弹层统一管理（互斥打开、点击空白/Esc 自动收起） ----------
const POPOVERS: { btn: string; panel: string }[] = [
  { btn: "layersBtn", panel: "layersPanel" },
  { btn: "planBtn", panel: "planPanel" },
  { btn: "roomBtn", panel: "roomPanel" },
  { btn: "hintBtn", panel: "hintPanel" },
  { btn: "gridBtn", panel: "gridPanel" },
];
function closePopovers(exceptPanel?: string) {
  for (const p of POPOVERS) {
    if (p.panel === exceptPanel) continue;
    $(p.panel).hidden = true;
    $(p.btn).setAttribute("aria-expanded", "false");
  }
}
function togglePopover(panelId: string) {
  const el = $(panelId);
  const next = el.hidden;
  closePopovers(next ? panelId : undefined);
  el.hidden = !next;
  const entry = POPOVERS.find((p) => p.panel === panelId);
  if (entry) $(entry.btn).setAttribute("aria-expanded", String(next));
}
for (const id of ["layersPanel", "planPanel", "hintPanel", "gridPanel"]) {
  const entry = POPOVERS.find((p) => p.panel === id)!;
  $(entry.btn).addEventListener("click", (e) => {
    e.stopPropagation();
    togglePopover(id);
    if (id === "gridPanel" && !$(id).hidden) grid.open();
  });
}
// 房间按钮已有 room.ts 切换逻辑，这里只需在打开房间时互斥收起其他弹层并同步 aria-expanded
$("roomBtn").addEventListener("click", () => {
  const opened = !$("roomPanel").hidden;
  if (opened) closePopovers("roomPanel");
  $("roomBtn").setAttribute("aria-expanded", String(opened));
});
document.querySelectorAll<HTMLButtonElement>(".pop-close").forEach((b) => {
  b.addEventListener("click", () => closePopovers());
});
addEventListener("pointerdown", (e) => {
  const t = e.target as HTMLElement | null;
  if (!t) return;
  if (t.closest(".popover, #layersBtn, #planBtn, #roomBtn, #hintBtn, #gridBtn")) return;
  closePopovers();
});

// ---------- 工具栏 ----------
function setTool(t: Tool) {
  closePopovers();
  if (t !== "unit") unitUI.clearPending();
  else if (replay.active) replay.setDrawerOpen(false);
  if (tools.tool === "route") {
    if (t === "route") return;
    route.close();
  }
  tools.setTool(t);
  if (t === "route") {
    const id = overlay.selectedId;
    route.open(id ? store.marks.get(id) : undefined);
    unitUI.select(null);
  }
  for (const b of $("toolBtns").querySelectorAll<HTMLButtonElement>("button")) b.classList.toggle("on", b.dataset.t === t);
  $("flightOpts").hidden = t !== "measure";
  $("ringOpts").hidden = t !== "ring";
  unitUI.setPanel(t === "unit");
  const def = TOOLS.find((x) => x.id === t);
  const showBanner = t !== "pan" && !!def;
  $("toolBanner").hidden = !showBanner;
  if (showBanner && def) {
    $("toolBannerName").textContent = `${def.name}（${def.key}）`;
    $("toolBannerHint").textContent = def.hint;
  }
}
$("toolBannerExit").onclick = () => cancelAction();

/** 统一取消：先关弹层 → 待放单位 → 退出当前绘图工具回到平移 → 取消单位选中 */
function cancelAction() {
  if (POPOVERS.some((p) => !$(p.panel).hidden)) return closePopovers();
  if (replay.active) {
    if (tools.tool !== "pan") return setTool("pan");
    if (replay.clearInspect()) return;
    tools.clearMeasure();
    return;
  }
  if (unitUI.pendingUnit() !== null) return unitUI.clearPending();
  if (tools.tool !== "pan") return setTool("pan");
  if (overlay.selectedId !== null) return unitUI.select(null);
  tools.clearMeasure();
}

let prevGroup = "";
for (const t of TOOLS) {
  if (prevGroup && t.group !== prevGroup) {
    const sep = document.createElement("div");
    sep.className = "tgrp-sep";
    $("toolBtns").appendChild(sep);
  }
  prevGroup = t.group;
  const b = document.createElement("button");
  b.type = "button";
  b.className = "tbtn";
  b.dataset.t = t.id;
  b.innerHTML = `${TOOL_ICONS[t.id]}<span class="k">${t.key}</span>`;
  b.title = `${t.name}（${t.key}）· ${t.hint}`;
  b.setAttribute("aria-label", `${t.name}（${t.key}）`);
  b.onclick = () => {
    setTool(t.id);
    b.blur();
  };
  $("toolBtns").appendChild(b);
}

// ---------- 讲解式配色（工具栏颜色区；各工具不再有独立调色盘） ----------
const COLOR_SLOTS = 5;
let colorWindow = 0;

const colorBtnsEl = $("colorBtns");
const swatchBtns: HTMLButtonElement[] = [];
for (let i = 0; i < COLOR_SLOTS; i++) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "swatch";
  b.onclick = () => {
    const id = b.dataset.c;
    if (id) setColor(id);
    b.blur();
  };
  swatchBtns.push(b);
  colorBtnsEl.appendChild(b);
}
const colorEditBtn = document.createElement("button");
colorEditBtn.type = "button";
colorEditBtn.id = "colorEditBtn";
colorEditBtn.className = "swatch iff-edit";
colorEditBtn.title = "讲解式配色（创建 / 重命名 / 改色）";
colorEditBtn.setAttribute("aria-label", "讲解式配色");
colorEditBtn.innerHTML = `<i>＋</i>`;
colorBtnsEl.appendChild(colorEditBtn);

const colorEditor = mountColorEditor(store, () => refreshColorUI());
colorEditBtn.onclick = () => { colorEditor.toggle(); colorEditBtn.blur(); };

function renderColorBtns() {
  const list = store.palette();
  const n = list.length;
  if (!n) return;
  colorWindow = ((colorWindow % n) + n) % n;
  for (let i = 0; i < COLOR_SLOTS; i++) {
    const b = swatchBtns[i];
    const idx = (colorWindow + i) % n;
    const e = list[idx];
    b.dataset.c = e.id;
    b.title = `${e.name}（${idx + 1}）`;
    b.setAttribute("aria-label", `${e.name}（${idx + 1}）`);
    b.innerHTML = `<i style="background:${e.hex}"></i>`;
    b.classList.toggle("on", tools.color === e.id);
  }
}

function setColor(c: MarkColor) {
  const list = store.palette();
  const idx = list.findIndex((e) => e.id === c);
  const id = idx >= 0 ? c : list[0]?.id ?? "own";
  tools.color = id;
  if (idx >= 0 && list.length > COLOR_SLOTS) {
    // 选中的颜色不在当前 5 个窗口里 → 把窗口滚到它
    const visible = Array.from({ length: COLOR_SLOTS }, (_, i) => (colorWindow + i) % list.length);
    if (!visible.includes(idx)) colorWindow = idx;
  }
  renderColorBtns();
  route.render();
  tools.syncInput();
  if (!store.watchingLecture) savePrefs({ color: id });
}

function refreshColorUI() {
  if (!COLORS[tools.color]) {
    const want = prefs.color ?? "own";
    tools.color = COLORS[want] ? want : store.palette()[0]?.id ?? "own";
  }
  renderColorBtns();
  colorEditor.refresh();
  route.render();
  view.requestRender();
  tools.syncInput();
}

// 鼠标滚轮只在颜色按钮区轮换显示的 5 个颜色（不把整个工具栏做成滚动区）
colorBtnsEl.addEventListener("wheel", (e) => {
  e.preventDefault();
  const n = store.palette().length;
  if (n <= COLOR_SLOTS) return;
  colorWindow = (colorWindow + (e.deltaY > 0 ? 1 : -1) + n) % n;
  renderColorBtns();
}, { passive: false });

store.onPalette(() => refreshColorUI());

// 讲解配置（讲解式配色 + 回放配色 + 敌我识别）：讲解中只读显示讲师上传的，结束/断线自动恢复本机
function applyLectureConfig() {
  const cfg = store.watchingLecture ? store.lectureConfig : null;
  setSlotPaletteOverride(cfg ? cfg.replay : null);
  replay.refreshColorsFromConfig();
  refreshColorUI();
}
store.onLecture(() => applyLectureConfig());
store.onLectureConfig(() => applyLectureConfig());
// 本机配置变了（讲解式配色 / 回放配色 / 敌我识别）：讲解师任期内实时重新上传
addEventListener("ba:config-changed", () => store.localConfigChanged());
const ringSel = $<HTMLSelectElement>("ringSel");
const ringMeters = $<HTMLInputElement>("ringMeters");
function updateRing() {
  const valid = ringMeters.validity.valid;
  tools.ringR = valid ? ringMeters.valueAsNumber : 0;
  $("ringError").hidden = valid;
  ringSel.value = Array.from(ringSel.options).some(o => o.value === String(tools.ringR)) ? String(tools.ringR) : "";
  tools.syncInput();
  if (valid) savePrefs({ ringR: tools.ringR });
}
ringSel.onchange = () => {
  if (!ringSel.value) {
    ringMeters.focus();
    ringMeters.select();
    return;
  }
  ringMeters.value = ringSel.value;
  ringSel.blur();
  updateRing();
};
ringMeters.oninput = updateRing;
ringMeters.onkeydown = e => {
  if (e.key === "Enter") ringMeters.blur();
  if (e.key === "Escape") cancelAction();
};
// 防止点击顶栏按钮后残留焦点，导致按空格平移时误触按钮
$("bar").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (b) b.blur();
});

// ---------- 顶栏 ----------
$<HTMLSelectElement>("mapSel").onchange = (e) => {
  if (store.watchingLecture) return;
  if (replay.active) replay.exit();
  openMap((e.target as HTMLSelectElement).value);
};
for (const b of $("viewSeg").querySelectorAll<HTMLButtonElement>("button")) b.onclick = () => setMode(b.dataset.v as ViewMode);
$("northBtn").onclick = () => { room.stopFollow(); view.resetNorth(); };
$("fitBtn").onclick = () => {
  room.stopFollow();
  view.fit();
};

let regularBase: Exclude<Layers["base"], "brief"> = "terrain";
$("briefBtn").onclick = () => {
  const sel = $<HTMLSelectElement>("baseSel");
  const restore = sel.querySelector<HTMLOptionElement>(`[value="${regularBase}"]`)?.disabled ? "terrain" : regularBase;
  sel.value = sel.value === "brief" ? restore : "brief";
  applyLayers();
};

function applyLayers() {
  const buildings = $<HTMLInputElement>("lyBuildings").checked;
  const trees = $<HTMLInputElement>("lyTrees").checked;
  const shadows = $<HTMLInputElement>("lyShadows").checked;
  minis.setVisible($<HTMLInputElement>("lyMinis").checked);
  const l = {
    base: $<HTMLSelectElement>("baseSel").value as Layers["base"],
    grid: $<HTMLInputElement>("lyGrid").checked,
    forest: $<HTMLInputElement>("lyForest").checked,
    contours: $<HTMLInputElement>("lyContours").checked,
    // 显示建筑体块时，地面不再画 bake 里的建筑凸起，避免重复
    buildings: !buildings,
  };
  view.setLayers(l);
  if (l.base !== "brief") regularBase = l.base;
  const brief = l.base === "brief";
  $("briefBtn").setAttribute("aria-pressed", String(brief));
  document.body.classList.toggle("brief", brief);
  backdrop.group.visible = backdrop.props.visible = !brief;
  $("forestTag").hidden = !l.forest;
  $<HTMLInputElement>("lyTrees").disabled = l.forest;
  scenery.setVisible(buildings, trees && !l.forest, l.base);
  scenery.setShadows(shadows);
  view.shadows = shadows;
  view.requestRender();
  const objectives = $<HTMLInputElement>("lyObjectives").checked;
  if (objectives !== overlay.showObjectives) overlay.setObjectivesVisible(objectives);
  const killFeed = $<HTMLInputElement>("lyKillFeed").checked;
  replay.refreshKillFeed();
  savePrefs({ layers: { ...l, buildings, objectives, trees, shadows, killFeed } });
}
for (const id of ["baseSel", "lyGrid", "lyForest", "lyContours", "lyBuildings", "lyTrees", "lyShadows", "lyMinis", "lyObjectives", "lyKillFeed"]) $(id).addEventListener("change", applyLayers);

$<HTMLInputElement>("miniScale").oninput = (e) => {
  const v = Number((e.target as HTMLInputElement).value);
  $("miniScaleVal").textContent = `×${v}`;
  minis.scale = v;
  view.requestRender();
  savePrefs({ miniScale: v });
};
$<HTMLInputElement>("exag").oninput = (e) => {
  const v = Number((e.target as HTMLInputElement).value);
  $("exagVal").textContent = `×${v}`;
  view.setExag(v);
  scenery.setExag(v);
  backdrop.setExag(v);
  replay.refresh3D();
  savePrefs({ exag: v });
};

$("undoBtn").onclick = () => route.last ? route.back() : store.undo.undo();
$("redoBtn").onclick = () => store.undo.redo();
$("clearBtn").onclick = () => {
  closePopovers();
  const n = store.forMap(slug).length;
  if (n && confirm(`删除当前地图的 ${n} 条标注？可以用撤销恢复。`)) store.clearMap(slug);
};
$("exportBtn").onclick = () => {
  closePopovers();
  const blob = new Blob([store.exportJSON()], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `断箭沙盘-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
};
$("importBtn").onclick = () => {
  closePopovers();
  $("importFile").click();
};
$<HTMLInputElement>("importFile").onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  try {
    const n = store.importJSON(await f.text());
    alert(`已导入 ${n} 条标注`);
  } catch (err) {
    alert(`导入失败：${(err as Error).message}`);
  }
  (e.target as HTMLInputElement).value = "";
};

// ---------- 回放加载与拖拽投放 ----------
$("replayBtn").onclick = () => {
  closePopovers();
  $("replayFile").click();
};
$<HTMLInputElement>("replayFile").onchange = (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) replay.loadFile(f);
  (e.target as HTMLInputElement).value = "";
};
let dragDepth = 0;
addEventListener("dragenter", (e) => {
  if (!e.dataTransfer?.types.includes("Files") || store.watchingLecture) return;
  e.preventDefault();
  dragDepth++;
  $("dropOverlay").hidden = false;
});
addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = store.watchingLecture ? "none" : "copy";
});
addEventListener("dragleave", () => {
  if (dragDepth <= 0) return;
  dragDepth--;
  if (dragDepth === 0) $("dropOverlay").hidden = true;
});
addEventListener("drop", (e) => {
  dragDepth = 0;
  $("dropOverlay").hidden = true;
  const files = e.dataTransfer?.files;
  if (!files || !files.length) return;
  e.preventDefault();
  if (store.watchingLecture) return;
  const f = Array.from(files).find((x) => /\.zip$/i.test(x.name)) ?? files[0];
  if (/\.zip$/i.test(f.name)) replay.loadFile(f);
  else alert("请拖入《断箭》导出的 .replay.zip 回放文件");
});

// ---------- 快捷键 ----------
addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement | null)?.closest?.("input, select, textarea")) return;
  const k = e.key.toLowerCase();
  if (tools.tool === "route" && !e.isComposing && !e.altKey) {
    if ((k === "enter" && !(e.target instanceof HTMLButtonElement)) || k === "backspace" || k === "delete" ||
        (route.last && (e.ctrlKey || e.metaKey) && !e.shiftKey && k === "z")) {
      e.preventDefault();
      if (k === "enter") route.save();
      else route.back();
      return;
    }
  }
  if (k === "enter" && !e.isComposing && !e.repeat && store.room &&
      (e.target === document.body || e.target instanceof HTMLCanvasElement)) {
    e.preventDefault();
    return chat.open();
  }
  // 回放模式快捷键：Space 播放/暂停，←/→ 快退/快进 10 s（Shift 30 s），[/] 降速/加速
  if (replay.active && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.code === "Space") {
      e.preventDefault();
      replay.togglePlay();
      return;
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const step = (e.shiftKey ? 30000 : 10000) * (e.key === "ArrowRight" ? 1 : -1);
      replay.nudge(step);
      return;
    }
    if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      replay.stepSpeed(e.key === "]" ? 1 : -1);
      return;
    }
  }
  if ((e.ctrlKey || e.metaKey) && k === "z") {
    e.preventDefault();
    if (e.shiftKey) store.undo.redo();
    else store.undo.undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && k === "y") {
    e.preventDefault();
    store.undo.redo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && k === "d") {
    if (unitUI.duplicateSelected(room.name)) e.preventDefault();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.isComposing || (e.repeat && (k === "/" || k === "y"))) return;
  if (k === "/" && readySlug) {
    e.preventDefault();
    if ($("gridPanel").hidden) $("gridBtn").click();
    else grid.open();
    return;
  }
  if (k === "y" && readySlug) return grid.report(e.shiftKey);
  if (k === "delete" || k === "backspace") {
    if (unitUI.deleteSelected()) e.preventDefault();
    return;
  }
  // 选中单位时 Z/X 转向（E 是橡皮擦，不能复用）
  if ((k === "z" || k === "x") && unitUI.rotate(k === "z" ? 1 : -1)) return;
  const t = TOOLS.find((t) => t.key.toLowerCase() === k);
  if (t) return setTool(t.id);
  const colors = store.palette().map((e) => e.id);
  if (k >= "1" && k <= String(colors.length)) return setColor(colors[Number(k) - 1]);
  if (k === "t") return setMode(view.mode === "2d" ? "3d" : "2d");
  if (k === "f") {
    room.stopFollow();
    return view.fit();
  }
  if (k === "escape") {
    if (room.following !== null) return room.stopFollow();
    cancelAction();
  }
});

// 开发模式下暴露给控制台和测试脚本
if (import.meta.env.DEV) Object.assign(window, { sb: { view, store, tools, overlay, scenery, unitUI, room, replay, setMode, openMap, rcolors: { getSlotPalette, getLocalSlotPalette, setSlotColor, resetSlotPalette, getEffectColor, setEffectColor } } });

// ---------- 启动 ----------
async function start() {
  const l = prefs.layers ?? {};
  if (l.base) $<HTMLSelectElement>("baseSel").value = l.base;
  if (l.forest !== undefined) $<HTMLInputElement>("lyForest").checked = l.forest;
  if (l.grid !== undefined) $<HTMLInputElement>("lyGrid").checked = l.grid;
  if (l.contours !== undefined) $<HTMLInputElement>("lyContours").checked = l.contours;
  if (l.buildings !== undefined) $<HTMLInputElement>("lyBuildings").checked = l.buildings;
  if (l.trees !== undefined) $<HTMLInputElement>("lyTrees").checked = l.trees;
  if (l.shadows !== undefined) $<HTMLInputElement>("lyShadows").checked = l.shadows;
  if (l.objectives !== undefined) $<HTMLInputElement>("lyObjectives").checked = l.objectives;
  if (l.killFeed !== undefined) $<HTMLInputElement>("lyKillFeed").checked = l.killFeed;
  if (prefs.ringR) {
    ringMeters.value = String(prefs.ringR);
    if (!ringMeters.validity.valid) ringMeters.value = "2000";
    updateRing();
  }
  setTool("pan");
  setColor(prefs.color ?? "own");
  if (prefs.miniScale) {
    minis.scale = prefs.miniScale;
    $<HTMLInputElement>("miniScale").value = String(prefs.miniScale);
    $("miniScaleVal").textContent = `×${prefs.miniScale}`;
  }

  $("loading").hidden = false;
  const [idx, , , hasLabels] = await Promise.all([loadIndex(), store.ready, unitUI.init(), initIcons()]);
  await Promise.all([route.init(), initFlight(overlay, () => tools.redrawMeasure())]);
  maps = idx;
  // 有游戏标牌（自己部署的版本）才显示切换；公开版本只有军标
  const iconSel = $<HTMLSelectElement>("iconSel");
  iconSel.hidden = !hasLabels;
  $("iconRow").hidden = !hasLabels;
  if (hasLabels && prefs.icons) setIconMode(prefs.icons);
  iconSel.value = iconMode;
  iconSel.onchange = () => {
    setIconMode(iconSel.value as IconMode);
    savePrefs({ icons: iconMode });
    unitUI.refresh();
    replay.refreshIcons();
    redrawMarks();
  };
  const sel = $<HTMLSelectElement>("mapSel");
  for (const m of maps) {
    const o = document.createElement("option");
    o.value = m.slug;
    const campaign = !m.caps && (m.slug === "kronstadt" || m.slug === "vyborg");
    const suffix = campaign ? "（战役图，无对战点位）" : m.caps ? "" : "（无占领点）";
    o.textContent = `${m.nameZh}　${m.name}${suffix}`;
    sel.appendChild(o);
  }
  const h = readHash();
  if (h.room) await room.join(h.room);
  await openMap(h.map ?? prefs.map ?? "black-coast");
  applyLayers();
  if (prefs.exag && prefs.exag !== 1) {
    $<HTMLInputElement>("exag").value = String(prefs.exag);
    $("exagVal").textContent = `×${prefs.exag}`;
    view.setExag(prefs.exag);
    scenery.setExag(prefs.exag);
    backdrop.setExag(prefs.exag);
  }
  const mode = h.view ?? prefs.view ?? "2d";
  if (mode === "3d" && room.following === null) setMode("3d");
}

addEventListener("hashchange", () => {
  const h = readHash();
  if (h.room && h.room !== store.room?.key) room.join(h.room);
  if (h.map && h.map !== slug && !store.watchingLecture) openMap(h.map);
  if (h.view && h.view !== view.mode) setMode(h.view);
});

start().catch((err) => {
  console.error(err);
  $("loading").hidden = false;
  $("loading").textContent = `启动失败：${(err as Error).message}`;
});
