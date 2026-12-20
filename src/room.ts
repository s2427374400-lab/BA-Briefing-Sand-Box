// 房间：创建 / 加入 / 离开、分享链接、在线成员，以及光标和正在画的线的广播（y-websocket 的 awareness）。
import { newRoomKey, type Mark, type Store } from "./store";
import type { CamState } from "./view";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const PEER_COLORS = ["#ff8a3d", "#3dd6c6", "#c77dff", "#f5c518", "#ff5c8a", "#7bd84a", "#5aa9ff", "#e0e0e0"];

export interface Peer {
  id: number;
  name: string;
  color: string;
  map: string | null;
  cursor: [number, number] | null;
  draft: Mark | null;
  /** 镜头：在哪张图、看哪里 */
  view: (CamState & { map: string }) | null;
  /** 召集：每召集一次 n 加一 */
  summon: { n: number; map: string } | null;
}

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** 从分享链接或直接粘贴的密钥里取出房间密钥 */
export function parseRoomKey(text: string): string | null {
  const m = /room=([0-9a-f]{32})/i.exec(text) ?? /^\s*([0-9a-f]{32})\s*$/i.exec(text);
  return m ? m[1].toLowerCase() : null;
}

export interface LobbyRoom {
  id: string;
  key: string;
  title: string;
  builtin: boolean;
  online: number;
  replay: { fightId: number | string; mapSlug: string; fileName: string; playing: boolean } | null;
  updatedAt: number;
}

export class Room {
  name: string;
  color: string;
  currentTitle = "";
  private lobbyRooms: LobbyRoom[] = [];
  private lastCursor = 0;
  private pendingCursor: [number, number] | null = null;
  private cursorTimer: number | null = null;
  /** 其他人的状态变化时回调（只含同一张地图上的人） */
  onPeers: ((peers: Peer[]) => void) | null = null;
  /** 进出房间后回调（主程序用来改网址、刷新界面） */
  onRoomChange: (() => void) | null = null;
  /** 正在跟随的人（awareness clientID） */
  following: number | null = null;
  /** 被跟随的人换了地图或镜头时回调，主程序负责切图和移动镜头 */
  onFollow: ((p: Peer) => void) | null = null;
  onStopFollow: (() => void) | null = null;
  /** 地图 slug → 显示名 */
  mapName: (slug: string) => string = (s) => s;
  private lastCam = "";
  private pendingCam: string | null = null;
  private camTimer: number | null = null;
  private lastFollowView = "";
  private summonN = 0;
  /** 每个人上一次召集的序号：第一次见到时只记下，不弹提示（免得进房就看到旧的召集） */
  private summonSeen = new Map<number, number>();
  private toastTimer: number | null = null;

  constructor(private store: Store, private slug: () => string, prefs: { name?: string; color?: string }, private save: (p: { name: string; color: string }) => void) {
    this.name = prefs.name || `队员${Math.floor(Math.random() * 90 + 10)}`;
    this.color = prefs.color || PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
    store.onDocChange(() => this.attach());
    store.onStatus(() => this.renderStatus());
    store.onLecture(() => {
      this.hideToast();
      if (this.following !== null) this.onStopFollow?.();
      this.lastCam = "";
      this.pendingCam = null;
      this.following = store.watchingLecture ? store.lecturer : null;
      this.lastFollowView = "";
      this.renderFollow();
      this.renderMembers();
      this.watchPeers();
    });
    this.bindUI();
  }

  get awareness() {
    return this.store.provider?.awareness ?? null;
  }

  private attach() {
    const aw = this.awareness;
    this.stopFollow();
    this.hideToast();
    if (this.camTimer !== null) clearTimeout(this.camTimer);
    this.camTimer = null;
    this.pendingCam = null;
    this.lastCam = "";
    this.renderPanel();
    if (!aw) {
      this.onPeers?.([]);
      return;
    }
    aw.setLocalStateField("user", { name: this.name, color: this.color });
    aw.setLocalStateField("map", this.slug());
    this.summonSeen.clear();
    this.store.provider?.on("sync", () => this.renderLecture());
    aw.on("change", () => {
      this.emitPeers();
      this.watchPeers();
      this.renderMembers();
    });
  }

