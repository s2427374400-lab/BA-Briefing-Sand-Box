<a name="readme-top"></a>

<div align="center">
  <a href="https://basandbox.exusiaiwei.top/">
    <img src="docs/images/cover.jpg" width="100%" alt="断箭沙盘 · Broken Arrow Sandbox" />
  </a>

  <p><strong>浏览器里的《断箭》战术沙盘：开局前和队友摆兵推演，打完拖入回放同步复盘。</strong></p>

  <p>
    <strong><a href="https://basandbox.exusiaiwei.top/">打开沙盘 ↗</a></strong> ·
    <a href="https://www.bilibili.com/video/BV1gDmRzCEFf/">B 站演示</a> ·
    <a href="docs/guide.md">玩家手册</a> ·
    <a href="docs/development.md">开发指南</a> ·
    <a href="README.en.md" lang="en">English</a>
  </p>

  <p>
    <a href="public/maps/index.json"><img src="https://img.shields.io/badge/Maps-26-F5C273?style=flat&labelColor=102B30" alt="Maps: 26" /></a>
    <a href="public/units.json"><img src="https://img.shields.io/badge/Game%20Data-1.5.0.1-E5B567?style=flat&labelColor=102B30" alt="Game Data: 1.5.0.1" /></a>
    <a href="public/units.json"><img src="https://img.shields.io/badge/Units-392-2A5860?style=flat&labelColor=102B30" alt="Units: 392" /></a>
  </p>
</div>

## 🧩 关于本仓库（BA-Briefing 融合版）

