import assert from "node:assert/strict";
import { test } from "node:test";
import {
  forEachGalaxyVarEntity,
  initialStatus,
  readComponentFrame,
  readUnitStatusVars,
  statusAt,
} from "../src/unit-status.ts";

const f32 = (v) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, v, true);
  return b;
};

function varint(v) {
  const out = [];
  while (v >= 128) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v & 0x7f);
  return out;
}

test("statusAt 压制阈值：徒步 0.4 / 其他 0.5 进 1 级，0.8 进 2 级", () => {
  const track = {
    maxHealth: 10,
    maxStress: 1000,
    health: [[0, 10]],
    stress: [[0, 400], [100, 500], [200, 800]],
    components: [[0, 0, 0, 0, 0]],
  };
  assert.equal(statusAt(track, true, 0).stressLevel, 1);
  assert.equal(statusAt(track, false, 0).stressLevel, 0);
  assert.equal(statusAt(track, false, 100).stressLevel, 1);
  assert.equal(statusAt(track, true, 200).stressLevel, 2);
  assert.equal(statusAt(track, true, 200).health, 10);
  assert.deepEqual(statusAt(track, true, 200).components, [0, 0, 0, 0, 0]);
  assert.equal(statusAt(track, true, 200).stressImmune, false);
  const immune = { ...track, maxStress: 0 };
  const st = statusAt(immune, true, 0);
  assert.equal(st.stressRatio, null);
  assert.equal(st.stressLevel, null);
  assert.equal(st.stressImmune, true);
});

test("initialStatus 读取出生描述字段并套用装甲改装", () => {
  // field 6 (float32) = 12.0；field 17 重复项：enum 2 = Targeting、等级 1
  const desc = new Uint8Array([
    0x35, ...f32(12),
    0x8a, 0x01, 0x04, 0x08, 0x02, 0x10, 0x01,
  ]);
  const def = initialStatus(desc, 195, [426], 3433);
  assert.equal(def.maxHealth, 10);
  assert.equal(def.maxStress, 1000);
  assert.deepEqual(def.health, [[3433, 12]]);
  assert.deepEqual(def.stress, [[3433, 0]]);
  assert.deepEqual(def.components, [[3433, 1, 0, 0, 0]]);
  const armored = initialStatus(desc, 195, [426, 428], 3433);
  assert.equal(armored.maxHealth, 12);
});

test("GalaxyVarsFrame 解析血量/压制，02 18 解析部件等级并可清空", () => {
  const net = 493782;
  const netBytes = varint(net * 2);
  const raw = new Uint8Array([0xa2, 0x01, 0x04, ...f32(7.5), 0x05, 0x04, ...f32(250)]);
  const body = [0x01, 0x04, 0x01, ...netBytes, raw.length, ...raw];
  const frame = new Uint8Array([0xdd, 0x00, body.length & 0xff, body.length >> 8, ...body]);
  const track = initialStatus(new Uint8Array([0x35, ...f32(10)]), 195, [], 1000);
  const seen = [];
  forEachGalaxyVarEntity(frame, (id, r) => {
    seen.push(id);
    readUnitStatusVars(r, 2000, track);
  });
  assert.deepEqual(seen, [net]);
  assert.deepEqual(track.health, [[1000, 10], [2000, 7.5]]);
  assert.deepEqual(track.stress, [[1000, 0], [2000, 250]]);

  const json = new TextEncoder().encode(JSON.stringify({ Targeting: 1, Loading: 0, Optics: 0, Mobility: 2 }));
  const inner = new Uint8Array([json.length, ...json]);
  const tail = [...netBytes, 0x00, inner.length + 1, ...inner];
  const comp = new Uint8Array([0x02, 0x18, tail.length & 0xff, tail.length >> 8, ...tail]);
  readComponentFrame(comp, 3000, (id) => (id === net ? track : undefined));
  assert.deepEqual(track.components.at(-1), [3000, 1, 0, 0, 2]);
  const clearTail = [...netBytes, 0x00, 0x02, 0x00];
  const clear = new Uint8Array([0x02, 0x18, clearTail.length & 0xff, clearTail.length >> 8, ...clearTail]);
  readComponentFrame(clear, 4000, (id) => (id === net ? track : undefined));
  assert.deepEqual(track.components.at(-1), [4000, 0, 0, 0, 0]);
});