  /** 地图切换后告诉别人自己在哪张图 */
  mapChanged() {
    this.awareness?.setLocalStateField("map", this.slug());
    this.awareness?.setLocalStateField("cursor", null);
    this.emitPeers();
  }

  /** 光标广播：最多每 60 ms 一次 */
  cursor(p: [number, number] | null) {
    const aw = this.awareness;
    if (!aw) return;
    this.pendingCursor = p;
    const now = performance.now();
    const flush = () => {
      this.cursorTimer = null;
      this.lastCursor = performance.now();
      aw.setLocalStateField("cursor", this.pendingCursor ? [Math.round(this.pendingCursor[0]), Math.round(this.pendingCursor[1])] : null);
    };
    if (now - this.lastCursor > 60) flush();
    else if (this.cursorTimer === null) this.cursorTimer = window.setTimeout(flush, 60);
  }

  /** 镜头广播：有变化才发，最多每 120 ms 一次 */
  camera(c: CamState) {
    const aw = this.awareness;
    // 听众无需回传跟随中的镜头，避免整间房重复广播相同画面。
    if (!aw || !this.slug() || this.store.watchingLecture) return;
    const r = (v: number) => Math.round(v);
    const v = { map: this.slug(), mode: c.mode, t: c.t.map(r), ...(c.h ? { h: r(c.h) } : {}), ...(c.o ? { o: c.o.map(r) } : {}) };
    const str = JSON.stringify(v);
    this.pendingCam = str;
    if (str === this.lastCam) return;
    const flush = () => {
      this.camTimer = null;
      if (!this.pendingCam || this.pendingCam === this.lastCam) return;
      this.lastCam = this.pendingCam;
      aw.setLocalStateField("view", JSON.parse(this.pendingCam));
    };
    if (this.camTimer === null) {
      flush();
      this.camTimer = window.setTimeout(flush, 120);
    }
  }

  /** 召集：让房间里其他人收到"过来看"的提示 */
  summon() {
    this.awareness?.setLocalStateField("summon", { n: ++this.summonN, map: this.slug() });
  }

  peer(id: number): Peer | undefined {
    return this.peers().find((p) => p.id === id);
  }

  follow(id: number) {
    if (this.store.lecturer !== null && this.store.lecturer !== id) return;
    const p = this.peer(id);
    if (!p) return;
    this.following = id;
    this.lastFollowView = "";
    this.renderFollow();
    this.renderMembers();
    this.applyFollow(p);
  }

  stopFollow(why?: string) {
    if (this.following === null) return;
    this.following = null;
    this.onStopFollow?.();
    this.renderFollow();
    this.renderMembers();
    if (why) this.toast(why);
  }

  private applyFollow(p: Peer) {
    const str = JSON.stringify(p.view);
    if (!p.view || str === this.lastFollowView) return;
    this.lastFollowView = str;
    this.onFollow?.(p);
  }

  /** 在线状态变化：处理跟随和召集 */
  private watchPeers() {
    const peers = this.peers();
    if (this.store.lecturer !== null) {
      // 新成员有时先收到席位，再收到讲解师的在线状态和镜头。
      this.renderFollow();
      const p = peers.find((peer) => peer.id === this.following);
      if (p) this.applyFollow(p);
      return;
    }
    for (const p of peers) {
      const n = p.summon?.n ?? 0, seen = this.summonSeen.get(p.id);
      if (seen === n) continue;
      this.summonSeen.set(p.id, n);
      if (seen !== undefined && n > 0) this.showSummon(p);
    }
    if (this.following !== null) {
      const f = peers.find((p) => p.id === this.following);
      if (!f) this.stopFollow("跟随的人已离开房间");
      else this.applyFollow(f);
    }
  }

  /** 正在画的线（草稿）广播；画完或取消时传 null */
  draft(m: Mark | null) {
    this.awareness?.setLocalStateField("draft", m);
  }

