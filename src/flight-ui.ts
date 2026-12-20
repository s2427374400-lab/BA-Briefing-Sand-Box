import { flightTime, type FlightAmmo } from "./flight";
import { UI_SCALE, type Overlay } from "./overlay";
import { loadUnits, type UnitDef } from "./units";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// 只读本地测量，不写入房间。切换武器时复用当前两点。
export async function initFlight(overlay: Overlay, redraw: () => void) {
  const units = (await loadUnits()).filter(u => u.flight?.length).sort((a, b) => a.name.localeCompare(b.name));
  const kind = $<HTMLSelectElement>("flightKind");
  const unit = $<HTMLSelectElement>("flightUnit");
  const ammo = $<HTMLSelectElement>("flightAmmo");
  const output = $("flightResult");
  const range = $("flightRange");
  const alt = $<HTMLSelectElement>("flightAlt");
  const speed = $<HTMLSelectElement>("flightSpeed");
  const yaw = $<HTMLInputElement>("flightYaw");
  const forward = $<HTMLButtonElement>("flightForward");
  let launcher: UnitDef | undefined;
  let selected: FlightAmmo | undefined;

  function updateHeading() {
    const angle = yaw.valueAsNumber;
    const text = angle === 0 ? "正对目标" : `向${angle < 0 ? "左" : "右"}偏 ${Math.abs(angle)}°`;
    forward.textContent = text;
    yaw.setAttribute("aria-valuetext", text);
    redraw();
  }
  forward.onclick = () => { yaw.value = "0"; updateHeading(); };
  yaw.oninput = updateHeading;
  alt.onchange = speed.onchange = redraw;

  function chooseAmmo() {
    selected = launcher?.flight?.find(a => a.id === Number(ammo.value));
    $("flightAir").hidden = selected?.kind !== 200;
    if (selected?.kind === 200) {
      if (Math.abs(yaw.valueAsNumber) > selected.margin) yaw.value = "0";
      yaw.min = String(-selected.margin);
      yaw.max = String(selected.margin);
    }
    if (selected) {
      range.textContent = `射程 ${selected.min * UI_SCALE}–${selected.max * UI_SCALE} m · 含可选挂载`;
    }
    output.textContent = "从发射点拖到目标";
    updateHeading();
  }
  function chooseUnit() {
    launcher = units.find(u => u.id === Number(unit.value));
    const plane = launcher?.airLaunch;
    if (plane) {
      const wasBoost = speed.value === "boost";
      speed.replaceChildren(new Option(`平飞 ${Math.round(plane.speed * 3.6)} km/h`, "normal"));
      if (plane.boost > plane.speed) {
        speed.add(new Option(`加力 ${Math.round(plane.boost * 3.6)} km/h`, "boost"));
        if (wasBoost) speed.value = "boost";
      }
      speed.disabled = speed.options.length < 2;
    }
    const list = launcher?.flight?.filter(a => a.kind === Number(kind.value)) ?? [];
    // 数据库的 ID 不表示优先级，常规高爆弹优先，烟幕放在最后。
    const rank = (a: FlightAmmo) => /smoke/i.test(a.name) ? 2 : /\bHE\b/.test(a.name) ? 0 : 1;
    list.sort((a, b) => rank(a) - rank(b));
    const seen = new Set<string>();
    ammo.replaceChildren();
    for (const a of list) {
      const key = [a.name, a.min, a.max, a.velocity, a.top, a.accel].join("/");
      if (seen.has(key)) continue;
      seen.add(key);
      const suffix = list.some(b => b.name === a.name && b.max !== a.max) ? ` · ${a.max * UI_SCALE} m` : "";
      ammo.add(new Option(a.name + suffix, String(a.id)));
    }
    chooseAmmo();
  }
  kind.onchange = () => {
    $("flightDetail").hidden = !kind.value;
    const previous = unit.value;
    yaw.value = "0";
    unit.replaceChildren();
    for (const nation of ["us", "ru"]) {
      const group = document.createElement("optgroup");
      group.label = nation === "us" ? "美军" : "俄军";
      for (const u of units) {
        if (u.nation === nation && u.flight?.some(a => a.kind === Number(kind.value))) {
          group.append(new Option(u.name, String(u.id)));
        }
      }
      if (group.children.length) unit.append(group);
    }
    if ([...unit.options].some(o => o.value === previous)) unit.value = previous;
    chooseUnit();
  };
  unit.onchange = chooseUnit;
  ammo.onchange = chooseAmmo;

  overlay.measureFlight = (d, dh, ground) => {
    if (!selected || !d) {
      output.textContent = "从发射点拖到目标";
      return "";
    }
    const plane = launcher?.airLaunch;
    const shot = selected.kind === 200 && plane && ground
      ? { plane, ground, low: alt.value === "low", boost: speed.value === "boost", heading: yaw.valueAsNumber }
      : undefined;
    const result = flightTime(selected, d, dh, shot);
    let text: string;
    switch (result.status) {
      case "short": text = "小于最小射程"; break;
      case "long": text = "超出最大射程"; break;
      case "unknown": text = shot ? "请调整发射角度或高度" : "暂无估算"; break;
      case "estimate": {
        const { min, max, seconds } = result;
        text = min != null && max != null && max - min >= 0.5
          ? `飞行约 ${min.toFixed(1)}–${max.toFixed(1)} 秒`
          : `飞行约 ${seconds.toFixed(1)} 秒`;
        break;
      }
    }
    output.textContent = text;
    return `${selected.name} · ${text}`;
  };
}
