import assert from "node:assert/strict";
import { test } from "node:test";
import { activityBins } from "../src/replay-activity.ts";
import { DEFAULT_REPLIES, cleanReplies, loadReplies, MAX_REPLIES, REPLIES_KEY } from "../src/quick-replies.ts";

test("快捷语保留自定义顺序，去空去重，支持清空和恢复默认", () => {
  assert.deepEqual(cleanReplies([" 我军败了 ", "优势在我", "", "我军败了", 5, "a".repeat(25)]), ["我军败了", "优势在我"]);
  assert.equal(cleanReplies(Array.from({ length: 60 }, (_, i) => String(i))).length, MAX_REPLIES);
  assert.deepEqual(loadReplies(), DEFAULT_REPLIES);
  try {
    let raw = JSON.stringify(["测试", "总座高见"]);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: key => key === REPLIES_KEY ? raw : null,
    }});
    assert.deepEqual(loadReplies(), ["测试", "总座高见"]);
    raw = "[]";
    assert.deepEqual(loadReplies(), []);
    raw = "{";
    assert.deepEqual(loadReplies(), DEFAULT_REPLIES);
  } finally {
    delete globalThis.localStorage;
  }
});

test("时间轴按战报口径统计，排除同队事件，包含边界和最后一刻", () => {
  const end = 46 * 60000 + 320;
  const kills = [[0, 0, 1], [29999, 1, 0], [30000, 1, 0], [50000, 1, 1], [end, 0, 1]]
    .map(([t, killerTeam, victimTeam]) => ({ t, killerTeam, victimTeam }));
  const changes = [{ t: 30000, owner: -1 }, { t: end, owner: 0 }];
  const bins = activityBins(end, kills, changes);
  assert.equal(bins.length, 92);
  assert.deepEqual(bins[0].kills, [1, 1]);
  assert.deepEqual(bins[1].kills, [0, 1]);
  assert.deepEqual(bins[1].changes, [changes[0]]);
  assert.equal(bins.at(-1).to, end);
  assert.deepEqual(bins.at(-1).kills, [1, 0]);
  assert.deepEqual(bins.at(-1).changes, [changes[1]]);
  assert.equal(activityBins(0, [], []).length, 1);
  assert.ok(activityBins(9000000, [], []).length <= 120);
});
