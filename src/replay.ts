// 《断箭》1.3+ .replay.zip 二进制流解析器、时间轴采样与战报统计。
// 协议由 GameAssembly.dll / GalaxyCoreCommon + fight_*.replay.zip 实测验证。
import { FOREST, MIN_DETECT_DIST, type HeightField, type RubbleFootprint } from "./heightfield";
import type { Cap, MapEntry } from "./maps";
import type { Scenery } from "./scenery";
import { CAT_ORDER, optionIdsToMods, replaySmokeAmmo, resolveUnit, SPEC_SHORT, unitDef, type UnitDef } from "./units";
import {
  forEachGalaxyVarEntity,
  initialStatus,
  readComponentFrame,
  readUnitStatusVars,
  type StatusTrack,
} from "./unit-status";
import { ZipReader } from "./zip";

export interface ReplayHeader {
  clientVersion?: string;
  fightId: number;
  mapSceneName: string;
  mapName: string;
  mapId: number;
  durationMs: number;
  savedUtc: string;
  lobbyType: string;
  winnerTeam: number;
  eloLow: number;
  eloHigh: number;
}

/** 游戏内全部可玩专精 ID → 规范中文简写（统一复用 units.ts 的 SPEC_SHORT） */
export const SPEC_ZH: Record<number, string> = SPEC_SHORT;

export interface ReplayPlayer {
  id: number;
  name: string;
  /** 0 = Alpha, 1 = Bravo */
  team: 0 | 1;
  country: string;
  slotIdx: number;
  elo: number;
  specs: string[];
  unitsSpawned: number;
  kills: number;
  losses: number;
  killPts: number;
  lossPts: number;
}

export interface GarrisonEvent {
  t: number;
  inBuilding: boolean;
  inTransport: boolean;
}

export interface ReplayUnitTrack {
  netId: number;
  unitId: number;
  /** 回放原始武器/装备改装选项 ID 列表（来自 replay_model.json Details.UnitInfos.Options 或 0xd2 cdata） */
  optionIds: number[];
  /** 已映射成沙盘 units.json 的改装覆盖表（modId -> optionId），供 resolveUnit 还原真实改型名/武器/观瞄/装甲 */
  mods?: Record<number, number>;
  clientId: number;
  team: 0 | 1;
  cost: number;
  maxHp: number;
  spawnMs: number;
  despawnMs: number;
  /**
   * 被击毁的真实时刻（对齐后的开战基准毫秒）；未阵亡为 -1。
   * 与 despawnMs 区分：空中单位被击落后还会继续坠落几秒才 despawn（撞地），deathMs 才是「击毁」时刻。
   */
  deathMs: number;
  /** 0 = 存活至终局, 1 = 撤离/退还, 2 = 阵亡 */
  deathReason: number;
  killerNetId: number;
  /** 紧凑关键帧（沙盘坐标：x 向东, y = H - z 向南, elev = 世界高度, yaw = 沙盘绕 Y 朝向） */
  t: Uint32Array;
  x: Float32Array;
  y: Float32Array;
  elev: Float32Array;
  yaw: Float32Array;
  garrison: GarrisonEvent[];
  /** 单位状态轨迹（血量 / 压制 / 部件等级），时间与轨迹同为对齐后的开战基准毫秒 */
  status?: StatusTrack;
  /** 0xd1 0x00 雷达开关命令（[时间 ms, 1=开/0=关]），与 BA-Briefing SceneUnit.radar 同一数据源 */
  radar?: [number, number][];
}

export interface ReplayMissileTrack {
  netId: number;
  /** 发射者单位 netId（Missile cdata fn4）；0 = 未知 */
  sourceNetId: number;
  clientId: number;
  team: 0 | 1;
  spawnMs: number;
  despawnMs: number;
  /** 弹药 ID（Missile cdata: descriptor.bytes(3).bytes(1) → shot.int(3)，与 WeaponShot 的 weaponSlot 同表）；0 = 未知 */
  ammo: number;
  t: Uint32Array;
  x: Float32Array;
  y: Float32Array;
  elev: Float32Array;
}

/** 射弹种类（BA-Briefing models.ts 的 ProjectileKind） */
export type ProjectileKind = "missile" | "bomb" | "indirect" | "rocket" | "shell" | "bullet";

/** 弹药表一行（BA-Briefing src/import/tables.ts 的 AmmoRow） */
export interface ReplayAmmo {
  name: string;
  kind: ProjectileKind;
  /** Unity TrajectoryType：10 直射 / 20 高抛 / 30 迫击炮 / 40 火箭炮 / 110 导弹制导 / 200 巡航 / 300 弹道 / 400 航弹 */
  trajectory: number;
  /** 初速（米/秒） */
  speed: number;
  /** 杀伤半径（米）；0 = 无范围杀伤 */
  aoe: number;
}

