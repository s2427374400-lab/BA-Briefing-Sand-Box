import "./chat.css";
import { readGridMessage } from "./grid";
import { readVarString } from "lib0/decoding";
import { CHAT, chatRequest, subscribeChat } from "./chat-protocol";
import { cleanReplies, loadReplies, DEFAULT_REPLIES, MAX_LENGTH, MAX_REPLIES, REPLIES_KEY } from "./quick-replies";
import type { Store } from "./store";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

interface Message {
  seq: number;
  id: number;
  name: string;
  color: string;
  text: string;
  at: number;
  lecturer: boolean;
  replay: number | null;
}

type ChatEvent = { history: Message[] } | { message: Message } | { error: string };

// 仅用房间连接收发，不写入 Y.Doc、撤销栈或浏览器存储。
export class RoomChat {
  private panel = $("chatPanel");
  private button = $("chatBtn");
  private log = $("chatLog");
  private input = $<HTMLInputElement>("chatInput");
  private sendButton = $<HTMLButtonElement>("chatSend");
  private replies = loadReplies();
  private editor = $("replyEditor");
  private ready = false;
  private unread = 0;
  private lastSeq = 0;
  private pending: string | null = null;
  private handshakeTimer = 0;
  formatGrid?: (text: string) => string | null;
  onGrid?: (code: string, map: string, author?: string) => void;
  onGridError?: (error: string) => void;
  private sendingGrid = false;