  private peers(): Peer[] {
    const aw = this.awareness;
    if (!aw) return [];
    const out: Peer[] = [];
    aw.getStates().forEach((st, id) => {
      if (id === aw.clientID || !st.user) return;
      out.push({ id, name: st.user.name, color: st.user.color, map: st.map ?? null, cursor: st.cursor ?? null, draft: st.draft ?? null, view: st.view ?? null, summon: st.summon ?? null });
    });
    return out;
  }

  private emitPeers() {
    const slug = this.slug();
    this.onPeers?.(this.peers().filter((p) => p.map === slug));
  }

  // ---------- 面板 ----------

  shareLink(): string {
    const k = this.store.room?.key;
    if (!k) return "";
    const u = new URL(location.href);
    u.hash = `${this.slug()};room=${k}`;
    return u.href;
  }

  async create(carry: boolean) {
    const marks = carry ? this.store.forMap(this.slug()) : [];
    this.currentTitle = "私密房间";
    await this.store.joinRoom(newRoomKey(), marks);
    this.onRoomChange?.();
  }

  async createPublic(title: string, carry: boolean) {
    const marks = carry ? this.store.forMap(this.slug()) : [];
    try {
      const r = await fetch(new URL("ws/lobby", location.href), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = (await r.json()) as { key: string; title: string };
      this.currentTitle = d.title;
      await this.store.joinRoom(d.key, marks);
      this.onRoomChange?.();
    } catch (e) {
      alert(`创建公开房间失败：未连接同步服务（${(e as Error).message}）`);
    }
  }

  async refreshLobby() {
    const listEl = document.getElementById("roomLobbyList");
    if (!listEl) return;
    try {
      const r = await fetch(new URL("ws/lobby", location.href), { cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = (await r.json()) as { rooms?: LobbyRoom[] };
      this.lobbyRooms = d.rooms ?? [];
      if (this.store.room) {
        const hit = this.lobbyRooms.find((x) => x.id === this.store.room?.id);
        if (hit) {
          this.currentTitle = hit.title;
          const t = document.getElementById("roomCurTitle");
          if (t) t.textContent = hit.title;
        }
      }
      if (!this.lobbyRooms.length) {
        listEl.innerHTML = `<div class="lobby-empty">暂无公开房间，可在下方新建</div>`;
        return;
      }
      listEl.innerHTML = this.lobbyRooms
        .map((rm) => {
          const onlineTxt = rm.online > 0 ? `<span class="online">${rm.online} 人在线</span>` : `<span>空闲</span>`;
          const rpTxt = rm.replay
            ? ` · 复盘${rm.replay.mapSlug ? ` ${esc(this.mapName(rm.replay.mapSlug))}` : ""}${rm.replay.fightId ? ` #${rm.replay.fightId}` : ""}`
            : "";
          return `<div class="lobby-row">
            <div class="lobby-info">
              <b>${esc(rm.title)}${rm.builtin ? `<em class="tag">默认</em>` : ""}</b>
              <small>${onlineTxt}${rpTxt}</small>
            </div>
            <button type="button" data-join-key="${rm.key}" data-join-title="${esc(rm.title)}">进入</button>
          </div>`;
        })
        .join("");
    } catch {
      listEl.innerHTML = `<div class="lobby-empty">未检测到本地或远端同步服务（运行 <code>cd server &amp;&amp; npm start</code> 即可启用大厅与联机）</div>`;
    }
  }

  async join(key: string, title = "") {
    if (this.store.room?.key === key) return;
    this.currentTitle = title || this.lobbyRooms.find((x) => x.key === key)?.title || "";
    await this.store.joinRoom(key);
    this.onRoomChange?.();
  }

  leave() {
    this.currentTitle = "";
    this.store.leaveRoom();
    this.onRoomChange?.();
    void this.refreshLobby();
  }

  private bindUI() {
    const nameEl = $<HTMLInputElement>("roomName");
    nameEl.value = this.name;
    nameEl.onchange = () => {
      this.name = nameEl.value.trim().slice(0, 16) || this.name;
      nameEl.value = this.name;
      this.awareness?.setLocalStateField("user", { name: this.name, color: this.color });
      this.save({ name: this.name, color: this.color });
    };
    $("roomBtn").onclick = () => {
      const opening = $("roomPanel").hidden;
      $("roomPanel").hidden = !opening;
      this.renderPanel();
      if (opening) void this.refreshLobby();
    };
    $("roomRefresh").onclick = () => void this.refreshLobby();
    $("roomLobbyList").onclick = (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-join-key]");
      if (!b) return;
      void this.join(b.dataset.joinKey!, b.dataset.joinTitle || "");
    };
    $("roomCreatePub").onclick = () => {
      const input = $<HTMLInputElement>("roomPubTitle");
      void this.createPublic(input.value, $<HTMLInputElement>("roomCarry").checked);
      input.value = "";
    };
    $("roomCreate").onclick = () => this.create($<HTMLInputElement>("roomCarry").checked);
    $("roomJoin").onclick = () => {
      const k = parseRoomKey($<HTMLInputElement>("roomJoinKey").value);
      if (!k) return alert("没认出房间密钥：请粘贴完整的房间链接，或 32 位的房间密钥");
      this.join(k);
    };
    $("roomCopy").onclick = async () => {
      const link = this.shareLink();
      try {
        await navigator.clipboard.writeText(link);
        $("roomCopy").textContent = "已复制";
      } catch {
        $<HTMLInputElement>("roomLink").select();
        $("roomCopy").textContent = "请手动复制";
      }
      setTimeout(() => ($("roomCopy").textContent = "复制"), 1500);
    };
    $("roomSummon").onclick = () => {
      this.summon();
      const b = $("roomSummon");
      b.textContent = "已召集";
      setTimeout(() => (b.textContent = "召集大家到我这里"), 1500);
    };
    $("roomMembers").onclick = (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-id]");
      if (!b) return;
      const id = Number(b.dataset.id);
      if (this.following === id) this.stopFollow();
      else this.follow(id);
    };
    $("lectureToggle").onclick = () => this.store.toggleLecture();
    $("followBar").querySelector("button")!.onclick = () => {
      if (this.store.isLecturer) this.store.toggleLecture();
      else if (this.store.watchingLecture && this.following === null) this.follow(this.store.lecturer!);
      else this.stopFollow();
    };
    $("summonToast").onclick = (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-a]");
      if (!b) return;
      const id = Number($("summonToast").dataset.id);
      this.hideToast();
      const p = this.peer(id);
      if (!p) return;
      if (b.dataset.a === "follow") this.follow(id);
      else if (b.dataset.a === "go") {
        this.lastFollowView = "";
        this.applyFollow(p);
      }
    };
    $("roomLeave").onclick = () => {
      if (confirm("离开房间？房间里的内容会保留，之后用同一个链接还能回来。")) this.leave();
    };
    this.renderPanel();
  }