// 弹药表：由 BA-Briefing src/import/tables.json 的 ammo 段生成（645 条，id → kind|trajectory|speed|aoe|name）。
// 弹药 ID 与回放里 WeaponShot.fn3 / Missile cdata 的弹药 ID 同一套编号。
const AMMO_RAW = `1|s|10|1050|0|M829A4 APFSDS
2|s|10|550|9|M830A1 HEAT
3|s|10|640|0|30x165mm AP
4|i|20|405|45|155mm HE-RAP
5|m|110|200|0|TOW-2A
6|i|30|400|25|120mm HE
7|s|10|350|15|100mm 3UOF19
8|m|110|210|0|Arkan 9M117
9|u|10|600|0|7.62x54mm
10|s|10|530|3|30×113mm HEDP
11|s|10|1050|0|125mm AP Mango
12|s|10|1050|0|M900A1 APFSDS
13|m|110|330|0|AGM-114L Hellfire
15|i|40|280|60|227mm HE
16|u|10|600|0|5.56x45mm
17|r|10|450|14|70mm Hydra
18|m|110|500|15|FIM-92K Stinger
19|u|10|600|0|12.7x99mm
20|m|110|700|17.5|57Eh6E
21|s|10|250|6|40×102mm
22|s|10|640|0|30x173mm API
23|s|10|1050|0|M900A1 APFSDS
24|s|10|550|10|M393A1 HESH
25|s|10|640|0|25x137mm APDS-T
26|s|10|640|2|25x137mm HEIT
27|u|10|600|0|7.62x51mm
28|m|110|600|30|9M331
29|s|10|250|6|40×46mm
30|u|10|600|0|5.45x39mm
31|r|10|350|0|105mm HEAT
32|s|10|805|3|25x137mm
33|r|10|350|0|84mm HEAT
34|s|300|800|55|ATACMS
35|m|200|300|45|Tomahawk
36|s|10|805|3|30x113mm HEDP
37|i|20|405|30|105mm HE
38|i|40|280|60|227mm Cluster
39|u|10|600|0|5.56x45mm
40|u|10|600|0|7.62x51mm
41|r|10|350|8|84mm Thermobaric
42|r|10|350|0|84mm anti-tank
43|u|10|600|0|12ga SLUG
44|m|110|150|0|Javelin
45|r|10|450|14|APKWS
47|m|110|330|12|AGM-114M Hellfire
48|s|10|1050|0|125mm AP Vakuum
49|s|10|550|12|125mm HE Telnik
50|s|10|200|10|40×53 mm
51|u|10|600|0|5.56x45mm
52|m|110|200|0|TOW-2B
53|s|10|640|2|30x173mm HEI-T
54|s|10|550|12|125mm HE
55|s|10|600|12|40x311mm HEDP
56|s|10|600|7.5|25x137mm
57|s|10|500|25|105mm HE
58|s|10|805|2|20x102mm
59|m|110|600|15|AIM-9
60|s|10|805|4|30x165mm
61|b|400|0|48|Mk82 500lb
62|s|10|805|2|20x102mm
63|m|110|200|0|9M133
64|i|20|405|40|130mm HE
65|s|10|550|12|130mm AA
66|i|40|280|45|122mm HE
67|i|40|280|75|300mm HE
68|i|20|300|0|152mm smoke
69|m|110|500|30|9M33M3
70|u|10|600|0|12.7x108mm
71|i|30|300|35|240mm HE
72|m|110|210|0|Invar 9M119
73|i|40|280|0|122mm SMOKE
74|s|10|640|2|30x173mm HEI-T
75|u|10|600|0|7.62x54mm
76|u|10|600|0|7.62x51mm
77|m|110|700|30|9M338
78|s|10|640|2|30x165mm
79|s|10|805|2|23x115mm
80|m|110|280|0|9M114M
81|r|10|450|16|80mm S-8
82|s|10|640|0|30x165mm AP
83|m|110|330|0|Vikhr
85|r|10|450|24|130mm S-13
86|r|10|350|0|84mm HEAT
87|i|30|400|0|120mm smoke
89|m|110|1150|15|AMRAAM
90|s|10|640|17|30x165mm
91|m|110|600|31|Kh-29ML
92|s|10|550|22|152mm HEAT
93|u|10|600|0|5.45x39mm
94|u|10|600|0|7.62x39mm
95|m|110|200|0|9M113
96|m|110|200|0|9M113M
97|m|110|500|15|Verba
98|m|110|150|0|9M131M
99|s|10|200|10|30×29mm
100|u|10|600|0|7.62x54mm
101|u|10|600|0|.338 LM
102|m|110|142|0|9M115
103|r|10|350|6|62mm Thermobaric
104|r|10|350|0|PG-7VL
105|r|10|700|0|PG-9V
106|m|110|500|15|Igla-N
107|r|10|350|10|TBG-7V Thermobaric
108|r|10|350|9|Thermobaric rocket
109|r|10|350|0|73mm HEAT
110|r|10|350|0|105mm HEAT
111|r|10|350|0|105mm HEAT
112|r|10|350|0|105mm HEAT
114|m|110|150|0|Fagot 9M111-2
115|r|10|350|0|125mm HEAT
116|u|10|600|0|12.7x55mm
117|s|10|350|6|45mm
118|s|10|200|10|40mm grenades
120|u|10|600|0|9x39mm
121|r|10|350|10|105mm HEAT Thermobaric
122|u|10|600|0|12.7x55mm
123|m|110|330|0|9M120M
124|s|10|1050|0|125mm AP Mango-M
125|m|110|230|0|Invar-M 9M119M
126|s|10|550|12|125mm HE
127|m|110|500|15|Igla-S
128|r|10|350|8|84mm HEDP
129|u|10|600|0|6.8x51mm
130|r|10|350|7|66mm HE
131|m|110|200|0|9M133M-2
132|i|30|300|0|81mm smoke
133|i|30|300|20|81mm HE
134|i|30|300|20|82mm HE
135|r|10|300|10|82mm HEAT
136|i|30|300|0|82mm smoke
138|m|110|800|40|9M83M
139|s|10|1050|0|125mm AP Svinets-2
140|s|10|550|12|125mm HE
141|s|10|1050|0|125mm AP Svinets-2
142|s|10|550|12|125mm HE
143|u|10|600|0|5.56x45mm
144|m|110|230|0|Sokol-V
145|r|10|450|26|127mm Zuni
146|s|10|640|17|25x137mm
147|m|110|350|10|AGM-65H
148|r|10|450|24|130mm S-13
149|i|20|300|0|155mm smoke
150|i|30|400|25|120mm Cluster
152|i|20|300|0|155mm smoke
153|u|10|600|0|7.62x51mm
154|m|110|800|35|MIM-104E GEM+
155|s|10|600|0|7.62x51mm
156|s|10|600|0|7.62x54mm
157|b|400|0|65|FAB-500
158|m|110|600|15|R-73
159|m|110|1150|15|R-77-1
160|b|400|0|50|FAB-250 250kg
161|s|10|805|2|23x115mm
162|s|10|600|2|23x152mm
163|u|10|600|0|14.5x114mm
164|m|110|330|0|AGM-114K Hellfire
165|m|110|600|15|R-60
166|m|110|330|25|AGM-114M Hellfire
168|m|110|150|0|MGM-51C
169|s|10|550|22|152mm HE
170|s|10|550|11|152mm HEAT
171|s|10|550|10|M393A1 HESH
172|s|10|1050|0|M829A4 APFSDS
173|s|10|550|9|M830A1 HEAT
174|i|20|405|35|122mm HE
176|s|10|805|2|23x115mm
177|s|10|640|2|30x165mm HE
178|i|40|280|60|220mm Thermobaric
179|i|40|280|60|220mm Thermobaric
181|m|110|600|22.5|9M333
182|m|110|600|15|9M340
183|i|30|400|25|120mm HE
187|s|10|550|17|120mm HEAT
189|s|10|650|2|23x152mm
190|i|30|400|25|120mm HE
191|i|30|400|25|120mm HE-RAP
192|i|30|400|0|120mm smoke
193|i|30|400|0|120mm smoke
194|s|10|350|15|100mm Vishnya
195|s|10|640|0|30x165mm AP
196|s|10|640|2|30x165mm HE
197|m|110|230|0|Arkan-M 9M117M1
198|s|10|640|0|57mm APFSDS
199|s|10|640|8|57mm HE
201|s|10|640|8|57x348mm HE
202|m|110|200|22|9M133FM-2
203|m|110|330|0|9M123
204|s|10|640|2|30x165mm HE
205|s|10|640|2|30x165mm HE
206|s|10|640|0|30x165mm AP
207|s|10|640|2|30x165mm HE
208|s|10|640|0|30x165mm AP
209|s|10|640|0|30x165mm AP
210|s|10|640|2|30x165mm HE
211|m|110|800|40|9M82MD
212|s|10|805|2|23x152mm
213|s|10|805|2|23x152mm
214|i|40|280|55|220mm HE
215|i|40|280|60|220mm Thermobaric
216|m|110|800|30|9M96
217|m|110|800|30|9M96M
218|s|300|800|50|9M723-1F
219|m|200|300|50|9M728
220|m|110|800|40|40N6
221|s|10|900|0|57x348mm
222|s|10|900|8|57x348mm
223|s|10|600|5|76mm HEAT
224|s|10|600|5|76mm HE
225|m|110|700|35|9M317
226|m|110|800|35|9M317M
228|i|20|405|45|152mm HE
229|i|20|405|45|152mm HE-RAP
231|s|10|805|4|30x165mm
232|m|110|600|15|9M311
233|m|110|600|15|9M311-1M
234|m|110|700|17.5|57Eh6E
236|i|20|405|45|152mm HE
237|i|20|300|0|152mm smoke
238|s|10|1050|0|125mm AP Mango
239|s|10|1050|0|125mm AP Svinets
240|s|10|550|12|125mm HE
241|s|10|550|12|125mm HE Telnik
242|s|10|1050|0|125mm AP Svinets-1
243|s|10|550|12|125mm HE Telnik
244|s|10|550|0|125mm HEAT
245|m|110|230|0|Invar-M1 9M119M1
246|s|10|1050|0|125mm AP Mango
247|s|10|550|12|125mm HE
248|s|10|1050|0|125mm AP Vant
249|s|10|550|12|125mm HE
250|m|110|230|0|Invar-M1 9M119M1
251|s|10|550|9|M830A1 HEAT
252|s|10|550|9|M830A1 HEAT
253|s|10|550|9|M830 HEAT
254|s|10|1050|0|M829A3 APFSDS
255|s|10|1050|0|M829A2 APFSDS
256|s|10|1050|0|M829A1 APFSDS
257|s|10|1050|0|M829A1 APFSDS
258|s|10|1050|0|M829A3 APFSDS
259|s|10|550|12|Mk324 HE
260|s|10|550|9|M830 HEAT
261|i|20|405|45|155mm HE
262|s|10|805|2|20x102mm
263|m|110|800|30|MIM-104F
264|s|10|1050|0|125mm AP Mango-M
265|s|10|550|12|125mm HE
266|s|10|900|0|57x348mm
267|s|10|640|8|57x348mm
268|s|0|0|0|Special SmokeScreen
269|r|10|450|14|DAGR
270|m|110|330|0|Hermes-A
271|m|110|650|18|Kh-31P
273|s|10|350|4|25×40mm
274|u|10|600|0|7.62x51mm
275|u|10|600|0|12.7x99mm
276|s|0|0|0|Special SmokeScreen Infantry
277|s|10|640|2|25x137mm HEIT
278|s|10|640|0|25x137mm APDS-T
279|s|10|200|10|40×53mm airburst
280|u|10|600|0|12.7x99mm
281|i|20|405|45|Excalibur
283|b|400|0|60|Mk83 1000lb
284|b|410|0|48|Mk82 500lb
285|m|110|800|15|AIM-7M
287|b|400|0|75|Mk84 2000lb
288|b|400|0|48|GBU-54 500lb
289|b|410|0|45|CBU-78 500lb
290|b|400|0|60|GBU-55 1000lb
291|b|400|0|75|GBU-56 2000lb
292|s|10|640|2|23x115mm
293|s|10|640|17|30x173mm
294|r|10|450|14|70mm Hydra
295|s|10|640|17|20x102mm
296|b|400|0|60|JSOW 1000lb
297|b|400|0|32|GBU-53 Stormbreaker
298|m|110|700|18|AGM-88 HARM
299|b|410|0|60|CBU-87
300|b|410|0|50|Mk77 750lb
301|m|110|600|9|AGM-122 Sidearm
302|m|200|300|45|JASSM
303|m|200|300|55|AGM-86D
304|b|400|0|350|B61-12 Nuke
305|s|10|640|25|25x137mm
306|b|400|0|32|GBU-53 Stormbreaker
307|s|10|640|2|30x173mm API
308|m|110|330|10|AGM-176 Griffin
309|m|110|600|15|R-27T
310|m|110|700|15|R-27ET
311|m|110|800|15|R-27ER
312|m|110|1150|15|R-37
313|r|10|450|16|80mm S-8
314|r|10|450|49|340mm S-25
315|m|110|700|18|Kh-58UShK
316|m|200|300|65|Kh-59MK
317|m|110|600|10|Kh-25M
318|m|110|750|10|Kh-38M
319|b|410|0|50|RBK-250 250kg
320|b|410|0|65|RBK-500
321|b|400|0|65|RBK-500
322|b|410|0|65|ZB-500
323|b|400|0|75|ODAB-500
324|b|400|0|35|OFAB-100 100kg
325|b|400|0|65|KAB-500 500kg
326|b|400|0|90|KAB-1500 1500kg
327|r|10|450|14|APKWS
328|b|410|0|50|FAB-250 250kg
329|b|410|0|65|FAB-500
330|s|10|640|23|23x115mm
331|b|400|0|90|FAB-1500 1500kg
332|s|10|640|17|30x165mm
333|s|10|640|23|23x115mm
334|m|200|500|50|Kh-32
335|b|400|0|110|FAB-3000 3000kg
336|b|400|0|175|FAB-9000 9000kg
337|m|200|300|40|Kh-101
338|m|200|300|65|Kh-555
339|m|200|300|40|Kh-55SM
340|m|200|1000|350|Kh-47M2 Kinzhal
341|u|10|600|0|9x19mm
342|u|10|600|0|9.3x64mm
343|u|10|600|0|7.62x51mm
344|r|10|350|0|84mm Tandem
345|m|110|142|0|Dragon III
346|m|110|140|0|9M134 Bulat
347|i|20|405|45|152mm HE
348|i|20|405|45|Krasnopol-M
349|i|20|300|0|152mm smoke
350|s|10|640|2|30x165mm
351|b|400|0|25|KAB-50
352|m|110|200|0|9M133
353|m|110|330|0|Vikhr
354|m|110|330|0|Ataka-M 9M120M
356|s|10|550|0|125mm HEAT
357|u|10|600|0|5.56x45mm
358|u|10|600|0|5.56x45mm
359|u|10|600|0|12ga SLUG
360|u|10|600|0|5.56x45mm
361|u|10|600|0|5.45x39mm
362|u|10|600|0|7.62x54mm
363|u|10|600|0|12ga SLUG
364|u|10|600|0|5.45x39mm
365|u|10|600|0|7.62x54mm
366|u|10|600|0|5.45x39mm
368|u|10|600|0|5.56x45mm
369|u|10|600|0|7.62x51mm
370|u|10|600|0|7.62x51mm
371|u|10|600|0|5.56x45mm
372|u|10|600|0|7.62x54mm
373|u|10|600|0|5.45x39mm
375|u|10|600|0|9x39mm
376|u|10|600|0|7.62x51mm
377|r|10|350|7|73mm Thermobaric
378|s|10|640|2|30x165mm HE
379|s|10|640|0|30x165mm AP
380|s|10|600|0|12.7x108mm
381|u|10|600|0|7.62x39mm
382|u|10|600|0|7.62x39mm
383|u|10|600|0|.308WIN
384|u|10|600|0|12.7x108mm
385|u|10|600|0|.408 Chey Tac
386|u|10|600|0|7.62x54mm
387|u|10|600|0|12.7x99mm
388|u|10|600|0|.300WM
389|u|10|600|0|.338 LM
390|u|10|600|0|7.62x51mm
391|u|10|600|0|7.62x51mm
392|r|10|350|14|140mm blast-frag
393|u|10|600|0|7.62x54mm
394|u|10|600|0|7.62x54mm
395|m|110|150|0|Fagot 9M111M
396|r|10|350|22|Thermobaric rocket
397|m|110|600|9|AGM-122 Sidearm
398|m|110|600|15|AIM-9
399|m|110|600|15|R-60
400|m|110|600|18|Kh-31P
402|m|110|700|10|AGM-176 Griffin
403|m|110|500|15|AIM-92 Stinger
404|i|30|400|25|120mm HE-RAP
405|i|30|400|25|120mm Kitolov-2
406|s|10|550|11|120mm HEAT
408|s|10|550|11|122mm HEAT
409|i|30|300|35|240mm Smelchak-M
410|i|30|300|20|82mm HE
412|i|20|405|45|152mm Krasnopol-D
413|i|20|405|45|152mm Cluster
414|i|30|400|0|120mm smoke
415|i|30|400|25|120mm Kitolov-2
416|i|30|400|25|120mm HE-RAP
417|i|30|400|25|120mm HE
418|i|30|400|25|120mm Kitolov-2
419|i|20|405|25|105mm Cluster
420|i|20|405|0|105mm smoke
421|i|20|405|30|105mm HE-RAP
422|i|30|400|25|120mm PGMM
423|i|20|405|45|155mm XM1155
424|i|20|405|45|155mm Excalibur
425|i|20|405|45|155mm Cluster
426|i|20|405|12|M712 Copperhead
427|s|300|800|40|400mm HE PrSM
428|i|40|280|75|300mm Cluster
429|i|40|280|75|300mm Cluster
430|i|40|280|75|300mm HE
431|i|40|280|45|122mm Cluster
432|i|40|280|25|122mm Incendiary
434|u|10|600|0|5.45x39mm
435|r|10|700|7|73mm HEAT
436|r|10|700|7|73mm HE
437|s|10|805|2|23x115mm
439|s|300|800|50|9M79-1F
440|s|300|800|55|9M79-1K
441|m|110|600|0|Vikhr
442|s|10|355|0|Flashbang
443|i|40|280|60|227mm HE
444|i|40|280|60|227mm Cluster
446|i|20|405|40|127mm HE
447|m|110|800|40|SM-6
448|s|10|600|12|127mm AA
449|m|110|200|20|LMUR
450|i|30|400|25|120mm Cluster
451|r|10|350|19|Thermobaric rocket
452|m|110|550|30|9M33M3
453|m|200|300|350|Kh-102 Nuke
454|s|10|805|3|30x113mm HEDP
455|m|200|1000|50|Kh-47M2 Kinzhal
456|m|110|330|0|JAGM
457|s|10|805|2|20x102mm
458|m|110|200|20|TOW-BB
459|s|0|0|60|Supply Explosion Reference
460|m|200|300|35|Kh-35U
461|m|200|300|35|Kh-35U
462|m|110|500|15|FIM-92F Stinger
464|m|110|600|15|AMRAAM
465|m|110|600|15|AIM-9
466|i|30|250|75|CATFAE
467|i|40|200|65|MICLIC
469|u|10|600|0|5.56x45mm
470|s|10|250|6|40×46mm
471|u|10|600|0|5.56x45mm
472|u|10|600|0|6.8x51mm
473|u|10|600|0|8.6x70mm
474|m|110|500|15|FIM-92J Stinger
475|r|10|350|0|84mm Tandem
476|r|10|350|4|OG-7V 40mm HE
477|m|200|300|65|Kh-59MK2
478|m|200|300|35|AGM-84
479|u|10|600|0|12.7x99mm
480|u|10|600|0|7.62x54mm
481|i|20|405|55|203mm HE
485|m|110|142|0|Spike-SR
486|s|10|250|6|40×102mm
488|u|10|600|0|12.7x108mm
489|i|20|405|45|152mm HE-RAP
490|s|10|900|0|57x348mm
491|s|10|640|8|57x348mm
492|r|10|350|8|84mm HE
493|s|10|350|22|165mm HESH
494|m|110|330|22|9M123F
497|m|110|800|32.5|MIM-104F MSE
498|s|10|1050|0|3BM34 AP Valschik
499|s|10|550|10|3BK16M HEAT
500|s|10|550|10|100mm HE
501|m|110|450|15|APKWS
502|m|200|300|35|JSM
503|i|20|405|30|105mm HE
504|s|10|550|10|M393A1 HESH
505|s|10|1050|0|105mm APFSDS M900A1
506|s|10|1000|0|50x228mm
507|s|10|640|8|50x228mm
508|m|110|190|0|Javelin
509|r|10|350|0|PG-16
510|u|10|600|0|5.45x39mm
511|u|10|600|0|5.45x39mm
513|u|10|600|0|12.7x99mm
514|m|110|260|0|Sprinter 9M119M3
515|m|110|200|22|9M133F
516|b|400|0|75|Mk84 2000lb
517|b|410|0|48|Mk82 500lb
518|b|400|0|48|Mk82 500lb
519|b|400|0|50|FAB-250 250kg
520|b|400|0|65|FAB-500
521|b|400|0|75|ODAB-500
522|r|10|350|25|73mm Incendiary
523|m|110|142|0|9M131
524|r|10|350|10|RShG-1 Thermobaric
525|r|10|700|7|OG-9V
526|u|10|600|0|6.5x48mm
527|u|10|600|0|6.5x48mm
528|u|10|600|0|6.5x48mm
529|s|10|250|6|40×46mm
531|m|110|1150|15|AIM-260
532|s|10|550|0|125mm HEAT
533|m|110|1150|15|AIM-174
534|s|10|805|2|30x165mm HE
535|i|40|280|50|140mm HE
538|m|110|200|10|Kh-BPLA
539|m|110|600|48|Kh-29TD
540|s|10|550|12|M1147 HE
541|s|10|550|0|125mm HEAT
545|r|10|450|14|70mm Hydra
546|s|10|640|2|30x165mm HE
547|m|110|800|40|48N6
548|m|110|800|40|48N6P-01
549|m|110|190|0|Spike LR
550|r|10|350|20|66mm Incendiary
551|m|110|200|0|9M133
552|m|110|200|22|9M133F
553|m|110|280|0|9M114M
554|m|110|280|19|9M114F
555|m|110|330|0|Ataka-M 9M120M
556|m|110|330|19|Ataka-M 9M120F
557|m|110|200|18|9M113F
558|i|40|200|65|UR-77
559|m|110|700|35|RIM-162
560|m|110|600|15|RIM-116
561|s|10|805|0|20x102mm APFSDS
562|b|400|0|130|GBU-57 MOP
563|s|10|640|2|30x165mm HE
564|s|10|640|0|30x165mm AP
565|i|20|405|55|203mm HE Guid
566|s|300|800|55|9M723-1K5
567|s|10|640|2|30x170mm HEI-T
568|u|10|600|0|5.45x39mm
569|s|10|640|0|35x228mm API
570|s|10|640|2|35x228mm HEI-T
571|s|10|640|0|30x170mm AP
572|m|110|150|0|RBS 56
573|m|110|600|20|RBS 70 Bolid
574|m|110|200|0|MAPATS
575|s|10|1050|0|DM63A1 APFSDS
576|s|10|550|12|DM11
577|s|10|550|9|DM12A1
578|m|110|200|10|9M113F
579|u|10|600|0|7.62x51mm
580|r|10|450|26|127mm Zuni
581|i|20|405|25|105mm Cluster
582|s|10|600|0|Teeth
583|s|10|200|25|Spit
584|s|10|50|50|Gas explosion
585|s|0|0|0|Special SmokeScreen Zombie
586|s|10|100|75|Explosion
587|i|20|200|40|Car
588|s|0|0|0|Hands
589|s|10|350|25|Spit
590|s|10|50|65|Gas explosion
591|r|10|700|0|90mm HEAT m/84
592|r|10|350|0|66mm HEAT
593|r|10|350|9|90mm dual purpose
594|r|10|350|0|84mm HEAT
595|r|10|350|8|82mm high-explosive
596|m|110|150|0|Milan ER
597|m|110|500|15|Piorun
598|m|110|500|15|Grom
599|m|110|600|20|RBS 70 Bolid
601|m|110|600|15|Mistral-3
602|s|10|1050|0|DM73 APFSDS
603|m|110|700|26|AMRAAM-ER
604|s|10|805|2|20x102mm
605|i|20|405|45|155mm HE
606|i|20|300|0|155mm smoke
607|i|20|405|45|155mm HE
609|r|10|700|7|90mm HE
610|i|20|405|45|155mm HE
611|i|20|405|45|155mm Vulcano
612|i|20|300|0|155mm smoke
613|i|20|405|45|155mm HE
614|u|10|600|0|7.62x51mm
618|m|110|800|22|IRIS-T SLM
619|u|10|600|0|5.56x45mm
620|u|10|600|0|7.62x39mm
621|u|10|600|0|7.62x51mm
622|s|10|250|6|40×46mm
623|i|30|400|25|120mm HE-RAP
624|i|30|400|25|120mm PERM
625|i|20|405|45|155mm HE-RAP
701|s|10|1050|0|3BM36 AP Kamerger
705|b|400|0|75|GBU-56 2000lb
706|b|410|0|60|CBU-87
707|b|400|0|60|JSOW 1000lb
708|b|400|0|75|Mk84 2000lb
710|b|400|0|90|KAB-1500 1500kg
711|b|400|0|90|FAB-1500 1500kg
712|b|400|0|110|FAB-3000 3000kg
713|s|10|1050|0|3BM36 AP Kamerger
714|s|10|550|10|115mm HEAT
715|s|10|550|10|115mm HEAT
716|s|10|550|10|115mm HE
717|s|10|550|10|115mm HE
718|i|20|405|45|152mm Krasnopol-M
724|u|10|600|0|12.7x108mm
725|r|10|450|16|80mm S-8KOM
726|r|10|450|0|80mm S-8L
730|r|10|350|0|PG-7VS
732|u|10|600|0|8.6x70mm
733|m|110|300|10|Kh-25M
734|m|110|600|15|R-73
735|r|10|350|0|64mm HEAT
736|r|10|350|0|PG-7VM
737|r|10|350|22|Thermobaric rocket
744|m|110|300|10|AGM-176 Griffin
745|b|410|0|50|RBK-250 250kg
752|m|200|300|50|9M728
753|b|400|0|60|JSOW 1000lb
754|b|400|0|90|FAB-1500 1500kg
755|b|400|0|50|FAB-250 250kg
756|b|400|0|90|FAB-1500 1500kg
757|b|400|0|110|FAB-3000 3000kg
758|b|410|0|60|CBU-87
762|s|10|350|4|25mm
901|m|200|300|350|AGM-181A LRSO
902|m|200|300|350|AGM-86B ALCM
903|s|300|800|40|400mm HE PrSM
904|u|10|600|0|6.02x41mm
905|r|10|350|0|105mm HEAT
906|r|10|350|9|TBG-7L Thermobaric
907|u|10|600|0|5.45x39mm
910|i|20|405|45|152mm HE-RAP
911|s|10|250|6|43mm
912|u|10|600|0|7.62x54mm
913|u|10|600|0|7.62x39mm
914|u|10|600|0|4ga SLUG
915|s|10|200|10|30×29mm
916|u|10|600|0|7.62x54mm
917|r|10|450|42|240mm S-24
918|r|10|450|36|240mm S-24
919|m|200|1000|55|Kh-47M2 Kinzhal
920|m|110|1150|15|R-77-1
921|m|110|1150|15|R-37
922|b|400|0|65|KAB-500 500kg
923|m|200|300|65|Kh-59MK2
924|b|400|0|65|RBK-500
928|i|40|280|60|227mm HE
929|i|40|280|60|227mm Cluster
930|i|40|280|75|300mm HE
931|i|40|280|75|300mm Cluster
932|i|40|280|75|300mm HE
933|i|40|280|75|300mm Cluster
934|i|40|280|75|300mm HE
935|i|40|280|75|300mm Cluster
936|m|110|330|0|JAGM-MR
937|r|10|350|8|84mm HE
938|s|10|200|25|Swarm
939|s|10|600|0|Nails
940|s|10|250|7|Car
941|s|10|600|0|Teeth
956|s|10|200|10|30×29mm`;

