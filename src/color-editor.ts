// 讲解式配色编辑器：创建 / 重命名颜色条目、改色。
// 只有讲解师（或未在听讲时）能新建与编辑文本，其他成员只读（但可以选用颜色来绘制）。
// 配色存在 Yjs 共享文档里，随房间同步。
import { COLORS, type Store } from "./store";

export interface ColorEditorHandle {
  panel: HTMLElement;
  open(): void;
  close(): void;
  toggle(): void;
  refresh(): void;
}

export function mountColorEditor(store: Store, onChange: () => void): ColorEditorHandle {
  const panel = document.createElement("section");
  panel.className = "legend-editor";
  panel.id = "iffEditor";
  panel.hidden = true;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "讲解式配色");

  const head = document.createElement("header");
  const title = document.createElement("strong");
  title.textContent = "讲解式配色";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "icon";
  close.textContent = "×";
  close.setAttribute("aria-label", "关闭配色");
  head.append(title, close);
  const note = document.createElement("p");
  note.className = "legend-note";
  const groups = document.createElement("div");
  groups.className = "legend-groups";
  const footer = document.createElement("div");
  footer.className = "legend-foot";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "legend-add";
  add.textContent = "＋ 新建颜色";
  const reset = document.createElement("button");
  reset.type = "button";
  reset.textContent = "恢复默认配色";
  footer.append(add, reset);
  panel.append(head, note, groups, footer);
  document.body.append(panel);

  let open = false;

  function render() {
    const canEdit = store.canEditPalette();
    note.textContent = canEdit
      ? "点色块打开系统调色器（RGB / HSL / HEX / 吸取屏幕色）；名称可改；新建与编辑会同步到房间。改色立刻作用于所有标注。"
      : "讲解中：只读显示讲解师上传的「讲解式配色」（讲解师修改时实时同步）；其他成员可以选用颜色来绘制，讲解结束后自动恢复本机配色。";
    add.disabled = !canEdit;
    reset.disabled = !canEdit;
    groups.replaceChildren();
    for (const e of store.palette()) {
      const row = document.createElement("div");
      row.className = "legend-row";
      const input = document.createElement("input");
      input.type = "color";
      input.value = e.hex;
      input.disabled = !canEdit;
      input.setAttribute("aria-label", "讲解式配色 · " + e.name);
      input.oninput = () => {
        if (!store.setPaletteHex(e.id, input.value)) return;
        hex.textContent = input.value.toUpperCase();
      };
      input.onchange = () => { onChange(); hex.textContent = input.value.toUpperCase(); };
      const name = document.createElement("input");
      name.type = "text";
      name.className = "legend-name";
      name.value = e.name;
      name.maxLength = 24;
      name.disabled = !canEdit;
      name.setAttribute("aria-label", "配色名称");
      name.onchange = () => {
        if (store.renamePaletteColor(e.id, name.value)) onChange();
        else name.value = e.name;
      };
      name.onkeydown = (ev) => { if (ev.key === "Enter") name.blur(); };
      const hex = document.createElement("code");
      hex.textContent = e.hex.toUpperCase();
      row.title = `${COLORS[e.id]?.name ?? e.name} · ${e.hex}`;
      row.append(input, name, hex);
      groups.append(row);
    }
  }

  function position() {
    if (!open) return;
    const anchor = document.getElementById("colorEditBtn");
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(innerWidth - panel.offsetWidth - 8, r.right + 10)) + "px";
    panel.style.top = Math.max(8, Math.min(innerHeight - panel.offsetHeight - 8, r.top)) + "px";
  }
  function show() {
    render();
    panel.hidden = false;
    open = true;
    position();
  }
  function hide() {
    panel.hidden = true;
    open = false;
  }
  close.onclick = hide;
  add.onclick = () => {
    const id = store.addPaletteColor();
    if (!id) return;
    onChange();
    render();
    // 聚焦新条目的名称（方便直接改名）
    const rows = groups.querySelectorAll<HTMLInputElement>(".legend-name");
    const target = rows[rows.length - 1];
    if (target && !target.disabled) { target.focus(); target.select(); }
  };
  reset.onclick = () => { if (store.resetPalette()) { onChange(); render(); } };
  addEventListener("resize", position);
  addEventListener("scroll", position, true);
  addEventListener("pointerdown", (e) => {
    if (!open) return;
    const t = e.target as Node;
    if (panel.contains(t)) return;
    const anchor = document.getElementById("colorEditBtn");
    if (anchor && anchor.contains(t)) return;
    hide();
  }, true);
  addEventListener("keydown", (e) => { if (e.key === "Escape" && open) hide(); });
  return { panel, open: show, close: hide, toggle: () => (open ? hide() : show()), refresh: () => { if (open) render(); } };
}
