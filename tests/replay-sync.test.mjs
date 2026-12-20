import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readVarString, readVarUint } from "lib0/decoding";
import { chatRequest, subscribeChat } from "../src/chat-protocol.ts";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { downloadReplay } from "../src/replay-sync.ts";

test("下载中断后绕过缓存重试一次", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    calls.push(options.cache);
    return calls.length === 1 ? new Response(null, { status: 503 }) : new Response("ok");
  });
  const result = await downloadReplay("/replay", "key", new AbortController().signal, () => {});
  assert.equal(Buffer.from(result).toString(), "ok");
  assert.deepEqual(calls, ["no-cache", "reload"]);
});

test("切换房间后取消重试", async (t) => {
  const abort = new AbortController();
  const request = t.mock.method(globalThis, "fetch", async () => {
    abort.abort();
    throw new TypeError("disconnected");
  });
  await assert.rejects(downloadReplay("/replay", "key", abort.signal, assert.fail), { name: "AbortError" });
  assert.equal(request.mock.callCount(), 1);
});

async function startRoom(t) {
  const data = await mkdtemp(join(tmpdir(), "sandbox-test-"));
  const child = spawn(process.execPath, ["server/server.mjs"], {
    env: { ...process.env, PORT: "0", DATA_DIR: data },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit");
      child.kill();
      await closed;
    }
    await rm(data, { force: true, recursive: true });
  });
  const [line] = await once(child.stdout, "data");
  const port = /端口 (\d+)/.exec(line.toString())[1];
  const key = randomBytes(16).toString("hex");
  const id = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return { port, key, id, data };
}

test("回放下载先校验房间，文件未变时返回 304，过期时提示重新上传", { timeout: 10000 }, async (t) => {
  const { port, key, id, data } = await startRoom(t);
  const url = `http://127.0.0.1:${port}/ws/replays/${id}`;
  const headers = { "x-room-key": key };
  // 这里只验证传输和条件请求，不需要真实玩家的回放。
  const body = Buffer.from("PK" + "0".repeat(32));
  const upload = await fetch(url, { method: "POST", headers, body });
  assert.equal(upload.status, 200);
  const { fileId } = await upload.json();
  const file = `${url}/${fileId}`;
  const first = await fetch(file, { headers });
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  assert.equal(first.headers.get("etag"), `"${fileId}"`);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), body);
  const conditional = { ...headers, "if-none-match": first.headers.get("etag") };
  assert.equal((await fetch(file, { headers: conditional })).status, 304);
  assert.equal((await fetch(file, { headers: { "if-none-match": conditional["if-none-match"] } })).status, 403);
  await rm(join(data, "replays", `${fileId}.replay.zip`));
  assert.equal((await fetch(file, { headers: conditional })).status, 404);
  await assert.rejects(downloadReplay(file, key, new AbortController().signal, assert.fail), /重新上传/);
});

async function waitFor(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`未收到预期的房间状态 ${check}`);
}