const AMMO_KIND: Record<string, ProjectileKind> = { m: "missile", b: "bomb", i: "indirect", r: "rocket", s: "shell", u: "bullet" };

export const ammoTable: ReadonlyMap<number, ReplayAmmo> = (() => {
  const table = new Map<number, ReplayAmmo>();
  for (const line of AMMO_RAW.split("\n")) {
    if (!line) continue;
    const [id, k, traj, speed, aoe, ...name] = line.split("|");
    const kind = AMMO_KIND[k];
    if (!kind) continue;
    table.set(Number(id), { kind, trajectory: Number(traj), speed: Number(speed), aoe: Number(aoe), name: name.join("|") });
  }
  return table;
})();

export interface ReplayShot {
  t: number;
  shooterNetId: number;
  /** 0 表示对地射击（使用 gx, gy） */
  targetNetId: number;
  gx: number;
  gy: number;
  weaponSlot: number;
  /** 该次开火后该武器剩余弹药（WeaponShot 字段 9 AmmoLeft；缺省 = 0，即最后一发） */
  ammoLeft?: number;
}

/** 某单位某种弹药（弹药 ID）的剩余量轨迹，由每次开火的 AmmoLeft 汇总而成。 */
export interface AmmoPool {
  ammoId: number;
  name: string;
  /** 开火时刻（ms，对齐后），升序 */
  t: number[];
  /** 对应时刻开火后的剩余弹药 */
  left: number[];
  /** 上限（观测到的最大剩余 + 1，即每场开局满弹时的数量） */
  max: number;
}

export interface ReplaySmoke {
  t: number;
  endT: number;
  x: number;
  y: number;
  r: number;
  unitNetId: number;
  team: 0 | 1;
  /** "unit" = 载具/步兵自身放烟（0xaa）, "arty" = 迫击炮/榴弹炮/火箭炮烟幕弹（0x64） */
  source: "unit" | "arty";
}

export interface ReplaySupply {
  netId: number;
  clientId: number;
  team: 0 | 1;
  spawnMs: number;
  despawnMs: number;
  /** 2 = 被摧毁, 其它 = 耗尽/收回或存至终局 */
  despawnReason: number;
  x: number;
  y: number;
  elev: number;
  initialPoints: number;
  /** 实时剩余补给点变化关键帧（来自 0xdd 同步包） */
  ptT: Uint32Array;
  ptV: Float32Array;
}

export interface SampledSupply {
  supply: ReplaySupply;
  points: number;
}

export interface ReplayKill {
  t: number;
  killerNetId: number;
  victimNetId: number;
  killerClientId: number;
  victimClientId: number;
  killerTeam: 0 | 1;
  victimTeam: 0 | 1;
  victimCost: number;
  x: number;
  y: number;
}

export interface ReplayCapEvent {
  t: number;
  capIdx: number;
  /** -1 = 中立, 0 = Alpha, 1 = Bravo */
  owner: -1 | 0 | 1;
}

export interface ReplayScore {
  t: number;
  alpha: number;
  bravo: number;
}

export interface ReplayBuildingDestroy {
  t: number;
  bldHash: number;
  killerNetId: number;
  x: number;
  y: number;
}

export interface ReplayPlayerEcon {
  t: Uint32Array;
  /** 可用部署点数 */
  pts: Float32Array;
  /** 每秒净收入 */
  inc: Float32Array;
}

export interface SampledUnit {
  track: ReplayUnitTrack;
  x: number;
  y: number;
  elev: number;
  yaw: number;
  inBuilding: boolean;
  inTransport: boolean;
  firing: boolean;
  /**
   * 当前帧阶段（移植 BA-Briefing unitPhase）：
   * alive = 存活且在轨迹范围内；wreck = 阵亡后留在击毁位置的残骸（仅地面载具，最多 WRECK_SECONDS 秒）。
   * 未出生 / 已离场 / 空中单位已击毁的不会出现在 frame.units 里。
   */
  phase: "alive" | "wreck";
}

export interface SampledShot {
  shot: ReplayShot;
  ax: number;
  ay: number;
  ae: number;
  bx: number;
  by: number;
  be: number;
  team: 0 | 1;
  ageMs: number;
}

export interface SampledMissile {
  track: ReplayMissileTrack;
  x: number;
  y: number;
  elev: number;
  px: number;
  py: number;
  pe: number;
}

export interface ReplayFrame {
  tMs: number;
  units: SampledUnit[];
  missiles: SampledMissile[];
  shots: SampledShot[];
  smokes: ReplaySmoke[];
  supplies: SampledSupply[];
  recentKills: ReplayKill[];
  capOwners: (-1 | 0 | 1)[];
  /** 真正大比分（Victory Points，来自 0x00 0x51 code 13） */
  vp: { alpha: number; bravo: number };
  /** 当前阶段占点领先读条（来自 0x00 0x51 code 12，每阶段清零） */
  phaseTick: { alpha: number; bravo: number };
}

export interface ParsedReplay {
  header: ReplayHeader;
  players: Map<number, ReplayPlayer>;
  units: ReplayUnitTrack[];
  unitByNetId: Map<number, ReplayUnitTrack>;
  missiles: ReplayMissileTrack[];
  shots: ReplayShot[];
  /** 本局用到的弹药（武器槽 / 导弹弹药 ID → 弹药表行）；查不到的 ID 不在表里 */
  ammo: Map<number, ReplayAmmo>;
  /** 单位 netId → 弹药 ID → 剩余量轨迹（只有开过火的武器才在表里） */
  ammoPools: Map<number, Map<number, AmmoPool>>;
  smokes: ReplaySmoke[];
  supplies: ReplaySupply[];
  kills: ReplayKill[];
  capEvents: ReplayCapEvent[];
  capCount: number;
  buildingDestroys: ReplayBuildingDestroy[];
  econ: Map<number, ReplayPlayerEcon>;
  vpScores: ReplayScore[];
  phaseScores: ReplayScore[];
  /** 阶段结算时间点（毫秒），用于时间轴 Phase 刻度线 */
  phaseEndsMs: number[];
  stats: {
    records: number;
    transformFrames: number;
    buildingDestroys: number;
    artySmokes: number;
  };
}

const resolvedTrackCache = new WeakMap<ReplayUnitTrack, UnitDef>();

/** 解析回放单位的真实改装后属性（带 WeakMap 缓存，60fps 零额外分配） */
export function trackUnitDef(track: ReplayUnitTrack | undefined): UnitDef | undefined {
  if (!track) return undefined;
  const cached = resolvedTrackCache.get(track);
  if (cached) return cached;
  const base = unitDef(track.unitId);
  if (!base) return undefined;
  const res = resolveUnit(base, track.mods);
  resolvedTrackCache.set(track, res);
  return res;
}

// ---------- 二进制 & Protobuf 工具 ----------

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let val = 0;
  let mult = 1;
  while (pos < buf.length) {
    const b = buf[pos++];
    val += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return [val, pos];
    mult *= 128;
    if (mult > 2 ** 53) {
      // 跳过超高位 64-bit varint（如负 int64 建筑 ID）
      while (pos < buf.length && (buf[pos++] & 0x80) !== 0) { /* skip */ }
      return [val, pos];
    }
  }
  return [val, pos];
}

function zigzag(v: number): number {
  return (v >>> 1) ^ -(v & 1);
}

interface ProtoField {
  fn: number;
  wt: number;
  v?: number;
  f?: number;
  b?: Uint8Array;
}

function parseProto(buf: Uint8Array, start = 0, end = buf.length): ProtoField[] {
  const out: ProtoField[] = [];
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = start;
  while (pos < end) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      pos = p2;
      out.push({ fn, wt, v });
    } else if (wt === 2) {
      const [ln, p2] = readVarint(buf, pos);
      pos = p2;
      if (pos + ln > end) break;
      out.push({ fn, wt, b: buf.subarray(pos, pos + ln) });
      pos += ln;
    } else if (wt === 5) {
      if (pos + 4 > end) break;
      out.push({ fn, wt, f: dv.getFloat32(pos, true) });
      pos += 4;
    } else if (wt === 1) {
      if (pos + 8 > end) break;
      pos += 8;
    } else {
      break;
    }
  }
  return out;
}

function quatYaw(qx: number, qy: number, qz: number, qw: number): number {
  const siny = 2 * (qw * qy + qx * qz);
  const cosy = 1 - 2 * (qy * qy + qz * qz);
  // 游戏左手系绕 Y 的旋转镜像到沙盘坐标系方向相反
  return -Math.atan2(siny, cosy);
}

/**
 * 导弹出生 cdata：fn4 = 发射者 netId；fn3 → fn1(shot) → fn3 = 弹药 ID、fn9 = AmmoLeft。
 * 弹药 ID 与 BA-Briefing 的 `entity.missile = { ammo: shot.int(3) }` 同一路径。
 */
function readMissileShot(cdata: Uint8Array): { ammo: number; sourceNetId: number; ammoLeft?: number } {
  const out: { ammo: number; sourceNetId: number; ammoLeft?: number } = { ammo: 0, sourceNetId: 0 };
  try {
    const cf = parseProto(cdata);
    const src = cf.find((f) => f.fn === 4 && f.v !== undefined)?.v;
    if (src) out.sourceNetId = src;
    const desc = cf.find((f) => f.fn === 3 && f.b);
    if (!desc?.b) return out;
    const shot = parseProto(desc.b).find((f) => f.fn === 1 && f.b);
    if (!shot?.b) return out;
    for (const f of parseProto(shot.b)) {
      if (f.fn === 3 && f.v !== undefined) out.ammo = f.v;
      else if (f.fn === 9 && f.v !== undefined) out.ammoLeft = f.v;
    }
  } catch { /* 损坏的导弹记录不影响其它事件 */ }
  return out;
}

/**
 * 0xd1 0x00 同步批次里的单位命令（移植自 BA-Briefing src/import/scene.ts 的 readRadarFrame）：
 * 只看 prop 0x0a、消息号 22（雷达开关），flags 第 0 位 = 开/关。
 */
function readRadarFrame(pkt: Uint8Array, tMs: number, unitsMap: Map<number, MutableUnit>) {
  if (pkt.length < 6) return;
  const size = pkt[2] | (pkt[3] << 8);
  if (size !== pkt.length - 4) return;
  let pos = 4;
  const [count, c1] = readVarint(pkt, pos);
  pos = c1;
  for (let i = 0; i < count && pos < pkt.length; i++) {
    const [idRaw, p1] = readVarint(pkt, pos);
    const id = zigzag(idRaw);
    const [props, p2] = readVarint(pkt, p1);
    pos = p2;
    for (let j = 0; j < props && pos < pkt.length; j++) {
      const prop = pkt[pos++];
      if (prop === 0xff) pos += 2;
      if (pos >= pkt.length) return;
      const [ln, p3] = readVarint(pkt, pos);
      pos = p3;
      if (pos + ln > pkt.length) return;
      const blob = pkt.subarray(pos, pos + ln);
      pos += ln;
      if (prop !== 0x0a || blob.length < 2) continue;
      const u = unitsMap.get(id);
      if (!u) continue;
      try {
        const cmd = parseProto(blob);
        const code = cmd.find((f) => f.fn === 1 && f.v !== undefined)?.v;
        const flags = cmd.find((f) => f.fn === 2 && f.b)?.b?.[0];
        if (code !== 22 || flags === undefined) continue;
        const active = flags & 1;
        const last = u.radar[u.radar.length - 1];
        if (last && last[0] === tMs) u.radar.pop();
        const prev = u.radar[u.radar.length - 1];
        if (!prev || prev[1] !== active) u.radar.push([tMs, active]);
      } catch { /* 损坏的命令不影响后续消息 */ }
    }
  }
}

