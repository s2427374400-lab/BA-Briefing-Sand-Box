import { createEncoder, toUint8Array, writeVarString, writeVarUint } from "lib0/encoding";
import type { WebsocketProvider } from "y-websocket";

export const CHAT = 5;

export function subscribeChat(provider: WebsocketProvider) {
  // 断线后服务端会移除同一 clientID 的旧状态。重新广播并递增时钟，
  // 否则快速重连时名称和成员身份要等下一次心跳才能恢复。
  provider.awareness.setLocalState(provider.awareness.getLocalState());
  provider.ws?.send(new Uint8Array([CHAT, 0]));
}

export function chatRequest(text: string, replaySecond: number | null) {
  const enc = createEncoder();
  writeVarUint(enc, CHAT);
  writeVarUint(enc, 1);
  // 0 表示没有共享回放，1 表示 00:00。
  writeVarUint(enc, (replaySecond ?? -1) + 1);
  writeVarString(enc, text.trim());
  return toUint8Array(enc);
}