  renderPanel() {
    const inRoom = !!this.store.room;
    $("roomLocal").hidden = inRoom;
    $("roomIn").hidden = !inRoom;
    const ct = document.getElementById("roomCurTitle");
    if (ct) ct.textContent = this.currentTitle || "多人房间";
    $<HTMLInputElement>("roomLink").value = this.shareLink();
    this.renderStatus();
    this.renderLecture();
    this.renderMembers();
  }

  private renderStatus() {
    const s = this.store.status;
    const text = { local: "本地方案", connecting: "连接中…", connected: "已连接", disconnected: "已断开，重连中…" }[s];
    $("roomStatus").textContent = text;
    $("roomBtn").dataset.status = s;
    $("roomBtn").title = this.store.room ? `房间：${text}` : "多人房间";
  }

  private renderLecture() {
    const { isLecturer, watchingLecture, lectureReady, provider } = this.store;
    const btn = $<HTMLButtonElement>("lectureToggle");
    btn.hidden = watchingLecture;
    btn.disabled = !lectureReady || !provider?.synced;
    const label = isLecturer ? "结束讲解" : "开始讲解";
    if (btn.textContent !== label) btn.textContent = label;
    btn.classList.toggle("primary", !isLecturer);
    const hint = $("lectureHint");
    const text = isLecturer ? "你是讲解师 · 由你控制回放与镜头"
      : watchingLecture ? `讲解师 · ${this.peer(this.store.lecturer!)?.name ?? "连接中…"}`
      : !provider?.synced ? "等待房间连接…" : !lectureReady ? "当前服务器未启用讲解式"
      : "讲解师控制回放，其他人自动跟随镜头";
    if (hint.textContent !== text) hint.textContent = text;
    $("roomSummon").hidden = isLecturer || watchingLecture;
  }