/** 地图清单缺少 scene 时，按 Unity 场景名或地图别名匹配。 */
const SCENE_TO_SLUG: Record<string, string> = {
  ignalinapowerplant: "ignalina-powerplant",
  klaipeda: "klaipeda-rift",
  chernyakhovsk: "chernyakhovsky-district",
  kaliningrad: "kaliningrad",
  kadagamilitarybase: "kadaga-military-base",
  jelgava: "jelgavas-pils",
  airbase: "chkalovsk-airbase",
  tallinnharbour: "cold-harbor",
  centralvillage: "dead-center",
  frontiers: "highway-of-death",
  baltiisk: "baltiisk-peninsula",
  coalmountain: "coal-mountain",
  oilrefinery: "oil-rush",
  narva: "snow-castle",
  dam: "the-dam",
  suwalki: "suwalki-gap",
  river: "meandering-river",
  airport: "riga-airport",
  daugavpils: "daugavpils",
  parnu: "bay-of-winds",
  ruda: "ruda-forest",
  coast: "black-coast",
  tallinnfortress: "tallinn-fortress",
  nuclearlenin: "nuclear-lenin",
  leninpowerplant: "nuclear-lenin",
};

/** 根据 metadata.json 匹配沙盘里的地图 slug */
export function matchReplayMap(header: Pick<ReplayHeader, "mapSceneName" | "mapName">, maps: MapEntry[]): MapEntry | null {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const qScene = norm(header.mapSceneName || "");
  const qName = norm(header.mapName || "");
  const queries = [qScene, qName].filter((q, i, arr) => q.length > 0 && arr.indexOf(q) === i);

  // 1. 优先精确匹配 scene 字段或内置场景兜底表
  for (const q of queries) {
    const byScene = maps.find((m) => {
      const sc = norm(m.scene ?? "");
      return sc.length > 0 && sc === q;
    });
    if (byScene) return byScene;
    const mappedSlug = SCENE_TO_SLUG[q];
    if (mappedSlug) {
      const byTable = maps.find((m) => m.slug === mappedSlug);
      if (byTable) return byTable;
    }
  }

  // 2. 精确匹配英文名 / slug
  for (const q of queries) {
    const exact = maps.find((m) => norm(m.name) === q || norm(m.slug) === q);
    if (exact) return exact;
  }

  // 3. 安全子串兜底（禁止空串参与 includes，防止 scene 缺失时误命中 maps[0]）
  for (const q of queries) {
    if (q.length < 3) continue;
    const partial = maps.find((m) => {
      const nm = norm(m.name);
      const sc = norm(m.scene ?? "");
      return nm.includes(q) || (sc.length >= 3 && (sc.includes(q) || q.includes(sc)));
    });
    if (partial) return partial;
  }
  return null;
}

interface RawMeta {
  fightId?: number;
  mapId?: number;
  mapName?: string;
  mapSceneName?: string;
  matchDurationSeconds?: number;
  savedUtc?: string;
  lobbyType?: string;
}

interface RawPlayers {
  players?: { id: number; name: string; teamSide: string; slotIdx: number; country: string }[];
}

interface RawModel {
  ClientVersion?: string;
  Id?: number;
  MapId?: number;
  Duration?: number;
  WinnerTeam?: number;
  EloLow?: number;
  EloHigh?: number;
  TeamMatchPoints?: string;
  ClientAlphaIds?: number[];
  ClientBravoIds?: number[];
  ClientNames?: string[];
  Summary?: {
    Participants?: {
      Id: number;
      Specs?: string;
      OldRating?: number;
    }[];
  };
  Details?: {
    FightStatistic?: {
      StartTime?: number | null;
      Data?: Record<string, { UnitData?: Record<string, { SpawnTime?: number | null }> }>;
    };
    UnitInfos?: { UnitId: number; Cost: number; Options?: number[] }[];
    Units?: Record<string, { NetId: number; InfoIndex: number; ClientId: number }>;
    UnitDeaths?: { Time: number; KillerNetId: number; VictimNetId: number }[];
  };
}

function decodeBase64Bytes(s: string | undefined): Uint8Array {
  if (!s) return new Uint8Array(0);
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/** 第一阶段：快速读出回放头信息（用于自动切换对应地图后再解全流） */
export async function peekReplayZip(buf: ArrayBuffer): Promise<{ zip: ZipReader; header: ReplayHeader }> {
  const zip = new ZipReader(new Uint8Array(buf));
  const meta = zip.has("metadata.json") ? await zip.readJSON<RawMeta>("metadata.json") : {};
  const model = zip.has("replay_model.json") ? await zip.readJSON<RawModel>("replay_model.json") : {};
  const header: ReplayHeader = {
    clientVersion: model.ClientVersion,
    fightId: meta.fightId ?? model.Id ?? 0,
    mapSceneName: meta.mapSceneName ?? meta.mapName ?? "",
    mapName: meta.mapName ?? meta.mapSceneName ?? "",
    mapId: meta.mapId ?? model.MapId ?? 0,
    durationMs: Math.round(((meta.matchDurationSeconds ?? model.Duration ?? 0) as number) * 1000),
    savedUtc: meta.savedUtc ?? "",
    lobbyType: meta.lobbyType ?? "",
    winnerTeam: model.WinnerTeam ?? -1,
    eloLow: Math.round(model.EloLow ?? 0),
    eloHigh: Math.round(model.EloHigh ?? 0),
  };
  return { zip, header };
}

interface MutableUnit {
  netId: number;
  unitId: number;
  optionIds: number[];
  clientId: number;
  team: 0 | 1;
  cost: number;
  maxHp: number;
  spawnMs: number;
  /** 0xd4 实体回收包到达时间（游戏服务端在阵亡/RTB 后固定延迟 30 s 才发送 0xd4） */
  d4Ms: number;
  /** 单位最后一次产生实际位移（> 0.8 m）的时刻，用于精确裁掉击落残骸/RTB 卡边停滞 */
  lastMoveT: number;
  deathReason: number;
  killerNetId: number;
  deathTimeSec: number;
  px: number;
  py: number;
  pz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  lastT: number;
  lastX: number;
  lastY: number;
  lastElev: number;
  lastYaw: number;
  ts: number[];
  xs: number[];
  ys: number[];
  es: number[];
  yaws: number[];
  garrison: GarrisonEvent[];
  status: StatusTrack;
  radar: [number, number][];
}

interface MutableMissile {
  netId: number;
  sourceNetId: number;
  /** 发射后该武器剩余弹药（Missile cdata 的 shot 字段 9；缺省 = 0，即最后一发） */
  ammoLeft?: number;
  clientId: number;
  team: 0 | 1;
  spawnMs: number;
  despawnMs: number;
  ammo: number;
  px: number;
  py: number;
  pz: number;
  ts: number[];
  xs: number[];
  ys: number[];
  es: number[];
}

interface MutableSupply {
  netId: number;
  clientId: number;
  team: 0 | 1;
  spawnMs: number;
  despawnMs: number;
  despawnReason: number;
  x: number;
  y: number;
  elev: number;
  initialPoints: number;
  ptT: number[];
  ptV: number[];
}

function pointInPoly(x: number, y: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi) inside = !inside;
  }
  return inside;
}

/**
 * 计算回放流时间戳到「开战 = 0」基准的偏移（ms），算法与 BA-Briefing scene.ts 一致：
 * 每个单位在流里的出生毫秒 A 与模型 Details.FightStatistic.Data[*].UnitData[netId].SpawnTime（Unix 秒）
 * 配对得到 epoch = SpawnTime*1000 - A，取 min/max 后 streamEpoch = (min + max + 1000) / 2；
 * 偏移 $ = StartTime*1000 - streamEpoch。没有 StartTime（自定义房间为 0）或没有可配对出生时，
 * 退回首个 0x98/0x14 开战阶段标记；再没有就返回 0（保持流内原始时间）。
 */
function resolveClockOffset(sb: Uint8Array, model: RawModel): number {
  const stats = model.Details?.FightStatistic;
  const startTime = stats?.StartTime;
  const hasStart = typeof startTime === "number" && Number.isFinite(startTime) && startTime > 0;
  const spawnByNet = new Map<number, number | null>();
  for (const group of Object.values(stats?.Data ?? {})) {
    for (const [net, record] of Object.entries(group?.UnitData ?? {})) {
      spawnByNet.set(Number(net), record?.SpawnTime ?? null);
    }
  }
  let earliestEpochMs = Infinity;
  let latestEpochMs = -Infinity;
  let battlePhaseMs: number | null = null;
  const td = new TextDecoder();
  let pos = 0;
  const n = sb.length;
  while (pos < n) {
    const [, pTag] = readVarint(sb, pos);
    const [recLen, pLen] = readVarint(sb, pTag);
    pos = pLen;
    const end = pos + recLen;
    if (end > n) break;
    let tMs = 0;
    let pkt: Uint8Array | null = null;
    while (pos < end) {
      const [ft, p1] = readVarint(sb, pos);
      pos = p1;
      const fn = ft >>> 3;
      const wt = ft & 7;
      if (wt === 0) {
        const [v, p2] = readVarint(sb, pos);
        pos = p2;
        if (fn === 2) tMs = v;
      } else if (wt === 2) {
        const [fl, p2] = readVarint(sb, pos);
        pos = p2;
        if (fn === 3) pkt = sb.subarray(pos, pos + fl);
        pos += fl;
      } else if (wt === 5) pos += 4;
      else if (wt === 1) pos += 8;
      else {
        pos = end;
        break;
      }
    }
    if (!pkt || pkt.length < 4) continue;
    const op = pkt[0];
    if (op === 0xd2 && hasStart && pkt.length > 12) {
      const pdv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
      const mask = pdv.getUint16(4, true);
      let off = 6;
      let prefab = "";
      if (mask & 1) {
        const [sl, o1] = readVarint(pkt, off);
        prefab = td.decode(pkt.subarray(o1, o1 + sl));
        off = o1 + sl;
      }
      if (prefab !== "Unit") continue;
      if (mask & 2) {
        const [, oGrp] = readVarint(pkt, off);
        off = oGrp;
      }
      const [nidR] = readVarint(pkt, off);
      const netId = zigzag(nidR);
      const spawn = spawnByNet.get(netId);
      if (spawn != null && spawn > 0) {
        const epochMs = spawn * 1000 - tMs;
        earliestEpochMs = Math.min(earliestEpochMs, epochMs);
        latestEpochMs = Math.max(latestEpochMs, epochMs);
      }
    } else if (battlePhaseMs === null && op === 0x00 && pkt.length === 5 && pkt[1] === 0x98) {
      // 0x98 阶段标记：负载首字节 0x14 表示进入开战阶段（0x0a 为部署阶段）
      if ((pkt[2] | (pkt[3] << 8)) === 1 && pkt[4] === 0x14) battlePhaseMs = tMs;
    }
  }
  if (hasStart && typeof startTime === "number" && Number.isFinite(earliestEpochMs)) {
    const streamEpochMs = (earliestEpochMs + latestEpochMs + 1000) / 2;
    return Math.round(startTime * 1000 - streamEpochMs);
  }
  return battlePhaseMs ?? 0;
}