本仓库基于 [exusiaiwei/ba-sandbox](https://github.com/exusiaiwei/ba-sandbox)（MIT/项目原样署名见 [CREDITS.md](CREDITS.md)）融合了 BA-Briefing 的回放 / 兵牌与标注能力，并继续开发：

- **回放增强**：单位时间轴与状态（血量/压制/部件）、兵牌（兵种图标 + 状态/部件/弹药读数）、雷达图标与「雷达开启」状态、阵亡处理（空中/步兵即离场、地面残骸保留 30 秒）、弹药计数（按改装与挂架烘焙 `max`，导弹弹药池按 `AmmoLeft` 递减，补给回升自动插点）、弹道与战损时间轴。
- **射程圈**：带雷达的防空导弹按雷达倍率放大低空 / 高空射程（近程 SHORAD ×1.25/×1，远程 LongRange ×2/×3，能力取自游戏库 `AbilitiesJson`），圈标签第二行标注「低空 / 高空」；雷达关闭自动恢复原值。其余武器照旧绘制。
- **讲解式配色**：颜色条目可新建 / 重命名 / 改色，**每人本机一份**（`localStorage["ba-sandbox:palette"]`）；讲解师上任时把本人配色上传同步服务、任期内实时同步，其他成员只读加载讲师的配色，讲师卸任 / 断线即清空并自动恢复各自本机配色。工具栏固定 5 个颜色按钮，滚轮轮换显示。
- **回放配色**：我方 / 敌方槽位 0–4 + 残骸 / 烟幕颜色（`ba-sandbox:replayPalette`）；标注本身直接保存 RGB（`#rrggbb`），不依赖配色 id。
- **打包**：`node scripts/package-win.mjs` 生成单文件 `断箭沙盘.exe`（Node 24 SEA，内嵌静态站点 `static.bin` + 房间同步服务，双击即用）；仓库 Release 附件里以 ASCII 名 `ba-sandbox.exe` 提供（GitHub 附件名不支持中文）。

### 下载（Windows）

从 [Releases](https://github.com/s2427374400-lab/BA-Briefing-Sand-Box/releases) 下载 `ba-sandbox.exe`（即 `断箭沙盘.exe`，约 217 MB）双击运行：自动启动本地服务（http://127.0.0.1:4173/）并用默认浏览器打开；数据（房间文档 / 共享回放）放在 exe 同目录的 `data\`。重新打包需要 Node 24 与 `esbuild`、`postject`（见 `scripts/package-win.mjs` 顶部注释）。

### 校验（SSH 分离签名）

Release 附件里的 `ba-sandbox.exe.sig` 是对 `ba-sandbox.exe` 的 SSH 分离签名（Ed25519 公钥 `s2427374400@gmail.com`，指纹 `SHA256:eAoPkNVq+SPuE/b5ReXlkFRkF0owSur9JNy3XrYC754`），`allowed_signers` 为对应公钥，`SHA256SUMS.txt` 为文件摘要（重命名不影响签名，签的是文件内容）：

```powershell
ssh-keygen -Y verify -f allowed_signers -I s2427374400@gmail.com -n file -s ba-sandbox.exe.sig < ba-sandbox.exe
# Good "file" signature for s2427374400@gmail.com with ED25519 key ...
```

## ✨ 核心功能

### 2D / 3D 地形、单位库与真实视野

收录 24 张对战地图（含官方占领区与部署区）及 2 张战役地图，支持 2D 俯视、3D 日间实景、战术底图与深色模式。按 <kbd>U</kbd> 从 1.5.0.1 全专精单位库放置单位并切换武器改装，可叠加射程圈与考虑地形、林地和建筑遮挡的真实视野（步兵驻楼按楼高观察），并支持烟幕、补给及拆楼/复原。

![波罗的斯克半岛 3D 实景：选中 M2A2 Bradley 后显示射程圈、林线与建筑遮挡下的真实视野以及右侧单位详情卡](docs/images/terrain-viewshed.jpg)

### 测距通视、飞行时间与机动规划

按 <kbd>L</kbd> 拉线测量距离与直线通视，选定发射单位和弹种后可估算火炮、迫击炮、火箭炮、弹道导弹及空射巡航弹的单发飞行时间。按 <kbd>N</kbd> 基于游戏导航图规划行军路线，可在同一组途经点上直接对比「移动」与「快速移动」的路线差异、公路/越野/穿林占比及预计到达时间。

![波罗的斯克半岛 2D 机动规划：左侧面板对比移动与快速移动用时，地图上标出沿路网规划的行军路线及分段里程](docs/images/route-planning.jpg)

### 多人协作房间与同步回放

支持公开大厅与仅凭链接进入的私密房间，实时同步战术标绘、九宫格坐标报点（如 `H5-6`，指向地图按 <kbd>Y</kbd> 全房高亮）、镜头召集/跟随以及房间聊天。拖入 `.replay.zip` 即可回放对局（单人模式本地解析，房间内自动共享），开启「讲解式」由讲解师统一控制进度与镜头，听众可随时自由观察再一键跟回，配合双色战损/占点时间轴与自定义阵营配色复盘。

![黑海岸 3D 联机回放：房间同步讲解式下叠加坐标报点高亮、战术标绘与底部战损占点时间轴](docs/images/replay-briefing.jpg)

## 🚀 快速开始

### 在线使用

直接访问 [basandbox.exusiaiwei.top](https://basandbox.exusiaiwei.top/)。单人标绘按地图保存在本机浏览器（IndexedDB），支持 `.json` 导出与合并导入；游戏回放默认位于 `%USERPROFILE%\AppData\LocalLow\SteelBalalaikaStudio\BrokenArrow\Downloads\Replays`，整包拖进页面即可解析。

### 本地运行

需要 Node.js 22.18+ 或 24。仓库已内置打包好的地图、导航图和单位库，无需本机安装游戏：

```bash
git clone https://github.com/s2427374400-lab/BA-Briefing-Sand-Box.git
cd BA-Briefing-Sand-Box
npm ci
npm run dev
```

打开 `http://localhost:5180/` 即可使用全部单人功能。如需多人房间与共享回放，另开终端从仓库根目录启动同步服务（Vite 会自动将 `/ws/` 转发到 `1234` 端口）：

```bash
npm ci --prefix server
npm start --prefix server
```

执行 `npm test` 运行测试套件，`npm run build` 构建纯静态站点到 `dist/`。

## 📚 文档与资源

| 主题 | 入口 |
| --- | --- |
| 使用与操作 | [玩家手册](docs/guide.md) · [快捷键](docs/guide.md#keys) · [飞行时间](docs/guide.md#flight) · [机动规划练习](docs/guide.md#routes) |
| 协作与复盘 | [房间与报点](docs/guide.md#rooms) · [讲解式](docs/guide.md#lecture) · [回放与配色](docs/guide.md#replays) · [B 站演示视频](https://www.bilibili.com/video/BV1gDmRzCEFf/) |
| 开发与数据 | [开发指南](docs/development.md) · [导航与计时原理](docs/development.md#routing) · [地图与单位数据](docs/development.md#data) · [源码索引](docs/development.md#source) |
| 署名与反馈 | [素材署名](CREDITS.md) · [提交问题](https://github.com/s2427374400-lab/BA-Briefing-Sand-Box/issues) |

<p align="center">
  <a href="#readme-top">回到顶部 ↑</a> ·
  <a href="https://basandbox.exusiaiwei.top/">打开沙盘 ↗</a>
</p>
