// 《断箭》1.5.0.1 固定翼贴地巡航。以离机点为原点，x 向目标，y 向右，z 向上。
// 使用游戏的地图坐标、武器表与飞行预设，所有时间均从离机算起。
export interface AirLaunch {
  speed: number;
  boost: number;
  highRatio: number;
}
export interface CruiseAmmo {
  kind: 200;
  velocity: number;
  top: number;
  accel: number;
  burn: number;
  ignition: number;
  guidance: number;
  turn: number;
  margin: number;
}
export interface CruiseShot {
  plane: AirLaunch;
  low: boolean;
  boost: boolean;
  heading: number;
  ground: (x: number, y: number) => number;
}

const RAD = Math.PI / 180;
const FRAME = 1 / 30; // GameController.SIMULATION_TARGET_DELTATIME
const DIVE = 60 * RAD;
const DESCENT = -Math.tan(30 * RAD);
const CLEARANCE = 65;
const DECAY = .13, STALL_RATIO = .3;

// BattleSystemConstantsLoad 对 CRUISE_MISSILE_HEIGHTS_COEFFICIENTS 曲线
// 在 i/15 (0..13) 处采样，最后一项单独取曲线终点。前视跨度为一秒航程。
const WEIGHTS = [
  0, .650122, 1.002235, .992071, .960819, .911363, .846587, .769374,
  .682609, .589174, .491954, .393832, .297691, .206417, .05,
];

// PlanesConfig / UnitEcsBuilder.InitAltitude，部分机型覆盖默认高空档。
export function launchHeight(plane: AirLaunch, low: boolean) {
  return low ? 100 : 400 + (400 - 100) * Math.max(0, plane.highRatio);
}

// MissilesHelper.CalculateCruiseDiveStartDistance。高差较小时只走转弯圆弧。
// 客户端额外直线段的分母调用 atan，输入为弧度。
function diveStart(speed: number, turn: number, up: number, drop: number) {
  const radius = speed / turn;
  const cos = Math.sqrt(Math.max(0, 1 - up * up));
  const arcDrop = radius * (cos - Math.cos(DIVE));
  if (arcDrop > drop) {
    const endCos = Math.min(1, cos - drop / radius);
    return Math.abs(radius * (Math.sqrt(Math.max(0, 1 - endCos * endCos)) + up));
  }
  return Math.abs(radius * (Math.sin(DIVE) + up) + (drop - arcDrop) / Math.atan(DIVE));
}

// EcsLoader 会把长帧切成不超过 1/30 秒的小步。控制器的差分项按帧更新，
// 大角度掉头时步长影响很明显。按相同发射条件比较整帧、半帧和四分之一帧。
export function cruiseTime(ammo: CruiseAmmo, distance: number, shot: CruiseShot) {
  const values = [FRAME, FRAME / 2, FRAME / 4]
    .map(dt => simulate(ammo, distance, shot, dt))
    .filter((v): v is number => v !== null && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!values.length) return null;
  const min = values[0], max = values[values.length - 1];
  const seconds = values.length === 3 ? values[1] : (min + max) / 2;
  return { seconds, min, max };
}

function simulate(ammo: CruiseAmmo, distance: number, shot: CruiseShot, dt: number): number | null {
  const { plane, low, boost, heading, ground } = shot;
  const aircraft = boost && plane.boost > 0 ? plane.boost : plane.speed;
  if (!(distance > 0 && aircraft > 0 && ammo.turn > 0 && ammo.top > 0 && ammo.accel > 0 &&
      ammo.burn > 0 && ammo.ignition >= 0 && ammo.guidance >= 0 &&
      Math.abs(heading) <= ammo.margin && Number.isFinite(plane.highRatio))) return null;
  const turn = ammo.turn * RAD;
  const angleStep = turn * dt;
  const sinStep = Math.sin(angleStep), cosStep = Math.cos(angleStep);
  const target = ground(distance, 0);
  let x = 0, y = 0, z = ground(0, 0) + launchHeight(plane, low);
  let fx = Math.cos(heading * RAD), fy = Math.sin(heading * RAD), fz = 0;
  // GetShellMuzzleSpeed 叠加载机沿挂架方向的速度，按平飞、前向挂架计算。
  let speed = aircraft + ammo.velocity;
  let previous = 0;
  if (!Number.isFinite(target + z + speed)) return null;
  // 以燃尽后衰减至游戏失速阈值为限，额外限制异常数据的循环次数。
  const limit = Math.min(60, ammo.ignition + ammo.burn + (1 - STALL_RATIO) / DECAY);
  for (let frame = 0; frame < limit / dt; frame++) {
    const t = frame * dt;
    // MissileStarterSystem 分别延迟点火与转向。
    if (t < ammo.ignition) {
      const vz = fz * speed - 10 * dt;
      const next = Math.hypot(fx * speed, fy * speed, vz);
      fx *= speed / next;
      fy *= speed / next;
      fz = vz / next;
      speed = next;
    } else if (t < ammo.ignition + ammo.burn) {
      speed = Math.min(ammo.top, speed + ammo.accel * dt);
    } else {
      speed -= ammo.top * DECAY * dt;
      if (speed <= STALL_RATIO * ammo.top) return null;
    }

    const dx = distance - x, dy = -y, dz = target - z;
    const horizontal = Math.hypot(dx, dy);
    if (t >= ammo.guidance && horizontal > 0) {
      let tx = dx, ty = dy, tz = dz;
      if (horizontal > diveStart(speed, turn, fz, -dz)) {
        tx /= horizontal;
        ty /= horizontal;
        let rise = 0, fall = 0;
        for (let i = 1; i < WEIGHTS.length; i++) {
          const ahead = speed * i / WEIGHTS.length;
          const error = (ground(x + tx * ahead, y + ty * ahead) + CLEARANCE - z) * WEIGHTS[i];
          rise = Math.max(rise, error);
          fall = Math.min(fall, error);
        }
        const error = rise >= .02 ? rise : fall;
        // LoftAndCruisePID.Process，序列化配置为 P=.2, I=0, D=13。
        tz = Math.max(DESCENT, .2 * error + 13 * (error - previous));
        previous = error;
      }
      // 对应 MissileGuidanceSystem 中的 Vector3.RotateTowards，俯仰与转向共用角速度。
      const length = Math.hypot(tx, ty, tz);
      tx /= length;
      ty /= length;
      tz /= length;
      const dot = fx * tx + fy * ty + fz * tz;
      if (dot >= cosStep) {
        fx = tx; fy = ty; fz = tz;
      } else {
        const sin = Math.sqrt(Math.max(0, 1 - dot * dot));
        if (!(sin > 1e-8)) return null;
        const s = sinStep / sin, c = cosStep - dot * s;
        fx = fx * c + tx * s;
        fy = fy * c + ty * s;
        fz = fz * c + tz * s;
        const norm = Math.hypot(fx, fy, fz);
        fx /= norm;
        fy /= norm;
        fz /= norm;
      }
    }

    const step = speed * dt;
    // 在目标附近插值到本帧最接近目标的时刻，避免直接向上取整到下一帧。
    const along = dx * fx + dy * fy + dz * fz;
    const near = 2 * speed * FRAME;
    if (along <= step && horizontal <= near && Math.abs(dz) <= near) {
      return t + Math.max(0, along) / speed;
    }
    x += fx * step;
    y += fy * step;
    z += fz * step;
    if (!Number.isFinite(x + y + z) || z < ground(x, y)) return null;
  }
  return null;
}