  private memberHtml = "";

  private renderMembers() {
    const list = $("roomMembers");
    if (!this.store.room) {
      this.memberHtml = "";
      list.innerHTML = "";
      return;
    }
    const me = `<li><i style="background:${this.color}"></i>${esc(this.name)}（我）${this.store.isLecturer ? " · 讲解师" : ""}</li>`;
    const peers = this.peers();
    const html = me + peers.map((p) => {
      const where = p.map && p.map !== this.slug() ? ` · ${esc(this.mapName(p.map))}` : "";
      if (this.store.lecturer !== null)
        return `<li><i style="background:${p.color}"></i>${esc(p.name)}<small>${this.store.lecturer === p.id ? "讲解师" : where}</small></li>`;
      const on = this.following === p.id;
      return `<li><i style="background:${p.color}"></i>${esc(p.name)}<small>${where}</small><button data-id="${p.id}" class="${on ? "on" : ""}" title="画面跟着对方走：换图、移动、缩放都同步">${on ? "跟随中" : "跟随"}</button></li>`;
    }).join("");
    if (html !== this.memberHtml) {
      this.memberHtml = html;
      list.innerHTML = html;
      $("roomCount").textContent = String(peers.length + 1);
    }
  }

  private renderFollow() {
    const bar = $("followBar");
    const p = this.following !== null ? this.peer(this.following) : undefined;
    const { isLecturer, watchingLecture, lecturer } = this.store;
    const detached = watchingLecture && this.following === null;
    bar.hidden = lecturer === null && !p;
    this.renderLecture();
    if (bar.hidden) return;
    const color = lecturer !== null ? "var(--accent)" : p!.color;
    $("stage").style.setProperty("--follow", color);
    bar.style.setProperty("--c", color);
    bar.classList.toggle("lecture", lecturer !== null);
    bar.classList.toggle("speaker", isLecturer);
    bar.classList.toggle("detached", detached);
    const title = isLecturer ? "讲解式 · 你是讲解师"
      : watchingLecture ? `讲解师 · ${this.peer(lecturer!)?.name ?? "连接中…"}` : `正在跟随 ${p!.name}`;
    const hint = isLecturer ? "你控制回放与镜头" : detached ? "自由观察 · 进度同步"
      : watchingLecture ? "拖动或按 Esc 暂离镜头" : "拖动画面或按 Esc 退出";
    const action = isLecturer ? "结束讲解" : detached ? "跟回讲解师" : watchingLecture ? "自由观察" : "退出跟随";
    for (const [selector, text] of [["span", title], ["small", hint], ["button", action]]) {
      const el = bar.querySelector(selector)!;
      if (el.textContent !== text) el.textContent = text;
    }
  }

  private showSummon(p: Peer) {
    const el = $("summonToast");
    el.dataset.id = String(p.id);
    el.classList.remove("plain");
    el.style.setProperty("--c", p.color);
    const where = p.summon && p.summon.map !== this.slug() ? `去「${this.mapName(p.summon.map)}」看` : "过来看";
    el.querySelector("span")!.textContent = `${p.name} 召集大家${where}`;
    el.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.hideToast(), 20000);
  }

  private toast(text: string) {
    const el = $("summonToast");
    el.dataset.id = "";
    el.querySelector("span")!.textContent = text;
    el.classList.add("plain");
    el.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.hideToast(), 4000);
  }

  private hideToast() {
    const el = $("summonToast");
    el.hidden = true;
    el.classList.remove("plain");
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = null;
  }
}