/** 第二阶段：完整解码 stream/session.bin，按当前地图高度 mapH 将 Unity (x, z) 转换为沙盘 (x, mapH - z) */
export async function parseReplayStream(zip: ZipReader, header: ReplayHeader, mapH: number, caps: Cap[] = []): Promise<ParsedReplay> {
  const artillerySmoke = replaySmokeAmmo(header.clientVersion);
  const playersJson = zip.has("players.json") ? await zip.readJSON<RawPlayers>("players.json") : {};
  const model = zip.has("replay_model.json") ? await zip.readJSON<RawModel>("replay_model.json") : {};
  const sb = await zip.readBytes("stream/session.bin");
  // 时间轴对齐：流内时间戳统一减去偏移，使开战时刻对应 0（详见 resolveClockOffset）
  const clockOffsetMs = resolveClockOffset(sb, model);

  const players = new Map<number, ReplayPlayer>();
  for (const p of playersJson.players ?? []) {
    const team: 0 | 1 = p.teamSide === "Bravo" ? 1 : 0;
    players.set(p.id, {
      id: p.id,
      name: p.name,
      team,
      country: p.country,
      slotIdx: p.slotIdx,
      elo: 0,
      specs: [],
      unitsSpawned: 0,
      kills: 0,
      losses: 0,
      killPts: 0,
      lossPts: 0,
    });
  }
  // 兜底：若 players.json 缺失则从 replay_model.json 补齐
  if (players.size === 0) {
    const alphas = model.ClientAlphaIds ?? [];
    const bravos = model.ClientBravoIds ?? [];
    const names = model.ClientNames ?? [];
    alphas.forEach((id, i) =>
      players.set(id, { id, name: names[i] ?? `Alpha ${i + 1}`, team: 0, country: "", slotIdx: i, elo: 0, specs: [], unitsSpawned: 0, kills: 0, losses: 0, killPts: 0, lossPts: 0 }));
    bravos.forEach((id, i) =>
      players.set(id, { id, name: names[alphas.length + i] ?? `Bravo ${i + 1}`, team: 1, country: "", slotIdx: i, elo: 0, specs: [], unitsSpawned: 0, kills: 0, losses: 0, killPts: 0, lossPts: 0 }));
  }
  // 从 Summary.Participants 补全精确 Elo 与卡组双专精
  for (const part of model.Summary?.Participants ?? []) {
    const pl = players.get(part.Id);
    if (!pl) continue;
    if (part.OldRating) pl.elo = Math.round(part.OldRating);
    const spBytes = decodeBase64Bytes(part.Specs);
    const spNames: string[] = [];
    for (const id of spBytes) {
      const zh = SPEC_ZH[id];
      if (zh && !spNames.includes(zh)) spNames.push(zh);
    }
    pl.specs = spNames;
  }
  const unitInfos = model.Details?.UnitInfos ?? [];
  const detailUnits = model.Details?.Units ?? {};
  const deathByVictim = new Map<number, { killerNetId: number; timeSec: number }>();
  for (const d of model.Details?.UnitDeaths ?? []) {
    deathByVictim.set(d.VictimNetId, { killerNetId: d.KillerNetId, timeSec: d.Time });
  }

  const teamOf = (clientId: number): 0 | 1 => players.get(clientId)?.team ?? 0;

  const unitsMap = new Map<number, MutableUnit>();
  const missilesMap = new Map<number, MutableMissile>();
  const suppliesMap = new Map<number, MutableSupply>();
  const lastSmokeByUnit = new Map<number, { t: number; x: number; y: number; count: number }>();
  const shots: ReplayShot[] = [];
  const smokes: ReplaySmoke[] = [];
  const kills: ReplayKill[] = [];
  const vpScores: ReplayScore[] = [{ t: 0, alpha: 0, bravo: 0 }];
  const phaseScores: ReplayScore[] = [];
  const rawCaps: { t: number; zoneId: number; owner: -1 | 0 | 1; clientId: number }[] = [];
  const rawBldDestroys: { t: number; bldHash: number; killerNetId: number }[] = [];
  const seenBldHashes = new Set<number>();
  const econMut = new Map<number, { t: number[]; pts: number[]; inc: number[] }>();

  const td = new TextDecoder();
  let pos = 0;
  const n = sb.length;
  let records = 0;
  let transformFrames = 0;
  let artySmokes = 0;
  let maxT = header.durationMs;

  const pushUnitKf = (u: MutableUnit, tMs: number, force = false) => {
    const sx = u.px;
    const sy = mapH - u.pz;
    const elev = u.py;
    const yaw = quatYaw(u.qx, u.qy, u.qz, u.qw);
    if (!force && u.ts.length > 0) {
      const dt = tMs - u.lastT;
      const dist = Math.hypot(sx - u.lastX, sy - u.lastY);
      const de = Math.abs(elev - u.lastElev);
      // 服务端对车辆/步兵/直升机按 1 Hz（~1000 ms）发真实位移，中间穿插大量坐标未变的快照/转向心跳（d = 0）；
      // 必须忽略无位移包，否则会在 1 Hz 间隔内插入假静止关键帧，导致单位反复「急停→瞬移」卡顿。
      if (dist < 0.15 && de < 0.15) return;
      if (dt < 35) return;
      u.lastMoveT = tMs;
      // 仅在真正静止停顿（> 1.6 s 无位移）后重新起步时，在起步前 ~1 秒补保位帧避免提前漂移；
      // 若单步瞬移 > 120 m（如步兵乘载具下车），紧贴落点前 1 ms 切入，避免跨图拉丝。
      if (dt > 1600) {
        const holdT = dist > 120 ? Math.max(u.lastT + 1, tMs - 1) : Math.max(u.lastT + 1, tMs - 1000);
        if (holdT > u.lastT && holdT < tMs) {
          u.ts.push(holdT);
          u.xs.push(u.lastX);
          u.ys.push(u.lastY);
          u.es.push(u.lastElev);
          u.yaws.push(u.lastYaw);
        }
      }
    } else if (u.ts.length === 0) {
      u.lastMoveT = tMs;
    }
    u.lastT = tMs;
    u.lastX = sx;
    u.lastY = sy;
    u.lastElev = elev;
    u.lastYaw = yaw;
    u.ts.push(tMs);
    u.xs.push(sx);
    u.ys.push(sy);
    u.es.push(elev);
    u.yaws.push(yaw);
  };

  while (pos < n) {
    const [, pTag] = readVarint(sb, pos);
    const [recLen, pLen] = readVarint(sb, pTag);
    pos = pLen;
    const end = pos + recLen;
    if (end > n) break;

    let tMs = 0;
    let pkt: Uint8Array | null = null;
    while (pos < end) {
      const [ft, p1] = readVarint(sb, pos);
      pos = p1;
      const fn = ft >>> 3;
      const wt = ft & 7;
      if (wt === 0) {
        const [v, p2] = readVarint(sb, pos);
        pos = p2;
        if (fn === 2) tMs = v;
      } else if (wt === 2) {
        const [fl, p2] = readVarint(sb, pos);
        pos = p2;
        if (fn === 3) pkt = sb.subarray(pos, pos + fl);
        pos += fl;
      } else if (wt === 5) pos += 4;
      else if (wt === 1) pos += 8;
      else {
        pos = end;
        break;
      }
    }
    // 统一换算到开战基准；早于开战的记录钳到 0（消费方时间轴从 0 开始）
    tMs = Math.max(0, tMs - clockOffsetMs);
    records++;
    if (tMs > maxT) maxT = tMs;
    if (!pkt || pkt.length < 4) continue;

    const op = pkt[0];
    const pdv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);

    if (op === 0xd2 && pkt.length > 12) {
      // netEntityInstantiate
      const mask = pdv.getUint16(4, true);
      let off = 6;
      let prefab = "";
      if (mask & 1) {
        const [sl, o1] = readVarint(pkt, off);
        prefab = td.decode(pkt.subarray(o1, o1 + sl));
        off = o1 + sl;
      }
      if (prefab !== "Unit" && prefab !== "Missile" && prefab !== "Supply") continue;
      if (mask & 2) {
        // Missile / Supply 带前置 groupId/spawnType
        const [, oGrp] = readVarint(pkt, off);
        off = oGrp;
      }
      const [nidR, o2] = readVarint(pkt, off);
      const [cidR, o3] = readVarint(pkt, o2);
      const netId = zigzag(nidR);
      const clientId = zigzag(cidR);
      const [clen, o4] = readVarint(pkt, o3);
      const cdata = pkt.subarray(o4, o4 + clen);
      off = o4 + clen;

      const px = off + 12 <= pkt.length ? pdv.getFloat32(off, true) : 0;
      const py = off + 12 <= pkt.length ? pdv.getFloat32(off + 4, true) : 0;
      const pz = off + 12 <= pkt.length ? pdv.getFloat32(off + 8, true) : 0;
      const qx = off + 28 <= pkt.length ? pdv.getFloat32(off + 12, true) : 0;
      const qy = off + 28 <= pkt.length ? pdv.getFloat32(off + 16, true) : 0;
      const qz = off + 28 <= pkt.length ? pdv.getFloat32(off + 20, true) : 0;
      const qw = off + 28 <= pkt.length ? pdv.getFloat32(off + 24, true) : 1;

      if (prefab === "Unit") {
        const cf = parseProto(cdata);
        const det = detailUnits[String(netId)];
        const info = det ? unitInfos[det.InfoIndex] : undefined;
        let unitId = info?.UnitId ?? 0;
        let cost = info?.Cost ?? 0;
        let maxHp = 0;
        let inTransport = false;
        const cdataOpts: number[] = [];
        for (const f of cf) {
          if (f.fn === 1 && f.v !== undefined && !unitId) unitId = f.v;
          else if (f.fn === 6 && f.f !== undefined) maxHp = f.f;
          else if (f.fn === 7 && f.v !== undefined) cdataOpts.push(f.v);
          else if (f.fn === 9 && f.b && f.b.length > 0) inTransport = true;
          else if (f.fn === 30 && f.v !== undefined && !cost) cost = f.v;
        }
        const optionIds = info?.Options?.length ? [...info.Options] : cdataOpts;
        const status = initialStatus(cdata, unitId, optionIds, tMs);
        const owner = det?.ClientId ?? clientId;
        const team = teamOf(owner);
        const death = deathByVictim.get(netId);
        const u: MutableUnit = {
          netId,
          unitId,
          optionIds,
          clientId: owner,
          team,
          cost,
          maxHp,
          spawnMs: tMs,
          d4Ms: -1,
          lastMoveT: tMs,
          deathReason: 0,
          killerNetId: death?.killerNetId ?? 0,
          deathTimeSec: death?.timeSec ?? 0,
          px, py, pz, qx, qy, qz, qw,
          lastT: -1, lastX: 0, lastY: 0, lastElev: 0, lastYaw: 0,
          ts: [], xs: [], ys: [], es: [], yaws: [],
          garrison: inTransport ? [{ t: tMs, inBuilding: false, inTransport: true }] : [],
          status,
          radar: [],
        };
        pushUnitKf(u, tMs, true);
        unitsMap.set(netId, u);
        const pl = players.get(owner);
        if (pl) pl.unitsSpawned++;
      } else if (prefab === "Supply") {
        const cf = parseProto(cdata);
        let pts = 0;
        let owner = clientId;
        for (const f of cf) {
          if (f.fn === 1 && f.f !== undefined) pts = f.f;
          else if (f.fn === 9 && f.v !== undefined && f.v > 0) owner = f.v;
        }
        suppliesMap.set(netId, {
          netId,
          clientId: owner,
          team: teamOf(owner),
          spawnMs: tMs,
          despawnMs: -1,
          despawnReason: 0,
          x: px,
          y: mapH - pz,
          elev: py,
          initialPoints: pts,
          ptT: [tMs],
          ptV: [pts],
        });
      } else {
        const ms = readMissileShot(cdata);
        const m: MutableMissile = {
          netId,
          sourceNetId: ms.sourceNetId,
          ammoLeft: ms.ammoLeft,
          clientId,
          team: teamOf(clientId),
          spawnMs: tMs,
          despawnMs: -1,
          ammo: ms.ammo,
          px, py, pz,
          ts: [tMs],
          xs: [px],
          ys: [mapH - pz],
          es: [py],
        };
        missilesMap.set(netId, m);
      }
    } else if (op === 0xd6) {
      // netEntityFrameTransform（100% 精确位掩码解析）
      transformFrames++;
      let off = 3;
      const [, o1] = readVarint(pkt, off); // frameSeq
      const [, o2] = readVarint(pkt, o1); // serverTimeMs
      const [cnt, o3] = readVarint(pkt, o2);
      off = o3;
      for (let i = 0; i < cnt && off < pkt.length; i++) {
        const [nidR, oN] = readVarint(pkt, off);
        off = oN;
        const netId = zigzag(nidR);
        const bm = pkt[off++];
        const u = unitsMap.get(netId);
        const ms = u ? undefined : missilesMap.get(netId);

        if (bm === 0) {
          const sub = pdv.getUint16(off, true);
          off += 2;
          if (sub === 2 && off + 40 <= pkt.length) {
            if (u) {
              u.px = pdv.getFloat32(off, true);
              u.py = pdv.getFloat32(off + 4, true);
              u.pz = pdv.getFloat32(off + 8, true);
              u.qx = pdv.getFloat32(off + 12, true);
              u.qy = pdv.getFloat32(off + 16, true);
              u.qz = pdv.getFloat32(off + 20, true);
              u.qw = pdv.getFloat32(off + 24, true);
              pushUnitKf(u, tMs);
            } else if (ms) {
              ms.px = pdv.getFloat32(off, true);
              ms.py = pdv.getFloat32(off + 4, true);
              ms.pz = pdv.getFloat32(off + 8, true);
              ms.ts.push(tMs); ms.xs.push(ms.px); ms.ys.push(mapH - ms.pz); ms.es.push(ms.py);
            }
            off += 40;
          }
          continue;
        }
        let posChanged = false;
        if (bm & 1) { const v = pdv.getFloat32(off, true); off += 4; if (u) u.px = v; else if (ms) ms.px = v; posChanged = true; }
        if (bm & 2) { const v = pdv.getFloat32(off, true); off += 4; if (u) u.py = v; else if (ms) ms.py = v; posChanged = true; }
        if (bm & 4) { const v = pdv.getFloat32(off, true); off += 4; if (u) u.pz = v; else if (ms) ms.pz = v; posChanged = true; }
        if (bm & 8) { const v = pdv.getFloat32(off, true); off += 4; if (u) u.qx = v; }
        if (bm & 16) { const v = pdv.getFloat32(off, true); off += 4; if (u) u.qy = v; }
        if (bm & 32) { const v = pdv.getFloat32(off, true); off += 4; if (u) u.qz = v; }
        if (bm & 64) { const v = pdv.getFloat32(off, true); off += 4; if (u) u.qw = v; }
        if (bm & 128) off += 12; // scale Vector3

        if (u && posChanged) {
          pushUnitKf(u, tMs);
        } else if (ms && posChanged) {
          ms.ts.push(tMs);
          ms.xs.push(ms.px);
          ms.ys.push(mapH - ms.pz);
          ms.es.push(ms.py);
        }
      }
    } else if (op === 0xd4) {
      // netEntityDestroy
      const pf = parseProto(pkt, 4);
      let netId = 0;
      let reason = 0;
      for (const f of pf) {
        if (f.fn === 1 && f.v !== undefined) netId = f.v;
        else if (f.fn === 3 && f.v !== undefined) reason = f.v;
      }
      const u = unitsMap.get(netId);
      if (u && u.d4Ms < 0) {
        u.d4Ms = tMs;
        // 不在此处立即计击杀或直接把残骸拉满 30 s；等流解析结束后按 UnitDeaths 与真实 30 s 清理延迟精确结算
      } else {
        const ms = missilesMap.get(netId);
        if (ms && ms.despawnMs < 0) ms.despawnMs = tMs;
        else {
          const sp = suppliesMap.get(netId);
          if (sp && sp.despawnMs < 0) {
            sp.despawnMs = tMs;
            sp.despawnReason = reason;
          }
        }
      }
    } else if (op === 0xd1 && pkt.length > 8) {
      // D1 同步批次：含单位命令（雷达开关 0x0a / 消息 22）
      readRadarFrame(pkt, tMs, unitsMap);
    } else if (op === 0xdd && pkt.length > 8) {
      // GalaxyVarsFrame：捕获补给堆剩余补给点（a2 03 04 <float32>）与单位血量/压制（a2 01/05）
      forEachGalaxyVarEntity(pkt, (netId, raw) => {
        if (raw[0] !== 0xa2) return;
        const u = unitsMap.get(netId);
        if (u) readUnitStatusVars(raw, tMs, u.status);
        const sp = suppliesMap.get(netId);
        if (sp && raw.length >= 7 && raw[1] === 0x03 && raw[2] === 0x04) {
          const val = new DataView(raw.buffer, raw.byteOffset + 3, 4).getFloat32(0, true);
          if (Number.isFinite(val) && val >= 0 && val <= 100000) {
            const lastT = sp.ptT[sp.ptT.length - 1];
            const lastV = sp.ptV[sp.ptV.length - 1];
            if (Math.abs(val - lastV) >= 25 || tMs - lastT >= 1000) {
              sp.ptT.push(tMs);
              sp.ptV.push(val);
            }
          }
        }
      });
    } else if (op === 0x02 && pkt.length > 6) {
      // RouteNetEntity: WeaponShot / UnitAbility / LoadUnit / UnloadUnit
      const ext = pkt[1];
      let off = 4;
      const [nidR, o1] = readVarint(pkt, off);
      const netId = zigzag(nidR);
      off = o1 + 1; // skip sub-byte 0x00
      const [plen, o2] = readVarint(pkt, off);
      const plEnd = Math.min(pkt.length, o2 + plen);

      if (ext === 0x64) {
        // WeaponEvent -> WeaponShot (101)
        const pf = parseProto(pkt, o2, plEnd);
        let code = 0;
        let inner: Uint8Array | undefined;
        for (const f of pf) {
          if (f.fn === 1 && f.v !== undefined) code = f.v;
          else if (f.fn === 3 && f.b) inner = f.b;
        }
        if (code === 101 && inner) {
          const i1 = parseProto(inner);
          const shotBuf = i1.find((f) => f.fn === 1 && f.b)?.b;
          if (shotBuf) {
            const sp = parseProto(shotBuf);
            let targetNetId = 0;
            let weaponSlot = 0;
            let pitchDeg = 315;
            let gx = 0;
            let gy = 0;
            let ammoLeft: number | undefined;
            let gBuf: Uint8Array | undefined;
            for (const f of sp) {
              if (f.fn === 1 && f.f !== undefined) pitchDeg = f.f;
              else if (f.fn === 3 && f.v !== undefined) weaponSlot = f.v;
              else if (f.fn === 5 && f.b && f.b.length > 0) gBuf = f.b;
              else if (f.fn === 6 && f.v !== undefined) targetNetId = f.v;
              else if (f.fn === 9 && f.v !== undefined) ammoLeft = f.v;
            }
            if (gBuf) {
              const gp = parseProto(gBuf);
              let rawX = 0;
              let rawZ = 0;
              for (const gf of gp) {
                if (gf.fn === 1 && gf.f !== undefined) rawX = gf.f;
                else if (gf.fn === 3 && gf.f !== undefined) rawZ = gf.f;
              }
              gx = rawX;
              gy = mapH - rawZ;
            }
            if (targetNetId > 0 || (gx !== 0 && gy !== 0)) {
              shots.push({ t: tMs, shooterNetId: netId, targetNetId, gx, gy, weaponSlot, ...(ammoLeft !== undefined ? { ammoLeft } : {}) });
            }
            // 识别迫击炮/榴弹炮/火箭炮烟幕弹（fn3 = Ammunition.Id），按射程与仰角估算落地时刻生成完整炮击烟幕墙
            const smSpec = artillerySmoke[weaponSlot];
            if (smSpec && gx !== 0 && gy !== 0) {
              const u = unitsMap.get(netId);
              if (u) {
                const dist = Math.hypot(gx - u.px, gy - (mapH - u.pz));
                const elevDeg = Math.max(15, Math.min(78, pitchDeg > 180 ? 360 - pitchDeg : Math.abs(pitchDeg) || 45));
                const vHoriz = Math.max(45, smSpec.speed * Math.cos((elevDeg * Math.PI) / 180));
                const flightMs = Math.round(Math.max(1500, Math.min(24000, (dist / vHoriz) * 1000)));
                const landT = tMs + flightMs;
                smokes.push({
                  t: landT,
                  endT: landT + smSpec.durMs,
                  x: gx,
                  y: gy,
                  r: smSpec.r,
                  unitNetId: netId,
                  team: u.team,
                  source: "arty",
                });
                artySmokes++;
              }
            }
          }
        }
      } else if (ext === 0xaa) {
        // UnitAbility -> Smoke (1)。注：单位在补给点补充烟幕弹时也会发 type=1，此时剩余数量 count 增加而非减少
        const pf = parseProto(pkt, o2, plEnd);
        const abBuf = pf.find((f) => f.fn === 1 && f.b)?.b;
        if (abBuf) {
          const ap = parseProto(abBuf);
          const ability = ap.find((f) => f.fn === 1)?.v ?? 0;
          if (ability === 1) {
            const count = ap.find((f) => f.fn === 3)?.v ?? 0;
            const u = unitsMap.get(netId);
            if (u) {
              const sx = u.px;
              const sy = mapH - u.pz;
              const prev = lastSmokeByUnit.get(netId);
              if (prev && count > prev.count) {
                // 烟幕弹药补给，不生成烟幕
                prev.count = count;
              } else if (!prev || tMs - prev.t >= 4000 || Math.hypot(sx - prev.x, sy - prev.y) >= 18) {
                lastSmokeByUnit.set(netId, { t: tMs, x: sx, y: sy, count });
                const def = unitDef(u.unitId);
                smokes.push({
                  t: tMs,
                  endT: tMs + 30000, // 游戏 database.json: SmokeDuration = 30s
                  x: sx,
                  y: sy,
                  r: def?.type === "Infantry" ? 30 : 35, // database.json: 步兵 30 m / 载具 35 m（引擎米）
                  unitNetId: netId,
                  team: u.team,
                  source: "unit",
                });
              } else {
                prev.count = count;
              }
            }
          }
        }
      } else if (ext === 0x32 || ext === 0x33) {
        // LoadUnit (0x32) / UnloadUnit (0x33)
        const u = unitsMap.get(netId);
        if (u) {
          if (ext === 0x33) {
            u.garrison.push({ t: tMs, inBuilding: false, inTransport: false });
          } else {
            const pf = parseProto(pkt, o2, plEnd);
            const cBuf = pf.find((f) => f.fn === 1 && f.b)?.b;
            const kind = cBuf ? (parseProto(cBuf).find((f) => f.fn === 2)?.v ?? 0) : 0;
            u.garrison.push({ t: tMs, inBuilding: kind === 2, inTransport: kind !== 2 });
          }
        }
      } else if (ext === 0x18) {
        // UnitGetCriticalEffect：完整四项部件等级 JSON，空字串清除全部损伤
        readComponentFrame(pkt, tMs, (id) => unitsMap.get(id)?.status);
      }
    } else if (op === 0x00 && pkt.length >= 6) {
      const ext = pkt[1];
      if (ext === 0x54) {
        // 建筑摧毁事件（fn1 = 场景建筑实例 ID, fn3 = 摧毁者 netId）
        const pf = parseProto(pkt, 4);
        const bldHash = pf.find((f) => f.fn === 1)?.v ?? 0;
        const killerNetId = pf.find((f) => f.fn === 3)?.v ?? 0;
        if (!seenBldHashes.has(bldHash)) {
          seenBldHashes.add(bldHash);
          rawBldDestroys.push({ t: tMs, bldHash, killerNetId });
        }
      } else if (ext === 0x78) {
        // 每 5 秒下发全员经济同步（fn1 重复: {fn1: clientId, fn2: {fn5: 可用点数 float, fn6: 每秒收入 float}}）
        const pf = parseProto(pkt, 4);
        for (const f of pf) {
          if (f.fn !== 1 || !f.b) continue;
          const ip = parseProto(f.b);
          const cid = ip.find((x) => x.fn === 1)?.v ?? 0;
          const sBuf = ip.find((x) => x.fn === 2 && x.b)?.b;
          if (!cid || !sBuf || sBuf.length === 0) continue;
          const sp = parseProto(sBuf);
          const pts = sp.find((x) => x.fn === 5)?.f;
          const inc = sp.find((x) => x.fn === 6)?.f;
          if (pts === undefined && inc === undefined) continue;
          let rec = econMut.get(cid);
          if (!rec) { rec = { t: [], pts: [], inc: [] }; econMut.set(cid, rec); }
          const lastPts = rec.pts.length ? rec.pts[rec.pts.length - 1] : 0;
          const lastInc = rec.inc.length ? rec.inc[rec.inc.length - 1] : 0;
          rec.t.push(tMs);
          rec.pts.push(pts ?? lastPts);
          rec.inc.push(inc ?? lastInc);
        }
      } else if (ext === 0x51) {
        const pf = parseProto(pkt, 4);
        const code = pf.find((f) => f.fn === 1)?.v ?? 0;
        if (code === 3) {
          // 占领点归属变动（fn1: {fn1: zoneId, fn2: teamCode(1=Alpha, 4=Bravo)}, fn2: 1=占领 / 缺省=中立化, fn3: clientId）
          const b2 = pf.find((f) => f.fn === 2 && f.b)?.b;
          if (b2) {
            const inner = parseProto(b2);
            const zBuf = inner.find((f) => f.fn === 1 && f.b)?.b;
            const captured = (inner.find((f) => f.fn === 2)?.v ?? 0) === 1;
            const cid = inner.find((f) => f.fn === 3)?.v ?? 0;
            if (zBuf) {
              const zp = parseProto(zBuf);
              const zoneId = zp.find((f) => f.fn === 1)?.v ?? 0;
              const teamCode = zp.find((f) => f.fn === 2)?.v ?? 0;
              if (zoneId > 0) {
                const team: 0 | 1 = teamCode === 4 ? 1 : teamCode === 1 ? 0 : teamOf(cid);
                rawCaps.push({ t: tMs, zoneId, owner: captured ? team : -1, clientId: cid });
              }
            }
          }
        } else if (code === 12) {
          // 当前阶段占点领先读条（每阶段结束归零）
          const b2 = pf.find((f) => f.fn === 2 && f.b)?.b;
          if (b2 && b2.length >= 8) {
            const sdv = new DataView(b2.buffer, b2.byteOffset, b2.byteLength);
            const alpha = sdv.getInt32(0, true);
            const bravo = sdv.getInt32(4, true);
            const prev = phaseScores[phaseScores.length - 1];
            if (!prev || prev.alpha !== alpha || prev.bravo !== bravo) {
              phaseScores.push({ t: tMs, alpha, bravo });
            }
          }
        } else if (code === 13) {
          // 真正的阶段结算大比分（Victory Points，与 replay_model.TeamMatchPoints 一致）
          const b2 = pf.find((f) => f.fn === 2 && f.b)?.b;
          if (b2 && b2.length >= 8) {
            const sdv = new DataView(b2.buffer, b2.byteOffset, b2.byteLength);
            const alpha = sdv.getInt32(0, true);
            const bravo = sdv.getInt32(4, true);
            vpScores.push({ t: tMs, alpha, bravo });
          }
        }
      }
    }
  }

  const finalDuration = Math.max(header.durationMs, maxT);
  header.durationMs = finalDuration;

  // 推算对局起始 Unix 时间戳（实测服务端在阵亡/RTB 后固定延迟 30.0 s 发 0xd4），用来补全终局最后 30 s 内的阵亡时间
  const startSamples: number[] = [];
  for (const u of unitsMap.values()) {
    if (u.killerNetId > 0 && u.deathTimeSec > 0 && u.d4Ms >= 30000) {
      startSamples.push(u.deathTimeSec - (u.d4Ms - 30000) / 1000);
    }
  }
  startSamples.sort((a, b) => a - b);
  const matchStartSec = startSamples.length ? startSamples[startSamples.length >> 1] : 0;

  const units: ReplayUnitTrack[] = [];
  const unitByNetId = new Map<number, ReplayUnitTrack>();
  const pendingKills: { u: MutableUnit; track: ReplayUnitTrack; killMs: number; impactMs: number }[] = [];

  for (const u of unitsMap.values()) {
    const baseDef = unitDef(u.unitId);
    const mods = baseDef ? optionIdsToMods(baseDef, u.optionIds) : undefined;
    const def = baseDef ? resolveUnit(baseDef, mods) : undefined;
    const isAir = def?.type === "Plane" || def?.type === "Helicopter";
    let deathReason = 0;
    let despawnMs = finalDuration + 1000;
    let killMs = -1;

    if (u.killerNetId > 0) {
      // 真实被击毁（位于 Details.UnitDeaths）
      deathReason = 2;
      killMs = u.d4Ms >= 0
        ? Math.max(u.spawnMs, u.d4Ms - 30000)
        : matchStartSec > 0 && u.deathTimeSec > 0
          ? Math.max(u.spawnMs, Math.min(finalDuration, Math.round((u.deathTimeSec - matchStartSec) * 1000)))
          : finalDuration;
      if (isAir) {
        // 飞机/直升机被击落后会继续坠落 2–5 秒再撞地：保留完整坠机动画，裁掉撞地后 25–28 s 的静态残骸
        const impactMs = Math.max(killMs, Math.min(u.d4Ms >= 0 ? u.d4Ms : finalDuration, u.lastMoveT + 250));
        despawnMs = impactMs;
      } else {
        despawnMs = killMs;
      }
    } else if (u.d4Ms >= 0) {
      // 返回基地 / 撤出战场（不在 UnitDeaths 中）：绝不计入击杀或战损，并裁掉离场后 30–34 s 的边缘滞留
      deathReason = 1;
      const rtbExit = Math.max(u.d4Ms - 35000, Math.min(u.d4Ms - 30000, u.lastMoveT + 300));
      despawnMs = Math.max(u.spawnMs, rtbExit);
    }

    const track: ReplayUnitTrack = {
      netId: u.netId,
      unitId: u.unitId,
      optionIds: u.optionIds,
      mods,
      clientId: u.clientId,
      team: u.team,
      cost: u.cost || def?.cost || 0,
      maxHp: u.maxHp,
      spawnMs: u.spawnMs,
      despawnMs,
      deathMs: deathReason === 2 ? killMs : -1,
      deathReason,
      killerNetId: u.killerNetId,
      t: Uint32Array.from(u.ts),
      x: Float32Array.from(u.xs),
      y: Float32Array.from(u.ys),
      elev: Float32Array.from(u.es),
      yaw: Float32Array.from(u.yaws),
      garrison: u.garrison,
      ...(u.status.health.length || u.status.stress.length || u.status.components.length ? { status: u.status } : {}),
      ...(u.radar.length ? { radar: u.radar } : {}),
    };
    units.push(track);
    unitByNetId.set(track.netId, track);
    if (killMs >= 0) pendingKills.push({ u, track, killMs, impactMs: despawnMs });
  }

  for (const pk of pendingKills) {
    const posAt = sampleUnitAt(pk.track, pk.impactMs) ?? {
      x: pk.track.x[pk.track.x.length - 1] ?? 0,
      y: pk.track.y[pk.track.y.length - 1] ?? 0,
    };
    const kTrack = unitByNetId.get(pk.u.killerNetId);
    const killerClientId = kTrack?.clientId ?? 0;
    const killerTeam: 0 | 1 = kTrack ? kTrack.team : pk.u.team === 0 ? 1 : 0;
    const victimCost = pk.track.cost;
    kills.push({
      t: pk.killMs,
      killerNetId: pk.u.killerNetId,
      victimNetId: pk.u.netId,
      killerClientId,
      victimClientId: pk.u.clientId,
      killerTeam,
      victimTeam: pk.u.team,
      victimCost,
      x: posAt.x,
      y: posAt.y,
    });
    const vPl = players.get(pk.u.clientId);
    if (vPl) {
      vPl.losses++;
      vPl.lossPts += victimCost;
    }
    const kPl = players.get(killerClientId);
    if (kPl) {
      kPl.kills++;
      kPl.killPts += victimCost;
    }
  }
  kills.sort((a, b) => a.t - b.t);

  // 自动将 0x00 0x51 code 3 的 zoneId 一对一映射到地图 caps（按占点时刻该玩家地面单位是否在多边形内打分）
  const capEvents: ReplayCapEvent[] = [];
  if (caps.length > 0 && rawCaps.length > 0) {
    const groundByClient = new Map<number, ReplayUnitTrack[]>();
    for (const tr of units) {
      const def = unitDef(tr.unitId);
      if (def?.type === "Plane" || def?.type === "Helicopter") continue;
      let arr = groundByClient.get(tr.clientId);
      if (!arr) { arr = []; groundByClient.set(tr.clientId, arr); }
      arr.push(tr);
    }
    const scoresByZone = new Map<number, Float64Array>();
    for (const ev of rawCaps) {
      let row = scoresByZone.get(ev.zoneId);
      if (!row) { row = new Float64Array(caps.length); scoresByZone.set(ev.zoneId, row); }
      const gList = groundByClient.get(ev.clientId);
      if (!gList) continue;
      for (const tr of gList) {
        const s = sampleUnitAt(tr, ev.t);
        if (!s || s.inTransport) continue;
        for (let ci = 0; ci < caps.length; ci++) {
          const cap = caps[ci];
          if (cap.poly.length >= 3 && pointInPoly(s.x, s.y, cap.poly)) {
            row[ci] += 10;
          } else {
            const d = Math.hypot(s.x - cap.c[0], s.y - cap.c[1]);
            if (d < 190) row[ci] += (190 - d) / 190 * 2.5;
          }
        }
      }
    }
    const pairs: { zid: number; ci: number; sc: number }[] = [];
    for (const [zid, row] of scoresByZone) {
      for (let ci = 0; ci < caps.length; ci++) {
        if (row[ci] > 0) pairs.push({ zid, ci, sc: row[ci] });
      }
    }
    pairs.sort((a, b) => b.sc - a.sc);
    const zoneToCap = new Map<number, number>();
    const usedCap = new Set<number>();
    for (const p of pairs) {
      if (zoneToCap.has(p.zid) || usedCap.has(p.ci)) continue;
      zoneToCap.set(p.zid, p.ci);
      usedCap.add(p.ci);
    }
    for (const ev of rawCaps) {
      const ci = zoneToCap.get(ev.zoneId);
      if (ci !== undefined) capEvents.push({ t: ev.t, capIdx: ci, owner: ev.owner });
    }
    capEvents.sort((a, b) => a.t - b.t);
  }

  const missiles: ReplayMissileTrack[] = [];
  for (const m of missilesMap.values()) {
    missiles.push({
      netId: m.netId,
      sourceNetId: m.sourceNetId,
      clientId: m.clientId,
      team: m.team,
      spawnMs: m.spawnMs,
      despawnMs: m.despawnMs < 0 ? m.ts[m.ts.length - 1] + 500 : m.despawnMs,
      ammo: m.ammo,
      t: Uint32Array.from(m.ts),
      x: Float32Array.from(m.xs),
      y: Float32Array.from(m.ys),
      elev: Float32Array.from(m.es),
    });
  }

  // 本局用到的弹药：开火记录（weaponSlot）与导弹（ammo）查弹药表
  const ammo = new Map<number, ReplayAmmo>();
  for (const s of shots) {
    const row = ammoTable.get(s.weaponSlot);
    if (row) ammo.set(s.weaponSlot, row);
  }
  for (const m of missiles) {
    const row = ammoTable.get(m.ammo);
    if (row) ammo.set(m.ammo, row);
  }

  const supplies: ReplaySupply[] = [];
  for (const s of suppliesMap.values()) {
    supplies.push({
      netId: s.netId,
      clientId: s.clientId,
      team: s.team,
      spawnMs: s.spawnMs,
      despawnMs: s.despawnMs < 0 ? finalDuration + 1000 : s.despawnMs,
      despawnReason: s.despawnReason,
      x: s.x,
      y: s.y,
      elev: s.elev,
      initialPoints: s.initialPoints,
      ptT: Uint32Array.from(s.ptT),
      ptV: Float32Array.from(s.ptV),
    });
  }

  // 合并并按落地/生效时刻排序（包含载具自烟与迫击炮/榴弹炮烟幕弹）
  smokes.sort((a, b) => a.t - b.t);

  // 将 0x00 0x54 建筑摧毁事件（仅带场景 ID 与摧毁者 netId）反查为真实弹着点 (x, y)
  const shotsByShooter = new Map<number, ReplayShot[]>();
  for (const s of shots) {
    let arr = shotsByShooter.get(s.shooterNetId);
    if (!arr) { arr = []; shotsByShooter.set(s.shooterNetId, arr); }
    arr.push(s);
  }
  const buildingDestroys: ReplayBuildingDestroy[] = [];
  for (const ev of rawBldDestroys) {
    let bx = 0, by = 0, found = false;
    const kShots = shotsByShooter.get(ev.killerNetId);
    if (kShots) {
      // 1. 优先取摧毁前 25 s 内最近的对地轰炸/炮击弹着点
      for (let i = kShots.length - 1; i >= 0; i--) {
        const s = kShots[i];
        if (s.t > ev.t + 500) continue;
        if (ev.t - s.t > 25000) break;
        if (s.gx !== 0 && s.gy !== 0) {
          bx = s.gx; by = s.gy; found = true;
          break;
        }
        if (s.targetNetId > 0) {
          const tgt = unitByNetId.get(s.targetNetId);
          const tp = tgt ? sampleUnitAt(tgt, Math.min(ev.t, tgt.despawnMs)) : null;
          if (tp) { bx = tp.x; by = tp.y; found = true; break; }
        }
      }
    }
    if (!found) {
      // 2. 检查摧毁者所属玩家在 ±3 s 内落地的导弹/巡航弹
      const kTrack = unitByNetId.get(ev.killerNetId);
      if (kTrack) {
        for (const m of missiles) {
          if (m.clientId === kTrack.clientId && Math.abs(m.despawnMs - ev.t) <= 3000 && m.x.length > 0) {
            bx = m.x[m.x.length - 1];
            by = m.y[m.y.length - 1];
            found = true;
            break;
          }
        }
        if (!found) {
          const kp = sampleUnitAt(kTrack, ev.t);
          if (kp) { bx = kp.x; by = kp.y; found = true; }
        }
      }
    }
    if (found) {
      buildingDestroys.push({ t: ev.t, bldHash: ev.bldHash, killerNetId: ev.killerNetId, x: bx, y: by });
    }
  }
  buildingDestroys.sort((a, b) => a.t - b.t);

  // 紧凑打包每名玩家的 5 秒实时经济曲线
  const econ = new Map<number, ReplayPlayerEcon>();
  for (const [cid, rec] of econMut) {
    econ.set(cid, {
      t: Uint32Array.from(rec.t),
      pts: Float32Array.from(rec.pts),
      inc: Float32Array.from(rec.inc),
    });
  }

  // 若 code 13 缺失终局大比分但 replay_model.TeamMatchPoints 存在，则补齐终局点
  const finalVpBytes = decodeBase64Bytes(model.TeamMatchPoints);
  if (vpScores.length <= 1 && finalVpBytes.length >= 2) {
    vpScores.push({ t: finalDuration, alpha: finalVpBytes[0], bravo: finalVpBytes[1] });
  }
  vpScores.sort((a, b) => a.t - b.t);
  // 对齐后时间轴以开战为 0：阶段边界在 15 / 30 分钟（旧基准含 ~60 s 部署准备时为 960 / 1860 s）
  const phaseEndsMs = vpScores.filter((v) => v.t > 0 && v.t < finalDuration - 10000).map((v) => v.t);
  if (phaseEndsMs.length === 0 && finalDuration > 900000) {
    if (finalDuration > 900000) phaseEndsMs.push(900000);
    if (finalDuration > 1800000) phaseEndsMs.push(1800000);
  }

  const ammoPools = new Map<number, Map<number, AmmoPool>>();
  // 开火记录 + 导弹发射记录（Missile 实体：sourceNetId + ammo + AmmoLeft）合并成一条时间线
  const ammoEvents: { t: number; netId: number; ammoId: number; left: number }[] = [];
  for (const s of shots) ammoEvents.push({ t: s.t, netId: s.shooterNetId, ammoId: s.weaponSlot, left: s.ammoLeft ?? 0 });
  for (const m of missilesMap.values()) {
    if (m.sourceNetId) ammoEvents.push({ t: m.spawnMs, netId: m.sourceNetId, ammoId: m.ammo, left: m.ammoLeft ?? 0 });
  }
  ammoEvents.sort((a, b) => a.t - b.t);
  for (const ev of ammoEvents) {
    let byAmmo = ammoPools.get(ev.netId);
    if (!byAmmo) ammoPools.set(ev.netId, (byAmmo = new Map()));
    let pool = byAmmo.get(ev.ammoId);
    if (!pool) {
      pool = { ammoId: ev.ammoId, name: ammoTable.get(ev.ammoId)?.name ?? `#${ev.ammoId}`, t: [], left: [], max: 0 };
      byAmmo.set(ev.ammoId, pool);
    }
    const prevLeft = pool.left.length ? pool.left[pool.left.length - 1] : undefined;
    const prevT = pool.t.length ? pool.t[pool.t.length - 1] : -1;
    if (prevLeft !== undefined && ev.left > prevLeft && ev.t - prevT > 1000) {
      // 补给/装填：回放没有补给事件，用“下次开火 AmmoLeft 回升”反推——在该开火前 1 秒插一条补满记录
      pool.t.push(ev.t - 1000);
      pool.left.push(ev.left + 1);
    }
    pool.t.push(ev.t);
    pool.left.push(ev.left);
    if (ev.left + 1 > pool.max) pool.max = ev.left + 1;
  }

  return {
    header,
    players,
    units,
    unitByNetId,
    missiles,
    shots,
    ammo,
    ammoPools,
    smokes,
    supplies,
    kills,
    capEvents,
    capCount: caps.length,
    buildingDestroys,
    econ,
    vpScores,
    phaseScores,
    phaseEndsMs,
    stats: { records, transformFrames, buildingDestroys: rawBldDestroys.length, artySmokes },
  };
}

