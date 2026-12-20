// 回放战斗音效：从 BA-Briefing 的 ReplayAudio / sound-events / sound-space 简化移植。
// 开火音按 bank.json 的弹药分类表映射（同 Briefing 的 firingCue 判定），击毁音用 kills 的事件时间与位置；
// 距离衰减 + 低通 + 左右声道平移照抄 Briefing 的 distanceMix 思路，监听点取当前镜头。
import bankRaw from "./replay-soundbank/bank.json?raw";
import bankUrl from "./replay-soundbank/combat.ogg?url";
import { sampleUnitAt, trackUnitDef, type ParsedReplay, type ReplayUnitTrack } from "./replay";

export type Cue = "rifle" | "machineGun" | "autocannon" | "mainGun" | "artillery" | "mortar" | "destroy";

interface Bank {
  clips: Record<Cue, [number, number]>;
  ammo: {
    machineGun: number[];
    autocannon: number[];
    mortar: number[];
    mainGun: number[];
    artillery: number[];
  };
}

const BANK = JSON.parse(bankRaw) as Bank;

// 同组共用真实时间冷却；留出击毁声部，快进时仍能听到单个事件（照抄 Briefing 的 mix 表，只留本模块用到的声部）。
const MIX: Record<Cue, [group: string, gap: number, priority: number]> = {
  destroy: ["destroy", 0.31, 5],
  rifle: ["small", 0.18, 1],
  machineGun: ["small", 0.18, 2],
  autocannon: ["gun", 0.17, 2],
  mainGun: ["gun", 0.17, 4],
  artillery: ["gun", 0.18, 4],
  mortar: ["gun", 0.17, 3],
};

// 声部传播距离（地图单位 = 引擎米）。照抄 Briefing 的 reach 表。
const REACH: Record<Cue, number> = {
  rifle: 770,
  machineGun: 870,
  autocannon: 1150,
  mortar: 1300,
  mainGun: 1500,
  artillery: 1850,
  destroy: 1800,
};

export interface AudioListener {
  x: number;
  y: number;
  z: number;
  /** 镜头右向量在水平面的分量，用于左右声道平移（俯视 2D 也成立） */
  rightX: number;
  rightZ: number;
}

export interface SoundEvent {
  /** 毫秒，已对齐开战基准 */
  at: number;
  cue: Cue;
  /** 地图坐标（沙盘 x / y）；世界高度由调用方的 groundY 补 */
  x: number;
  y: number;
  unit: number;
  gain: number;
}

interface SpatialMix {
  gain: number;
  cutoff: number;
  pan: number;
}

interface Voice {
  cue: Cue;
  source: AudioBufferSourceNode;
  gain: GainNode;
  filter: BiquadFilterNode;
  stereo: StereoPannerNode;
  level: number;
  x: number;
  y: number;
  z: number;
}

const AMMO_CUES: [Cue, Set<number>][] = [
  ["machineGun", new Set(BANK.ammo.machineGun)],
  ["mortar", new Set(BANK.ammo.mortar)],
  ["mainGun", new Set(BANK.ammo.mainGun)],
  ["artillery", new Set(BANK.ammo.artillery)],
  ["autocannon", new Set(BANK.ammo.autocannon)],
];

/** 弹药 id → 开火音轨。对应 Briefing sound-events.ts 的 firingCue，但沙盒没有 ammo.kind，直接按 bank.json 的分类表判定；未知 id 按步枪处理。 */
export function firingCue(ammoId: number): Cue {
  for (const [cue, ids] of AMMO_CUES) if (ids.has(ammoId)) return cue;
  return "rifle";
}

/** 单位在事件时刻的位置；事件落在轨迹端点之外时退回到最近的关键帧。 */
function unitPosition(track: ReplayUnitTrack, tMs: number): { x: number; y: number } | null {
  if (track.t.length === 0) return null;
  const s = sampleUnitAt(track, tMs);
  if (s) return s;
  if (tMs < track.spawnMs) return { x: track.x[0], y: track.y[0] };
  const last = track.t.length - 1;
  return { x: track.x[last], y: track.y[last] };
}

