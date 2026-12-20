# 断箭沙盘 · 开发指南

[回到首页](../README.md) · [玩家手册](guide.md) · [导航与计时](#routing) · [更新数据](#data) · [源码索引](#source)

## 在本机运行

使用 Node.js 22.18+ 或 24。仓库已有打包后的地图、导航图和单位库。使用这些数据启动沙盘，无需安装游戏或提取资源。

```bash
git clone https://github.com/exusiaiwei/ba-sandbox.git
cd ba-sandbox
npm ci
npm run dev
```

打开 [localhost:5180](http://localhost:5180/)。单人标绘、视野、机动规划和本机回放都可以直接使用。要建房，再从项目根目录打开一个终端。

```bash
npm ci --prefix server
npm start --prefix server
```

Vite 将 `/ws/` 下的 HTTP 和 WebSocket 请求转发给本机 1234 端口。用两个浏览器窗口打开同一房间链接，可以检查报点、标绘同步和讲解师的镜头跟随。

### 测试与构建

```bash
npm ci --prefix server
npm test
npm run build
```

测试涵盖寻路、飞行时间、缓存与回放重试、讲解式权限、聊天重连、阵营配色和标牌透明度。浏览器调试时，开发版提供 `window.sb`，可检查 `view`、`store`、`tools` 和 `replay`。无 GPU 的机器可以用无头 Chromium 和 SwiftShader 检查渲染。

### 静态托管与容器构建

- **单人版**　执行 `npm run build` 后将 `dist/` 放到任意静态服务器或 GitHub Pages。前端默认使用相对资源路径。
- **带房间的自建版本**　需同时提供静态前端与房间同步服务 [server.mjs](../server/server.mjs)，并由反向代理将 `/ws/` 的 HTTP 与 WebSocket 流量转发至同步服务。仓库内提供 [Dockerfile.web](../Dockerfile.web)、[server/Dockerfile](../server/Dockerfile) 与 [deploy/nginx.conf](../deploy/nginx.conf) 作为参考配置。
- **单位标牌**　公开仓库默认使用北约军标，`public/game/` 游戏标牌不随仓库分发。

<a name="routing"></a>

## 导航与计时

[半岛示例](../README.md)里，M2A2 的公路和越野速度分别为 60、45 km/h。[速度换算](../src/route.ts)把它们转为 16.7、12.5 m/s。两种命令共用这组速度，路线却可能不同。

**选路。** 长程快速移动在[主导航图](../src/game-navigation.ts)上以公路代价为 1，越野代价为 `max(1, 公路速度 / 越野速度 × 1.2)`，林地代价为 `max(1, 公路速度 / 越野速度 × 1.2 × 2)`。这辆车的越野代价约为 1.60。局部快速寻路不使用长程的 1.2 倍偏好。

**计时。** 选好路线后，沿线分成公路、普通越野和林地三类。每一类的内部长度除以对应速度，再相加。林地速度按越野速度的一半计。公路偏好系数 1.2 只参与选路，计时用车辆本身的速度。因此，绕上公路也可能晚到。每段的公路比例和累计用时显示在机动规划面板中。

### 从起点到路网

- 实验版参考客户端 1.5.0.1 的普通陆地车辆逻辑。普通移动可直行时直接连线，受阻且不足 1,600 界面米时走局部寻路。快速移动不足 150 界面米且可直行时直接连线，其他不足 300 界面米的行程走局部寻路。距离分支考虑起终点高度差，里程仍按平面计算。局部以 3 米地表格代替 Unity 导航面。
- 长程用游戏主图搜索有向边，过滤普通陆地车辆不可通行的边。普通移动按距离搜索，快速移动按地表成本选路，额外乘 1.2 的公路偏好只影响选路。快速移动每次只把第一段至少两条连续纯公路边交给公路图，保留主图出口，再按三维距离修剪出口绕行。接路失败时保留主图。
- 长程快速移动按车速和沿线地表推算每 10 秒的位置，从那里向原目标重新寻路。碰到重复位置、重算失败或达到网页计算上限（60 次）时沿上一次的剩余路线收尾。局部接入、宽路靠右和中途高度仍有近似，未模拟转弯减速、动态避让和两栖通行。快速移动可能比普通移动耗时更长。
- 关闭实验选项时，使用 3 米地表格和游戏 `*_roads.ng` 道路连线补充的桥面、路口做八方向加权 A* 搜索。拉直路径时逐格复核。车宽、坡度、加减速、动态障碍、拥堵和两栖能力都会带来误差。

### 复现半岛示例

在[练习方案](examples/peninsula-start.json)里，起点、途经点和终点的内部坐标依次为 `[3400, 4500]`、`[5050, 4500]`、`[5700, 4090]`。使用默认改装的 M2A2，开启「游戏导航图 · 实验」，保留各段自动路况。保存的[快速移动结果](examples/peninsula-fast.json)包含路径折点和各段地表比例，可以直接检查。

### 本地实战轨迹复测

在沙盘目录运行 `node scripts/benchmark_routes.mjs` 测原地表算法，运行 `node scripts/benchmark_routes.mjs --graphs` 测游戏导航图。加 `--output 文件名.json` 可保存逐段路线和偏离、用时、地表比例、算法分支。默认读取本机的 `../notes/route-validation/trips.json.gz`，也可传入其他样本文件路径。文件是 gzip 压缩的 JSON 数组，每段含地图 `map`、车速 `speed`（公路、越野 km/h）、实录秒数 `time`、内部米坐标序列 `path` 和分组 `group`。样本不随站点发布。

固定样本取自六场 1.3.0.1 回放。长途组（long）每车取持续至少 30 秒、净位移至少 1 km 的最长行程。另取停车后再出发的行程，按实录公路占比不超过 20%（off）和其余（other）分组。仅保留旧版可寻路的 2,563 段。此脚本只用实录起终点分别按两种移动重新寻路，逐段核对起终点与地表通行。原算法额外检查快速移动估时不超过普通移动。

在维护者的本地工作区，`../notes/route-validation/road-handoff.md` 另按首条命令目标重算，将中途改令的行程分开，分别核对游戏同步路径、实际轨迹和耗时。回放样本和这份对照笔记均在仓库外。

<a name="data"></a>

## 地图和单位数据

塔林要塞和核动力列宁号均包含联机占领区和部署区。战役地图维堡、喀琅施塔得可用于勘察和标绘，没有联机点位。维堡的战术底图由 3 米地物分类数据生成。

[地图清单](../public/maps/index.json)记录范围和占领区数量。[单位库](../public/units.json)包含客户端版本、专精、单位和武器配置。单位库面板只列出可选条目，隐藏的改装子型号供配置切换和回放识别使用。

<details>
<summary>维护者工作区的提取和打包流程</summary>

以下命令从沙盘项目根目录运行。需要本机游戏文件，另有上级工作区的 `../tools/`、`../data/game/` 和 `../.venv/`。这些路径在独立克隆中不存在。将游戏所在分区以只读方式挂载，并将 `GAME` 指向游戏安装目录。

```bash
../.venv/bin/python ../tools/export_map.py all        # 高程、地物分类、小地图
../.venv/bin/python ../tools/export_instances.py all  # 建筑和树木的摆放位置、外形包围盒
../.venv/bin/python ../tools/export_objectives.py     # 官方占领区和部署区
# 更新单位库时单独运行以下两步。第一步需要上级项目中的本机导出工具。
../.venv/bin/python ../tools/extract_game_data.py     # 读取游戏当前数据库、版本号和本地化
../.venv/bin/python scripts/build_units.py            # 从 ../data/game 生成 public/units.json
npm run maps   # 打包成网页格式，格式见 scripts/build_maps.py
# 更新地图后生成 roads.bin。需 protoc、Python protobuf、numpy、Pillow。
NAV="$GAME/BrokenArrow_Data/StreamingAssets/Navigation"
../.venv/bin/python scripts/build_navigation.py "$NAV"
# 同一版本的主图与公路图生成 navigation.bin。两条命令都支持 --map black-coast
../.venv/bin/python scripts/build_navigation.py "$NAV" --graphs
```

网页数据只包含处理后的高程、地物分类、导航数据、摆放坐标和包围盒，不包含游戏的模型和贴图。

</details>

## 距离单位

数据里的射程和地图坐标是引擎单位，游戏界面显示的距离约为它的 2 倍。沙盘内部全用引擎单位，
只在显示距离时乘 `UI_SCALE`（`src/overlay.ts`），所以测距、射程圈标注、单位卡片里的数字和游戏界面一致。射程圈预设也是界面距离。

<a name="source"></a>

## 源码索引

- [src/view.ts](../src/view.ts)　渲染。一个场景两台相机（2D 正交俯视 / 3D 透视），地形是 MeshStandardMaterial 注入着色。
- [src/scenery.ts](../src/scenery.ts)　建筑体块和低多边形树（InstancedMesh，树按 1.5 km 区块按距离剔除）。
- [src/heightfield.ts](../src/heightfield.ts)　高度采样、射线拾取、通视。
- [src/overlay.ts](../src/overlay.ts)　标注、占领点、测距线的贴地绘制和文字标签。
- [src/store.ts](../src/store.ts)　标注存储（Yjs 文档 + IndexedDB + y-websocket 房间同步）。
- [src/tools.ts](../src/tools.ts)　绘图工具和指针交互。
- [src/backdrop.ts](../src/backdrop.ts)　地图外的作战室场景（沙盘土层剖面、刻坐标的木框、作战桌和文件），贴图全由 canvas 生成。
- [src/units.ts](../src/units.ts)、[src/unitui.ts](../src/unitui.ts)　单位库、射程圈、单位卡片、图标拖动。视野范围计算在 `heightfield.ts` 的 `viewshed`。
- [src/route-ui.ts](../src/route-ui.ts) 和 [src/game-navigation.ts](../src/game-navigation.ts)　机动规划、导航图求解和公路衔接。
- [src/flight.ts](../src/flight.ts)　测距尺的不同弹种飞行时间计算。
- [src/replay-sync.ts](../src/replay-sync.ts) 和 [src/room.ts](../src/room.ts)　同步回放、房间与讲解式。

[回到首页](../README.md) · [素材署名](../CREDITS.md)