// ---------- O(log K) 时间轴采样 ----------

function upperBound(arr: Uint32Array, val: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= val) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 阵亡残骸在场上停留的最长时间（秒），与 BA-Briefing scene.ts 的 WRECK_SECONDS 一致。 */
export const WRECK_SECONDS = 30;

export type UnitPhase = "absent" | "alive" | "wreck";

/**
 * 单位在 tMs 时刻的阶段（语义对齐 BA-Briefing scene.ts unitPhase）：
 * - spawnMs 之前：absent；
 * - 已击毁（t >= deathMs）：飞机/直升机直接 absent（不留残骸，same as Briefing playback 的 air wreck 跳过）；
 *   步兵 absent；地面载具在击毁位置留灰暗残骸，最多 WRECK_SECONDS 秒（服务端 0xd4 回收包固定延迟 30 s 到达），之后 absent；
 * - despawnMs 之后：absent（撤离/退还，或轨迹被裁剪）；
 * - 其余：alive。
 */
export function unitPhaseAt(track: ReplayUnitTrack, tMs: number): UnitPhase {
  if (tMs < track.spawnMs) return "absent";
  if (track.deathMs >= 0 && tMs >= track.deathMs) {
    const def = trackUnitDef(track);
    if (def?.type === "Plane" || def?.type === "Helicopter" || def?.type === "Infantry") return "absent";
    return tMs < track.deathMs + WRECK_SECONDS * 1000 ? "wreck" : "absent";
  }
  if (tMs > track.despawnMs) return "absent";
  return "alive";
}

