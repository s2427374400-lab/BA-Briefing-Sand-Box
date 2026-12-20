<a name="readme-top"></a>

<div align="center">
  <a href="https://basandbox.exusiaiwei.top/">
    <img src="docs/images/cover.jpg" width="100%" alt="Broken Arrow Sandbox" />
  </a>

  <p><strong>Browser tactical sandbox and synchronized replay viewer for <em>Broken Arrow</em>.</strong></p>

  <p>
    <strong><a href="https://basandbox.exusiaiwei.top/">Open Sandbox ↗</a></strong> ·
    <a href="https://www.bilibili.com/video/BV1gDmRzCEFf/">Demo Video</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="docs/guide.md">Guide (zh)</a> ·
    <a href="README.md" lang="zh-CN">简体中文</a>
  </p>

  <p>
    <a href="public/maps/index.json"><img src="https://img.shields.io/badge/Maps-26-F5C273?style=flat&labelColor=102B30" alt="Maps: 26" /></a>
    <a href="public/units.json"><img src="https://img.shields.io/badge/Game%20Data-1.5.0.1-E5B567?style=flat&labelColor=102B30" alt="Game Data: 1.5.0.1" /></a>
    <a href="public/units.json"><img src="https://img.shields.io/badge/Units-392-2A5860?style=flat&labelColor=102B30" alt="Units: 392" /></a>
  </p>
</div>

> **Fusion edition**: this repository is based on [exusiaiwei/ba-sandbox](https://github.com/exusiaiwei/ba-sandbox), with BA-Briefing replay/unit-label/annotation features merged in and a Windows single-file executable (`ba-sandbox.exe`, Node SEA, built by `scripts/package-win.mjs`) provided on the [Releases](https://github.com/s2427374400-lab/BA-Briefing-Sand-Box/releases) page. Signed with an SSH detached signature (`ba-sandbox.exe.sig` + `allowed_signers`).

## ✨ Features

### 2D / 3D Terrain, Units & Viewshed

Covers 24 multiplayer maps (with official capture and deployment zones) plus 2 campaign maps, switchable between 2D overhead, 3D daylight terrain, tactical basemap, and dark mode. Press <kbd>U</kbd> to place units from the 1.5.0.1 database with weapon/armor modifications, inspect weapon range rings and line-of-sight viewsheds occluded by elevation, forests, and buildings (including elevated garrison vision), and toggle smoke, supplies, or building rubble.

![3D view of Baltiisk Peninsula showing an M2A2 Bradley unit card, weapon range rings, and terrain/building-occluded viewshed](docs/images/terrain-viewshed.jpg)

### Line-of-Sight Ruler, Time of Flight & Route Planning

Press <kbd>L</kbd> to measure distance and direct line of sight, with single-shot time-of-flight estimates for artillery, mortars, MLRS, ballistic missiles, and air-launched cruise missiles. Press <kbd>N</kbd> to plan ground routes using the game navigation graphs and compare **Move** vs. **Fast Move** across the same waypoints, including road/off-road/forest splits and cumulative ETAs.

![2D route planning on Baltiisk Peninsula comparing Move and Fast Move ETAs, road split, and waypoint legs](docs/images/route-planning.jpg)

### Shared Rooms & Synchronized Replays

Collaborate in public lobby rooms or link-authenticated private rooms with live shared annotations, north-up keypad grid callouts (such as `H5-6`; press <kbd>Y</kbd> to ping everyone), camera summon/follow, and room chat. Drop a `.replay.zip` file to review matches locally in your browser or share playback across a room; Lecture mode lets one presenter drive timeline and camera while teammates freely pan away and snap back at any time, backed by a kill/capture activity timeline and per-player faction colors.

![3D replay on Black Coast in a synced room with Lecture mode, grid ping highlight, tactical annotations, and battle timeline](docs/images/replay-briefing.jpg)

<a name="quick-start"></a>

## 🚀 Quick Start

### Online

Open [basandbox.exusiaiwei.top](https://basandbox.exusiaiwei.top/). Solo annotations are stored locally per map in IndexedDB and can be exported or merged as `.json`. Replays live under `%USERPROFILE%\AppData\LocalLow\SteelBalalaikaStudio\BrokenArrow\Downloads\Replays` and can be dropped directly onto the page.

### Run Locally

Requires Node.js 22.18+ or 24. Packaged maps, navigation graphs, and unit data are included in the repository—no local game installation is required:

```bash
git clone https://github.com/s2427374400-lab/BA-Briefing-Sand-Box.git
cd BA-Briefing-Sand-Box
npm ci
npm run dev
```

Open `http://localhost:5180/` for all solo features. For multiplayer rooms and shared replays, start the sync server from the repository root in a second terminal (Vite proxies `/ws/` to port `1234`):

```bash
npm ci --prefix server
npm start --prefix server
```

Run `npm test` to execute the test suite, and `npm run build` to output the static bundle to `dist/`.

## 📚 Documentation & Resources

The web interface, demo video, and full guides are in Chinese.

| Topic | Links |
| --- | --- |
| Usage & Controls | [Player Guide](docs/guide.md) · [Shortcuts](docs/guide.md#keys) · [Time of Flight](docs/guide.md#flight) · [Route Practice](docs/guide.md#routes) |
| Rooms & Replays | [Rooms & Callouts](docs/guide.md#rooms) · [Lecture Mode](docs/guide.md#lecture) · [Replays & Colors](docs/guide.md#replays) · [Demo Video](https://www.bilibili.com/video/BV1gDmRzCEFf/) |
| Development | [Development Guide](docs/development.md) · [Routing & Timing](docs/development.md#routing) · [Map & Unit Data](docs/development.md#data) · [Source Index](docs/development.md#source) |
| Credits & Feedback | [Model Credits](CREDITS.md) · [Issues](https://github.com/s2427374400-lab/BA-Briefing-Sand-Box/issues) |

<p align="center">
  <a href="#readme-top">Back to top ↑</a> ·
  <a href="https://basandbox.exusiaiwei.top/">Open Sandbox ↗</a>
</p>