/** 一场回放生成一次事件表，按时间升序，跳播/倍速时二分定位当前窗口。 */
export function buildSoundEvents(replay: ParsedReplay): SoundEvent[] {
  const events: SoundEvent[] = [];
  for (const shot of replay.shots) {
    const shooter = replay.unitByNetId.get(shot.shooterNetId);
    if (!shooter) continue;
    const pos = unitPosition(shooter, shot.t);
    if (!pos) continue;
    events.push({ at: shot.t, cue: firingCue(shot.weaponSlot), x: pos.x, y: pos.y, unit: shot.shooterNetId, gain: 1 });
  }
  for (const kill of replay.kills) {
    const victim = replay.unitByNetId.get(kill.victimNetId);
    const def = victim ? trackUnitDef(victim) : undefined;
    events.push({
      at: kill.t,
      cue: "destroy",
      x: kill.x,
      y: kill.y,
      unit: kill.victimNetId,
      gain: def?.type === "Infantry" ? 0.52 : 1,
    });
  }
  events.sort((a, b) => a.at - b.at);
  return events;
}

/** Artistic mix in replay map units：近处保留瞬态，远处同时压低音量与高频。 */
function distanceMix(cue: Cue, distance: number, pan: number): SpatialMix {
  const travel = Math.max(0, distance - 180);
  const gain = 1 / (1 + (travel / REACH[cue]) ** 1.45);
  const air = 1 / (1 + (travel / 800) ** 2);
  return { gain, cutoff: 360 + 15000 * Math.min(air, gain ** 1.4), pan };
}

