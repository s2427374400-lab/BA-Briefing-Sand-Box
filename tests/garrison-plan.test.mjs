import assert from "node:assert/strict";
import { test } from "node:test";
import { planGarrisonBadges } from "../src/replay-garrison.ts";

/** 测试用小队：s(netId, 玩家, 阵营, 进入秒, 型号) */
const s = (netId, clientId, team, entrySec, unitId = 1) => ({ netId, unitId, clientId, team, entryMs: entrySec * 1000 });
const ids = (list) => list.map((x) => x.netId);

test("两阵营争夺：两阵营各一组（team 0 左 / team 1 右），各按自身最后进入者配色", () => {
  // A 阵营：A0(10) 的 a1 先入楼；B 阵营：B0(20) 的 b1 后入
  const plans = planGarrisonBadges([s(1, 10, 0, 10), s(2, 20, 1, 20)]);
  assert.equal(plans.length, 2);
  assert.deepEqual(ids(plans[0].displayed), [1]);
  assert.equal(plans[0].colorClientId, 10);
  assert.equal(plans[0].colorTeam, 0);
  assert.deepEqual(ids(plans[0].folded), []);
  assert.equal(plans[0].foldInName, true);
  assert.deepEqual(ids(plans[1].displayed), [2]);
  assert.equal(plans[1].colorClientId, 20);
  assert.equal(plans[1].colorTeam, 1);
  assert.equal(plans[1].foldInName, true);
});

test("两阵营：A0 追加同型号 a2 → A 组显示合并组（人数相加）、名称不折叠、配色不变", () => {
  const plans = planGarrisonBadges([s(1, 10, 0, 10), s(2, 20, 1, 20), s(3, 10, 0, 30)]);
  assert.deepEqual(ids(plans[0].displayed), [1, 3]); // a1 + a2 同玩家同型号合并
  assert.deepEqual(ids(plans[0].folded), []);
  assert.equal(plans[0].colorClientId, 10); // A0 配色不变
  assert.equal(plans[0].foldInName, true);
  assert.deepEqual(ids(plans[1].displayed), [2]);
  assert.equal(plans[1].colorClientId, 20);
});

test("两阵营：A0 追加不同型号 a2 → A 组显示 a2、a1 折叠 +1，配色仍 A0", () => {
  const plans = planGarrisonBadges([s(1, 10, 0, 10, 1), s(2, 20, 1, 20, 2), s(3, 10, 0, 30, 3)]);
  assert.deepEqual(ids(plans[0].displayed), [3]);
  assert.deepEqual(ids(plans[0].folded), [1]);
  assert.equal(plans[0].colorClientId, 10);
});

test("两阵营：B1(21) 投入 c1 → B 组显示 c1、b1 折叠为 +1、配色改为 B1；A 组不变", () => {
  // 楼内：A0 的 a1(1)、a2(3)；B0 的 b1(2)；B1 的 c1(4) 最后进入
  const plans = planGarrisonBadges([s(1, 10, 0, 10, 1), s(2, 20, 1, 20, 2), s(3, 10, 0, 30, 3), s(4, 21, 1, 40, 4)]);
  assert.equal(plans.length, 2);
  // A 组：A 阵营最后进入者仍是 A0 的 a2(3)（不同型号），a1 折叠；配色仍 A0
  assert.deepEqual(ids(plans[0].displayed), [3]);
  assert.deepEqual(ids(plans[0].folded), [1]);
  assert.equal(plans[0].colorClientId, 10);
  assert.equal(plans[0].foldInName, true);
  // B 组：B 阵营最后进入者 = B1 的 c1(4)，b1 折叠；配色改为 B1
  assert.deepEqual(ids(plans[1].displayed), [4]);
  assert.deepEqual(ids(plans[1].folded), [2]);
  assert.equal(plans[1].colorClientId, 21);
  assert.equal(plans[1].foldInName, true);
});

test("两阵营：B1 之后 B0 又加入 b2（不同玩家、不同型号）→ B 组显示 b2、其余（b1+c1）折叠，配色改回 B0", () => {
  const plans = planGarrisonBadges([s(1, 10, 0, 10, 1), s(2, 20, 1, 20, 2), s(4, 21, 1, 40, 4), s(5, 20, 1, 50, 5)]);
  assert.deepEqual(ids(plans[1].displayed), [5]);
  assert.deepEqual(ids(plans[1].folded), [2, 4]);
  assert.equal(plans[1].colorClientId, 20);
  assert.deepEqual(ids(plans[0].displayed), [1]);
  assert.equal(plans[0].colorClientId, 10);
});

test("两阵营：同阵营不同玩家同型号不合并（B0 的 b1 与 B1 的同型号 c1 分属两组显示/折叠）", () => {
  const plans = planGarrisonBadges([s(1, 10, 0, 10, 1), s(2, 20, 1, 20, 7), s(3, 21, 1, 30, 7)]);
  // B 组：B1 的 c1 显示、B0 的 b1 折叠（同型号但不同玩家，不合并不相加）
  assert.deepEqual(ids(plans[1].displayed), [3]);
  assert.deepEqual(ids(plans[1].folded), [2]);
  assert.equal(plans[1].colorClientId, 21);
});

test("单玩家：同型号合并组（≤2 类各一枚）", () => {
  const plans = planGarrisonBadges([s(1, 10, 0, 10, 1), s(2, 10, 0, 20, 1), s(3, 10, 0, 30, 2)]);
  assert.equal(plans.length, 2);
  assert.deepEqual(ids(plans[0].displayed), [1, 2]);
  assert.deepEqual(ids(plans[0].folded), []);
  assert.deepEqual(ids(plans[1].displayed), [3]);
  assert.equal(plans[0].colorClientId, 10);
  assert.equal(plans[0].foldInName, false);
});

test("单玩家 ≥3 类：已有折叠 +N 在前、后进入的一支单独在后", () => {
  const plans = planGarrisonBadges([s(1, 10, 0, 10, 1), s(2, 10, 0, 20, 2), s(3, 10, 0, 30, 3), s(4, 10, 0, 40, 4)]);
  assert.equal(plans.length, 2);
  assert.deepEqual(ids(plans[0].displayed), []);
  assert.deepEqual(ids(plans[0].folded), [1, 2, 3]);
  assert.deepEqual(ids(plans[1].displayed), [4]);
  assert.deepEqual(ids(plans[1].folded), []);
  assert.equal(plans[0].foldInName, false);
});

test("同阵营多玩家（无敌对阵营）：每方玩家一组、最多 2 组，多出来的玩家并入第 2 组折叠；配色跟随最后进入者", () => {
  // 玩家 10 两支（同型号合并）；玩家 20 一支；玩家 30 一支（并入第 2 组折叠）
  const plans = planGarrisonBadges([s(1, 10, 0, 10, 1), s(2, 10, 0, 15, 1), s(3, 20, 0, 20, 2), s(4, 30, 0, 25, 3)]);
  assert.equal(plans.length, 2);
  // 第 1 组 = 最后进入的玩家 30（c1 单独显示）— 玩家组按各自最后进入时间倒序
  assert.deepEqual(ids(plans[0].displayed), [4]);
  // 第 2 组 = 玩家 20 的 b1 显示，其余（玩家 10 的两支，+加入的玩家组按顺序并入第 2 组）
  assert.deepEqual(ids(plans[1].displayed), [3]);
  assert.deepEqual(ids(plans[1].folded), [1, 2]);
  assert.equal(plans[0].colorClientId, 30);
  assert.equal(plans[1].colorClientId, 30);
  assert.equal(plans[0].foldInName, false);
});