/**
 * 单位在 t 时刻的雷达开关（0xd1 0x00 观测到的命令；没有观测记录时返回 null）。
 * 与 BA-Briefing 的 radarStatusAt 一致：只把已观测到的开关命令当状态，不猜。
 */
export function radarOnAt(track: ReplayUnitTrack, tMs: number): boolean | null {
  const r = track.radar;
  if (!r || !r.length) return null;
  let lo = 0, hi = r.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (r[mid][0] <= tMs) lo = mid + 1;
    else hi = mid;
  }
  const s = r[lo - 1];
  return s ? s[1] === 1 : null;
}

/** 某弹药池在 t 时刻的剩余量：取最后一次开火后的 AmmoLeft；还没开过火时为满弹（max）。 */
export function ammoLeftAt(pool: AmmoPool, tMs: number): number {
  const { t, left, max } = pool;
  let lo = 0, hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid] <= tMs) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? max : left[lo - 1];
}

export function sampleUnitAt(track: ReplayUnitTrack, tMs: number): { x: number; y: number; elev: number; yaw: number; inBuilding: boolean; inTransport: boolean } | null {
  if (tMs < track.spawnMs || tMs > track.despawnMs || track.t.length === 0) return null;
  const idx = upperBound(track.t, tMs);
  let x: number, y: number, elev: number, yaw: number;
  if (idx <= 0) {
    x = track.x[0]; y = track.y[0]; elev = track.elev[0]; yaw = track.yaw[0];
  } else if (idx >= track.t.length) {
    const last = track.t.length - 1;
    x = track.x[last]; y = track.y[last]; elev = track.elev[last]; yaw = track.yaw[last];
  } else {
    const i0 = idx - 1;
    const i1 = idx;
    const dt = track.t[i1] - track.t[i0];
    const a = dt > 0 ? Math.min(1, Math.max(0, (tMs - track.t[i0]) / dt)) : 0;
    x = track.x[i0] + (track.x[i1] - track.x[i0]) * a;
    y = track.y[i0] + (track.y[i1] - track.y[i0]) * a;
    elev = track.elev[i0] + (track.elev[i1] - track.elev[i0]) * a;
    let dy = track.yaw[i1] - track.yaw[i0];
    if (dy > Math.PI) dy -= Math.PI * 2;
    else if (dy < -Math.PI) dy += Math.PI * 2;
    yaw = track.yaw[i0] + dy * a;
  }
  let inBuilding = false;
  let inTransport = false;
  for (let i = track.garrison.length - 1; i >= 0; i--) {
    if (track.garrison[i].t <= tMs) {
      inBuilding = track.garrison[i].inBuilding;
      inTransport = track.garrison[i].inTransport;
      break;
    }
  }
  return { x, y, elev, yaw, inBuilding, inTransport };
}