function firstAfter(events: readonly SoundEvent[], t: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid].at <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class ReplayAudio {
  private ctx: AudioContext | null = null;
  private output: DynamicsCompressorNode | null = null;
  private master: GainNode | null = null;
  private volume = 0.8;
  private buffer: AudioBuffer | null = null;
  private loading: Promise<void> | null = null;
  private voices = new Set<Voice>();
  private events: SoundEvent[] = [];
  private last = new Map<string, number>();
  private nextSpatial = 0;

  /** 绑定或清空当前回放的事件表；换文件时调用。传 null 表示退出回放。 */
  setReplay(replay: ParsedReplay | null) {
    this.stop();
    this.events = replay ? buildSoundEvents(replay) : [];
  }

  setVolume(value: number) {
    const v = Math.max(0, Math.min(1, value));
    this.volume = v;
    if (!v) this.stop();
    if (!this.master) return;
    const { gain, context } = this.master;
    const now = context.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(v, now + 0.015);
  }

  /** 创建 AudioContext 并解码音效包。必须在用户手势（播放 / 调音量）里调用，浏览器才允许出声。 */
  async unlock() {
    if (!this.volume) return;
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.output = this.ctx.createDynamicsCompressor();
      this.output.threshold.value = -10;
      this.output.knee.value = 8;
      this.output.ratio.value = 4;
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.output.connect(this.master).connect(this.ctx.destination);
    }
    const ctx = this.ctx;
    const running = ctx.state === "running" ? Promise.resolve() : ctx.resume();
    const load = async (): Promise<void> => {
      const response = await fetch(bankUrl);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await ctx.decodeAudioData(await response.arrayBuffer());
      if (ctx === this.ctx) this.buffer = data;
    };
    this.loading ??= load().catch((error) => {
      this.loading = null;
      throw error;
    });
    const loading = this.loading;
    await Promise.all([loading, running]);
  }

  private fade(voice: Voice, seconds = 0.015) {
    const { source, gain } = voice;
    const now = gain.context.currentTime;
    const current = gain.gain.value;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(current, now);
    gain.gain.linearRampToValueAtTime(0, now + seconds);
    try {
      source.stop(now + seconds);
    } catch {
      /* 已经结束的源节点忽略 */
    }
    this.voices.delete(voice);
  }

  /** 暂停 / 跳转 / 退出时立即淡出所有尚未结束的声部并清空冷却表。 */
  stop() {
    for (const voice of this.voices) this.fade(voice);
    this.nextSpatial = 0;
    this.last.clear();
  }

  private at(cue: Cue, x: number, y: number, z: number, listener: AudioListener): SpatialMix {
    const dx = x - listener.x;
    const dy = y - listener.y;
    const dz = z - listener.z;
    const distance = Math.hypot(dx, dy, dz);
    const pan = ((dx * listener.rightX + dz * listener.rightZ) / Math.max(1, distance)) * 0.86;
    return distanceMix(cue, distance, Math.max(-1, Math.min(1, pan)));
  }

  private play(cue: Cue, level: number, spatial: SpatialMix, rate: number, x: number, y: number, z: number): boolean {
    const ctx = this.ctx;
    const buffer = this.buffer;
    if (!ctx || !buffer || !this.output || !this.volume || ctx.state !== "running") return false;
    const priority = MIX[cue][2];
    if (this.voices.size >= 6) {
      let lowest: Voice | null = null;
      let value = priority;
      for (const voice of this.voices) {
        const other = MIX[voice.cue][2];
        if (other < value) {
          lowest = voice;
          value = other;
        }
      }
      if (!lowest) return false;
      this.fade(lowest);
    }
    const source = ctx.createBufferSource();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    const stereo = ctx.createStereoPanner();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    filter.type = "lowpass";
    filter.Q.value = 0.707;
    filter.frequency.value = spatial.cutoff;
    gain.gain.value = level * spatial.gain;
    stereo.pan.value = spatial.pan;
    source.connect(filter).connect(gain).connect(stereo).connect(this.output);
    const voice: Voice = { cue, source, filter, gain, stereo, level, x, y, z };
    this.voices.add(voice);
    source.onended = () => {
      this.voices.delete(voice);
      source.disconnect();
      filter.disconnect();
      gain.disconnect();
      stereo.disconnect();
    };
    const [offset, duration] = BANK.clips[cue];
    source.start(0, offset, duration);
    return true;
  }

  private updateVoice(voice: Voice, spatial: SpatialMix, level: number) {
    const now = voice.gain.context.currentTime;
    voice.gain.gain.setTargetAtTime(level * spatial.gain, now, 0.055);
    voice.filter.frequency.setTargetAtTime(spatial.cutoff, now, 0.055);
    voice.stereo.pan.setTargetAtTime(spatial.pan, now, 0.055);
  }

  /**
   * 播放 (from, to] 毫秒窗口内的音效事件。
   * 监听点为当前镜头；groundY 把地图坐标补成场景世界高度（含地形高差夸张）。
   */
  tick(from: number, to: number, listener: AudioListener, groundY: (x: number, y: number) => number) {
    const ctx = this.ctx;
    const buffer = this.buffer;
    if (!ctx || !buffer || !this.output || !this.volume || ctx.state !== "running" || document.hidden) return;
    if (to <= from) return;
    // 卡顿 / 后台标签恢复造成的超大时间窗整段丢弃，避免一次性爆音。
    if (to - from > 1500) {
      this.last.clear();
      return;
    }
    const now = ctx.currentTime;
    if (now >= this.nextSpatial) {
      this.nextSpatial = now + 0.09;
      for (const voice of this.voices) {
        this.updateVoice(voice, this.at(voice.cue, voice.x, voice.y, voice.z, listener), voice.level);
      }
    }
    const picks = new Map<string, { event: SoundEvent; spatial: SpatialMix; level: number; rank: number; wy: number }>();
    for (let i = firstAfter(this.events, from); i < this.events.length && this.events[i].at <= to; i++) {
      const e = this.events[i];
      const [group, gap, priority] = MIX[e.cue];
      if (now - (this.last.get(group) ?? -Infinity) < gap) continue;
      const wy = groundY(e.x, e.y);
      const spatial = this.at(e.cue, e.x, wy, e.y, listener);
      const gain = e.gain * spatial.gain;
      if (gain < 0.025) continue;
      const rank = priority + gain;
      const prev = picks.get(group);
      if (!prev || rank > prev.rank) picks.set(group, { event: e, spatial, level: e.gain, rank, wy });
    }
    const chosen = [...picks.values()].sort((a, b) => b.rank - a.rank).slice(0, 3);
    for (const { event: e, spatial, level, wy } of chosen) {
      const variation = (((Math.round(e.at / 100) + e.unit) % 9) - 4) * 0.009;
      if (this.play(e.cue, level, spatial, 1 + variation, e.x, wy, e.y)) this.last.set(MIX[e.cue][0], now);
    }
  }
}