  constructor(private store: Store, private replaySecond: () => number | null) {
    this.renderReplies();
    this.bindReplyEditor();
    this.button.onclick = () => this.toggle(!!this.panel.hidden);
    $("chatClose").onclick = () => this.toggle(false);
    $("chatLatest").onclick = () => this.toBottom();
    this.log.onscroll = () => {
      if (!this.panel.hidden && this.editor.hidden && this.atBottom()) this.setUnread(0);
    };
    this.panel.onkeydown = e => {
      // 聊天时不触发回放空格、镜头移动、Shift 平移或 Esc 退出跟随。
      e.stopPropagation();
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        if (!this.editor.hidden) this.closeEditor();
        else this.toggle(false);
      }
      if (e.key === "Enter" && e.target === this.input) {
        e.preventDefault();
        if (!e.repeat) this.send(this.input.value);
      }
    };
    this.button.onkeydown = e => e.stopPropagation();
    this.input.oninput = () => this.updateButtons();
    this.sendButton.onclick = () => {
      this.send(this.input.value);
      this.input.focus();
    };
    store.onDocChange(() => this.attach());
    store.onStatus(status => {
      if (status !== "connected") this.offline();
    });
  }

  private renderReplies() {
    const box = $("chatQuick");
    box.replaceChildren();
    for (const phrase of this.replies) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = phrase;
      b.title = "点击立即发送「" + phrase + "」";
      b.onclick = () => this.send(phrase, true);
      box.append(b);
    }
    box.scrollTop = 0;
    this.updateButtons();
  }

  private closeEditor() {
    this.editor.hidden = true;
    this.toBottom();
    this.input.focus({ preventScroll: true });
  }

  private bindReplyEditor() {
    const list = $("replyList");
    const add = $<HTMLButtonElement>("replyAdd");
    const values = () => [...list.querySelectorAll("input")].map(el => el.value);
    const render = (items: string[], focus?: number) => {
      list.replaceChildren();
      $("replyCount").textContent = items.length + " / " + MAX_REPLIES;
      add.disabled = items.length >= MAX_REPLIES;
      items.forEach((value, i) => {
        const row = document.createElement("div");
        const field = document.createElement("input");
        field.value = value;
        field.maxLength = MAX_LENGTH;
        field.placeholder = "输入短句";
        field.autocomplete = "off";
        field.setAttribute("aria-label", "快捷语 " + (i + 1));
        row.append(field);
        const action = (label: string, icon: string, offset: number) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.title = label;
          btn.setAttribute("aria-label", label + "第 " + (i + 1) + " 条");
          btn.textContent = icon;
          btn.disabled = i + offset < 0 || i + offset >= items.length;
          btn.onclick = () => {
            const next = values();
            const [item] = next.splice(i, 1);
            if (offset) next.splice(i + offset, 0, item);
            render(next, Math.min(next.length - 1, i + offset));
          };
          row.append(btn);
        };
        action("上移", "↑", -1);
        action("下移", "↓", 1);
        action("删除", "×", 0);
        list.append(row);
      });
      if (focus !== undefined) list.querySelectorAll("input")[focus]?.focus();
      else list.scrollTop = 0;
    };
    $("editReplies").onclick = () => {
      this.editor.hidden = false;
      render(this.replies);
      (list.querySelector("input") ?? add).focus();
    };
    add.onclick = () => render([...values(), ""], list.childElementCount);
    $("replyCancel").onclick = () => this.closeEditor();
    $("replyReset").onclick = () => render(DEFAULT_REPLIES);
    $("replySave").onclick = () => {
      this.replies = cleanReplies(values());
      $("chatError").hidden = true;
      try {
        localStorage.setItem(REPLIES_KEY, JSON.stringify(this.replies));
      } catch {
        $("chatError").textContent = "浏览器无法保存，快捷语仅本次有效";
        $("chatError").hidden = false;
      }
      this.renderReplies();
      this.closeEditor();
    };
    addEventListener("storage", e => {
      if (e.key !== REPLIES_KEY && e.key !== null) return;
      this.replies = loadReplies();
      this.renderReplies();
    });
  }

  open() { this.toggle(true); }

  private toggle(open: boolean) {
    this.panel.hidden = !open;
    this.button.setAttribute("aria-expanded", String(open));
    if (open) {
      this.toBottom();
      if (this.editor.hidden) this.input.focus({ preventScroll: true });
      else $("replySave").focus();
    } else {
      this.input.blur();
      this.setUnread(this.unread);
    }
  }

  private offline() {
    clearTimeout(this.handshakeTimer);
    if (this.sendingGrid) this.onGridError?.("连接中断，报点未确认");
    this.sendingGrid = false;
    this.ready = false;
    this.pending = null;
    $("chatStatus").textContent = "正在连接…";
    this.updateButtons();
  }

  private attach() {
    this.offline();
    this.editor.hidden = true;
    this.input.value = "";
    this.log.replaceChildren();
    this.lastSeq = 0;
    this.setUnread(0);
    this.toggle(false);
    $("chatError").hidden = true;
    const p = this.store.provider;
    this.button.hidden = !p;
    if (!p) return;
    p.messageHandlers[CHAT] = (_, decoder) => {
      if (p !== this.store.provider) return;
      const event: ChatEvent = JSON.parse(readVarString(decoder));
      if ("history" in event) {
        clearTimeout(this.handshakeTimer);
        this.ready = true;
        $("chatStatus").textContent = "已连接";
        this.restore(event.history);
      } else if ("error" in event) {
        if (this.sendingGrid) this.onGridError?.(event.error);
        this.sendingGrid = false;
        this.pending = null;
        $("chatError").textContent = event.error;
        $("chatError").hidden = false;
      } else {
        const m = event.message;
        const mine = m.id === p.awareness.clientID;
        if (mine) {
          this.sendingGrid = false;
          if (this.pending === this.input.value) this.input.value = "";
          this.pending = null;
        }
        const follow = mine || (!this.panel.hidden && this.atBottom());
        this.append(m);
        // 仅实时消息短暂点亮格子，恢复历史记录时不重播。
        const point = readGridMessage(m.text);
        if (point) this.onGrid?.(point.code, point.mapName, mine ? "我" : m.name);
        if (follow && !this.panel.hidden && this.editor.hidden) this.toBottom();
        else if (!mine) this.setUnread(this.unread + 1);
      }
      this.updateButtons();
    };
    p.on("sync", synced => {
      if (!synced || this.store.provider !== p) return;
      subscribeChat(p);
      this.handshakeTimer = window.setTimeout(() => {
        if (!this.ready) $("chatStatus").textContent = "聊天暂不可用";
      }, 5000);
    });
  }

  private restore(history: Message[]) {
    const last = this.lastSeq;
    const missed = history.filter(m => m.seq > last && m.id !== this.store.provider?.awareness.clientID);
    this.log.replaceChildren();
    this.lastSeq = 0;
    for (const m of history) this.append(m);
    if (!this.panel.hidden) this.toBottom();
    else this.setUnread(last && history.length ? this.unread + missed.length : 0);
  }

  private updateButtons() {
    this.panel.dataset.ready = String(this.ready);
    const disabled = !this.ready || this.pending !== null;
    this.sendButton.disabled = disabled || !this.input.value.trim();
    for (const b of $("chatQuick").querySelectorAll("button")) b.disabled = disabled;
    $("chatEmpty").hidden = this.log.childElementCount > 0;
  }

  sendGrid(text: string) {
    if (!this.send(text, true)) this.onGridError?.(this.pending !== null ? "上一条消息发送中" : "聊天未连接，未发送报点");
  }

  private send(text: string, quick = false) {
    const ws = this.store.provider?.ws;
    if (!text.trim() || !this.ready || this.pending !== null || ws?.readyState !== WebSocket.OPEN) return false;
    const message = quick ? text : this.formatGrid?.(text) ?? text;
    this.sendingGrid = !!readGridMessage(message);
    ws.send(chatRequest(message, this.replaySecond()));
    // 等服务端回显再清空。快捷语不动正在编辑的草稿。
    this.pending = quick ? "" : text;
    $("chatError").hidden = true;
    this.updateButtons();
    return true;
  }

  private append(m: Message) {
    this.lastSeq = m.seq;
    const line = document.createElement("div");
    const time = document.createElement("time");
    const clock = new Date(m.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    time.dateTime = new Date(m.at).toISOString();
    if (m.replay === null) time.textContent = clock;
    else {
      const two = (n: number) => String(n).padStart(2, "0");
      time.textContent = "▶ " + two(Math.floor(m.replay / 60)) + ":" + two(m.replay % 60);
      time.title = "回放进度 · 发送于 " + clock;
    }
    line.append(time);
    const author = document.createElement("bdi");
    author.textContent = m.name;
    author.style.color = m.color;
    line.append(author);
    if (m.lecturer) {
      const tag = document.createElement("small");
      tag.textContent = "讲解师";
      line.append(tag);
    }
    const body = document.createElement("span");
    const point = readGridMessage(m.text);
    if (point) {
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "grid-link";
      jump.textContent = point.code;
      jump.title = "定位到 " + point.code;
      jump.onclick = () => this.onGrid?.(point.code, point.mapName);
      body.append(jump, " · " + point.mapName);
    } else body.textContent = m.text;
    line.append(body);
    this.log.append(line);
    if (this.log.childElementCount > 50) this.log.firstElementChild?.remove();
  }

  private atBottom() {
    return this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 16;
  }

  private toBottom() {
    this.log.scrollTop = this.log.scrollHeight;
    this.setUnread(0);
  }

  private setUnread(n: number) {
    this.unread = Math.min(50, n);
    $("chatBadge").hidden = !n || !this.panel.hidden;
    $("chatBadge").textContent = n >= 50 ? "50+" : String(n);
    $("chatLatest").hidden = !n || this.panel.hidden;
    $("chatLatest").textContent = `↓ ${this.unread} 条新消息`;
  }
}