export function sampleReplayFrame(replay: ParsedReplay, tMs: number): ReplayFrame {
  const firingSet = new Set<number>();
  const activeShots: SampledShot[] = [];
  const shotWindow = 1400;

  // 二分定位 [tMs - shotWindow, tMs] 区间内的开火事件
  let lo = 0, hi = replay.shots.length;
  const tStart = Math.max(0, tMs - shotWindow);
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (replay.shots[mid].t < tStart) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < replay.shots.length && replay.shots[i].t <= tMs; i++) {
    const s = replay.shots[i];
    const shooter = replay.unitByNetId.get(s.shooterNetId);
    if (!shooter) continue;
    const sp = sampleUnitAt(shooter, s.t);
    if (!sp) continue;
    let bx = s.gx, by = s.gy, be = sp.elev;
    if (s.targetNetId > 0) {
      const tgt = replay.unitByNetId.get(s.targetNetId);
      const tp = tgt ? sampleUnitAt(tgt, s.t) : null;
      if (!tp) continue;
      bx = tp.x; by = tp.y; be = tp.elev;
    }
    firingSet.add(s.shooterNetId);
    activeShots.push({
      shot: s,
      ax: sp.x, ay: sp.y, ae: sp.elev,
      bx, by, be,
      team: shooter.team,
      ageMs: tMs - s.t,
    });
  }

  const units: SampledUnit[] = [];
  for (const track of replay.units) {
    const phase = unitPhaseAt(track, tMs);
    if (phase === "absent") continue;
    // 残骸冻结在击毁时刻的位置（与 BA-Briefing 一致：wreck 用 u.death 取样，不跟随死后轨迹）
    const s = sampleUnitAt(track, phase === "wreck" ? track.deathMs : tMs);
    if (!s) continue;
    units.push({
      track,
      x: s.x,
      y: s.y,
      elev: s.elev,
      yaw: s.yaw,
      inBuilding: s.inBuilding,
      inTransport: s.inTransport,
      firing: phase === "alive" && firingSet.has(track.netId),
      phase,
    });
  }

  const missiles: SampledMissile[] = [];
  for (const m of replay.missiles) {
    if (tMs < m.spawnMs || tMs > m.despawnMs || m.t.length === 0) continue;
    const idx = upperBound(m.t, tMs);
    let x: number, y: number, elev: number;
    if (idx <= 0) {
      x = m.x[0]; y = m.y[0]; elev = m.elev[0];
    } else if (idx >= m.t.length) {
      const last = m.t.length - 1;
      x = m.x[last]; y = m.y[last]; elev = m.elev[last];
    } else {
      const i0 = idx - 1, i1 = idx;
      const dt = m.t[i1] - m.t[i0];
      const a = dt > 0 ? Math.min(1, Math.max(0, (tMs - m.t[i0]) / dt)) : 0;
      x = m.x[i0] + (m.x[i1] - m.x[i0]) * a;
      y = m.y[i0] + (m.y[i1] - m.y[i0]) * a;
      elev = m.elev[i0] + (m.elev[i1] - m.elev[i0]) * a;
    }
    const prevIdx = Math.max(0, Math.min(m.t.length - 1, idx - 2));
    missiles.push({ track: m, x, y, elev, px: m.x[prevIdx], py: m.y[prevIdx], pe: m.elev[prevIdx] });
  }

  const smokes: ReplaySmoke[] = [];
  for (const sm of replay.smokes) {
    if (sm.t <= tMs && tMs <= sm.endT) smokes.push(sm);
  }

  const supplies: SampledSupply[] = [];
  for (const sp of replay.supplies) {
    if (tMs < sp.spawnMs || tMs > sp.despawnMs) continue;
    let pts = sp.initialPoints;
    if (sp.ptT.length > 0) {
      const idx = upperBound(sp.ptT, tMs);
      pts = sp.ptV[Math.max(0, Math.min(sp.ptV.length - 1, idx - 1))];
    }
    supplies.push({ supply: sp, points: pts });
  }

  const recentKills: ReplayKill[] = [];
  for (const k of replay.kills) {
    if (k.t <= tMs && tMs - k.t <= 5000) recentKills.push(k);
  }

  const capOwners: (-1 | 0 | 1)[] = new Array(replay.capCount).fill(-1);
  for (const ce of replay.capEvents) {
    if (ce.t > tMs) break;
    capOwners[ce.capIdx] = ce.owner;
  }

  let vp = { alpha: 0, bravo: 0 };
  for (let i = replay.vpScores.length - 1; i >= 0; i--) {
    if (replay.vpScores[i].t <= tMs) {
      vp = { alpha: replay.vpScores[i].alpha, bravo: replay.vpScores[i].bravo };
      break;
    }
  }

  let phaseTick = { alpha: 0, bravo: 0 };
  for (let i = replay.phaseScores.length - 1; i >= 0; i--) {
    if (replay.phaseScores[i].t <= tMs) {
      phaseTick = { alpha: replay.phaseScores[i].alpha, bravo: replay.phaseScores[i].bravo };
      break;
    }
  }

  return { tMs, units, missiles, shots: activeShots, smokes, supplies, recentKills, capOwners, vp, phaseTick };
}

/** 采样某玩家在 tMs 时刻的实时可用部署点数与每秒净收入 */
export function samplePlayerEcon(replay: ParsedReplay, clientId: number, tMs: number): { pts: number; inc: number } | null {
  const e = replay.econ.get(clientId);
  if (!e || e.t.length === 0) return null;
  const idx = upperBound(e.t, tMs);
  const i = Math.max(0, Math.min(e.t.length - 1, idx - 1));
  return { pts: e.pts[i], inc: e.inc[i] };
}

export interface LivePlayerKD {
  kills: number;
  losses: number;
  killPts: number;
  lossPts: number;
  spawned: number;
}

export interface LiveKDSummary {
  alphaKillPts: number;
  bravoKillPts: number;
  alphaKills: number;
  bravoKills: number;
  byPlayer: Map<number, LivePlayerKD>;
}

/** 计算截至 tMs 的双方实时点数战损比（K/D 占比），用于衡量各阶段优势 */
export function computeLiveKD(replay: ParsedReplay, tMs: number): LiveKDSummary {
  const byPlayer = new Map<number, LivePlayerKD>();
  for (const p of replay.players.values()) {
    byPlayer.set(p.id, { kills: 0, losses: 0, killPts: 0, lossPts: 0, spawned: 0 });
  }
  for (const u of replay.units) {
    if (u.spawnMs <= tMs) {
      const row = byPlayer.get(u.clientId);
      if (row) row.spawned++;
    }
  }
  let alphaKillPts = 0;
  let bravoKillPts = 0;
  let alphaKills = 0;
  let bravoKills = 0;
  for (const k of replay.kills) {
    if (k.t > tMs) break;
    if (k.killerTeam === 0 && k.victimTeam === 1) {
      alphaKillPts += k.victimCost;
      alphaKills++;
    } else if (k.killerTeam === 1 && k.victimTeam === 0) {
      bravoKillPts += k.victimCost;
      bravoKills++;
    }
    const kp = byPlayer.get(k.killerClientId);
    if (kp && k.killerTeam !== k.victimTeam) {
      kp.kills++;
      kp.killPts += k.victimCost;
    }
    const vp = byPlayer.get(k.victimClientId);
    if (vp) {
      vp.losses++;
      vp.lossPts += k.victimCost;
    }
  }
  return { alphaKillPts, bravoKillPts, alphaKills, bravoKills, byPlayer };
}

// ---------- 出勤统计（按兵种与具体改装单位汇总） ----------

export interface SortieRow {
  key: string;
  unitId: number;
  mods?: Record<number, number>;
  team: 0 | 1;
  name: string;
  cat: UnitDef["cat"];
  cost: number;
  count: number;
  alive: number;
  kills: number;
  losses: number;
  killPts: number;
  lossPts: number;
  netIds: number[];
}

export interface SortieSummary {
  byCat: Record<UnitDef["cat"], { alpha: number; bravo: number }>;
  totalAlpha: number;
  totalBravo: number;
  rows: SortieRow[];
}

export function computeSorties(
  replay: ParsedReplay,
  scopeMs: number,
  liveTMs: number,
  opts: { cat?: "all" | UnitDef["cat"]; playerId?: number | null; team?: "all" | 0 | 1 } = {},
): SortieSummary {
  const byCat = {} as Record<UnitDef["cat"], { alpha: number; bravo: number }>;
  for (const c of CAT_ORDER) byCat[c] = { alpha: 0, bravo: 0 };
  let totalAlpha = 0;
  let totalBravo = 0;

  // 预汇总每个单位实例在 scopeMs 内的击杀数与击杀点数
  const kCountByNet = new Map<number, number>();
  const kPtsByNet = new Map<number, number>();
  const deadByNet = new Set<number>();
  for (const k of replay.kills) {
    if (k.t > scopeMs) break;
    deadByNet.add(k.victimNetId);
    if (k.killerNetId > 0 && k.killerTeam !== k.victimTeam) {
      kCountByNet.set(k.killerNetId, (kCountByNet.get(k.killerNetId) ?? 0) + 1);
      kPtsByNet.set(k.killerNetId, (kPtsByNet.get(k.killerNetId) ?? 0) + k.victimCost);
    }
  }

  const map = new Map<string, SortieRow>();
  for (const tr of replay.units) {
    if (tr.spawnMs > scopeMs) continue;
    if (opts.playerId !== null && opts.playerId !== undefined && tr.clientId !== opts.playerId) continue;
    if (opts.team !== undefined && opts.team !== "all" && tr.team !== opts.team) continue;
    const def = trackUnitDef(tr);
    if (!def) continue;
    if (tr.team === 0) {
      byCat[def.cat].alpha++;
      totalAlpha++;
    } else {
      byCat[def.cat].bravo++;
      totalBravo++;
    }
    if (opts.cat && opts.cat !== "all" && def.cat !== opts.cat) continue;
    const modsKey = tr.mods
      ? Object.entries(tr.mods)
          .sort((a, b) => Number(a[0]) - Number(b[0]))
          .map(([k, v]) => `${k}:${v}`)
          .join(",")
      : "";
    const key = `${tr.team}|${tr.unitId}|${def.name}|${modsKey}`;
    let row = map.get(key);
    if (!row) {
      row = {
        key,
        unitId: tr.unitId,
        mods: tr.mods,
        team: tr.team,
        name: def.name,
        cat: def.cat,
        cost: tr.cost || def.cost,
        count: 0,
        alive: 0,
        kills: 0,
        losses: 0,
        killPts: 0,
        lossPts: 0,
        netIds: [],
      };
      map.set(key, row);
    }
    row.count++;
    // 存活只算 t < deathMs（阵亡后直到 despawnMs 的坠机/残骸不算存活）
    if (unitPhaseAt(tr, liveTMs) === "alive") row.alive++;
    row.kills += kCountByNet.get(tr.netId) ?? 0;
    row.killPts += kPtsByNet.get(tr.netId) ?? 0;
    if (deadByNet.has(tr.netId)) {
      row.losses++;
      row.lossPts += tr.cost || def.cost;
    }
    row.netIds.push(tr.netId);
  }

  const rows = [...map.values()].sort((a, b) => b.count - a.count || b.killPts - a.killPts || b.cost - a.cost);
  return { byCat, totalAlpha, totalBravo, rows };
}

// ---------- 固定阵营视角：全队真实 3D 探测判定 ----------

export interface TeamSpottingResult {
  spottedUnits: Set<number>;
  spottedSupplies: Set<number>;
}

/** 计算 team（0=Alpha / 1=Bravo）在当前帧基于真实 3D 地形/建筑/林地/烟幕与改装观瞄发现的敌方单位与补给堆 */
export function computeTeamSpotted(
  frame: ReplayFrame,
  team: 0 | 1,
  hf: HeightField,
  scenery: Scenery,
): TeamSpottingResult {
  const spottedUnits = new Set<number>();
  const spottedSupplies = new Set<number>();

  interface Obs {
    x: number;
    y: number;
    eye: number;
    inBuilding: boolean;
    footprints?: readonly RubbleFootprint[];
    vGround: number;
    vLow: number;
    vHigh: number;
  }
  const observers: Obs[] = [];
  for (const u of frame.units) {
    if (u.phase !== "alive" || u.track.team !== team || u.inTransport) continue;
    if (!hf.inside(u.x, u.y)) continue;
    const def = trackUnitDef(u.track);
    if (!def) continue;
    const vg = def.vision[0] || 0;
    const vl = def.vision[1] || 0;
    const vh = def.vision[2] || 0;
    if (vg <= 0 && vl <= 0 && vh <= 0) continue;
    let eye = def.type === "Helicopter" ? 40 : Math.max(1.8, def.h || 2);
    let footprints: readonly RubbleFootprint[] | undefined;
    const alt = Math.max(0, u.elev - hf.ground(u.x, u.y));
    if (def.type === "Plane" || def.type === "Helicopter") {
      eye = Math.max(eye, alt);
    } else if (u.inBuilding) {
      const b = scenery.garrisonAt(u.x, u.y);
      if (b) {
        eye = b.canEnterNow ? b.eye : Math.max(eye, 1.6);
        footprints = b.footprints;
      } else {
        eye = Math.max(eye, alt);
      }
    }
    observers.push({ x: u.x, y: u.y, eye, inBuilding: u.inBuilding, footprints, vGround: vg, vLow: vl, vHigh: vh });
  }
  if (observers.length === 0) return { spottedUnits, spottedSupplies };

  for (const e of frame.units) {
    if (e.phase !== "alive" || e.track.team === team || e.inTransport) continue;
    if (!hf.inside(e.x, e.y)) continue;
    const def = trackUnitDef(e.track);
    const isPlane = def?.type === "Plane";
    const isHeli = def?.type === "Helicopter";
    const isAir = isPlane || isHeli;
    const alt = Math.max(0, e.elev - hf.ground(e.x, e.y));
    let eyeE = isHeli ? Math.max(35, alt) : isPlane ? Math.max(60, alt) : Math.max(1.8, def?.h ?? 2);
    let eFootprints: readonly RubbleFootprint[] | undefined;
    if (!isAir && e.inBuilding) {
      const b = scenery.garrisonAt(e.x, e.y);
      if (b) {
        eyeE = b.canEnterNow ? b.eye : Math.max(eyeE, 1.6);
        eFootprints = b.footprints;
      }
    }
    const baseStealth = def?.stealth ?? 1;
    const cover = isAir ? 1 : e.inBuilding ? 2 : hf.cover(e.x, e.y) === FOREST ? 2 : 1;
    const reveal = e.firing ? 1.5 : 1;
    const mult = Math.max(1 / 1.5, (baseStealth * cover) / reveal);

    for (const f of observers) {
      const optics = isPlane ? (alt > 65 ? f.vHigh || f.vLow : f.vLow || f.vHigh) : isHeli ? f.vLow || f.vGround : f.vGround;
      if (optics <= 0) continue;
      const dist = Math.hypot(e.x - f.x, e.y - f.y);
      const maxR = Math.max(MIN_DETECT_DIST, optics / mult);
      if (dist > maxR) continue;
      const los = hf.lineOfSight([f.x, f.y], [e.x, e.y], f.eye, eyeE, {
        clearA: f.inBuilding ? 30 : 8,
        clearB: e.inBuilding ? 30 : 8,
        ignoreA: f.footprints,
        ignoreB: eFootprints,
        ignoreForest: isAir,
      });
      if (los.physicalVisible && (dist <= MIN_DETECT_DIST || (los.smokeMeters < 0.5 && los.requiredOptics * mult <= optics))) {
        spottedUnits.add(e.track.netId);
        break;
      }
    }
  }

  for (const sp of frame.supplies) {
    const s = sp.supply;
    if (s.team === team) continue;
    if (!hf.inside(s.x, s.y)) continue;
    for (const f of observers) {
      if (f.vGround <= 0) continue;
      const dist = Math.hypot(s.x - f.x, s.y - f.y);
      if (dist > Math.max(MIN_DETECT_DIST, f.vGround)) continue;
      const los = hf.lineOfSight([f.x, f.y], [s.x, s.y], f.eye, 1.8, {
        clearA: f.inBuilding ? 30 : 8,
        clearB: 8,
        ignoreA: f.footprints,
      });
      if (los.physicalVisible && (dist <= MIN_DETECT_DIST || (los.smokeMeters < 0.5 && los.requiredOptics <= f.vGround))) {
        spottedSupplies.add(s.netId);
        break;
      }
    }
  }

  return { spottedUnits, spottedSupplies };
}