test("讲解式只有一个讲解师，听众可标绘，换人及断线后解除限制", { timeout: 15000 }, async (t) => {
  const { port, key, id } = await startRoom(t);
  async function connect() {
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/ws`, id, doc, {
      protocols: ["ba-sandbox", `k${key}`], disableBc: true,
    });
    provider.awareness.setLocalStateField("user", { name: "测试成员" });
    const client = {
      id: doc.clientID, replay: doc.getMap("replay"), marks: doc.getMap("marks"),
      send: (action) => provider.ws.send(new Uint8Array([4, action])),
      disconnect: () => provider.disconnect(),
      lecturer: undefined, replies: 0,
    };
    t.after(() => { provider.destroy(); doc.destroy(); });
    provider.messageHandlers[4] = (_, decoder) => {
      client.lecturer = readVarUint(decoder) - 1;
      client.replies++;
    };
    await waitFor(() => provider.synced);
    client.send(0);
    await waitFor(() => client.replies > 0);
    return client;
  }
  const a = await connect(), b = await connect();
  a.send(1);
  await waitFor(() => a.lecturer === a.id && b.lecturer === a.id);
  const replies = b.replies;
  b.send(1);
  b.send(2);
  await waitFor(() => b.replies >= replies + 2);
  assert.equal(b.lecturer, a.id);
  const c = await connect();
  assert.equal(c.lecturer, a.id);
  a.replay.set("baseTMs", 42000);
  await waitFor(() => b.replay.get("baseTMs") === 42000);
  // 模拟旧版听众同时改进度与标绘。服务器只应允许标绘同步。
  b.replay.doc.transact(() => {
    b.replay.set("baseTMs", 90000);
    b.replay.set("playing", true);
    b.marks.set("note", "一起看这里");
  });
  await waitFor(() => a.marks.has("note") && c.marks.has("note") && b.replay.get("baseTMs") === 42000);
  for (const peer of [a, b, c]) {
    assert.equal(peer.replay.get("baseTMs"), 42000);
    assert.equal(peer.replay.has("playing"), false);
  }
  a.send(2);
  await waitFor(() => b.lecturer === -1);
  b.send(1);
  await waitFor(() => a.lecturer === b.id);
  b.disconnect();
  await waitFor(() => a.lecturer === -1 && c.lecturer === -1);
  c.replay.set("baseTMs", 62000);
  await waitFor(() => a.replay.get("baseTMs") === 62000);
});

test("房间聊天支持讲解师和听众，独立于回放，历史隔离且房空清除", { timeout: 15000 }, async t => {
  const { port, key } = await startRoom(t);
  async function connect(name, roomKey = key) {
    const roomId = createHash("sha256").update(roomKey).digest("hex").slice(0, 32);
    const doc = new Y.Doc();
    const p = new WebsocketProvider(`ws://127.0.0.1:${port}/ws`, roomId, doc, {
      protocols: ["ba-sandbox", `k${roomKey}`], disableBc: true,
    });
    const close = () => {
      if (doc.isDestroyed) return;
      p.destroy();
      doc.destroy();
    };
    t.after(close);
    p.awareness.setLocalStateField("user", { name, color: "#3dd6c6" });
    const events = [];
    let lecturer;
    p.messageHandlers[4] = (_, dec) => { lecturer = readVarUint(dec) - 1; };
    p.messageHandlers[5] = (_, dec) => events.push(JSON.parse(readVarString(dec)));
    p.on("sync", synced => { if (synced) subscribeChat(p); });
    await waitFor(() => events.length);
    return {
      p, doc, events, close,
      async lecture() {
        p.ws.send(new Uint8Array([4, 1]));
        await waitFor(() => lecturer === doc.clientID);
      },
      async say(text, time = null) {
        const before = events.length;
        p.ws.send(chatRequest(text, time));
        await waitFor(() => events.length > before);
        return events.at(-1);
      },
    };
  }
  const a = await connect("甲"), b = await connect("乙");
  const other = await connect("丙", randomBytes(16).toString("hex"));
  assert.deepEqual(a.events[0].history, []);
  await a.lecture();
  a.doc.getMap("replay").set("fileId", "test-replay");
  a.doc.getMap("replay").set("baseTMs", 42000);
  await waitFor(() => b.doc.getMap("replay").get("baseTMs") === 42000);
  const state = Y.encodeStateAsUpdate(a.doc);
  const first = await b.say(" 总座高见 ", 42);
  await waitFor(() => a.events.length === 2);
  assert.deepEqual(a.events.at(-1), first);
  assert.equal(first.message.text, "总座高见");
  assert.equal(first.message.name, "乙");
  assert.equal(first.message.lecturer, false);
  assert.equal(first.message.replay, 42);
  const reply = await a.say("收到", 0);
  await waitFor(() => b.events.length === 3);
  assert.equal(reply.message.lecturer, true);
  assert.equal(reply.message.replay, 0);
  assert.deepEqual(Y.encodeStateAsUpdate(a.doc), state);
  assert.equal(other.events.length, 1);
  assert.ok((await b.say("  ")).error);
  assert.ok((await b.say("字".repeat(201))).error);
  const late = await connect("丁");
  assert.deepEqual(late.events[0].history, [first.message, reply.message]);
  b.p.disconnect();
  await a.say("稍等");
  b.p.connect();
  await waitFor(() => b.events.at(-1).history?.length === 3);
  for (let i = 0; i < 5; i++) {
    const event = await b.say("好活");
    assert.ok(event.message, event.error);
  }
  assert.match((await b.say("好活")).error, /太快/);
  // 每个连接各发 5 条，覆盖历史上限，确保新成员只收到最后 50 条。
  for (let i = 0; i < 10; i++) {
    const peer = await connect("测试成员" + i);
    for (let j = 0; j < 5; j++) await peer.say(String(i * 5 + j));
    peer.close();
  }
  const last = await connect("新成员");
  assert.deepEqual(last.events[0].history.map(m => m.text), Array.from({ length: 50 }, (_, i) => String(i)));
  for (const client of [a, b, late, last]) client.p.disconnect();
  for (let i = 0; i < 100; i++) {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    if (health.connections === 1) break;
    await delay(10);
  }
  assert.deepEqual((await connect("戊")).events[0].history, []);
});
