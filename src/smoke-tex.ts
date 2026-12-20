// 统一战术烟幕程序化纹理：柔和多层羽化云团 + 清晰虚线遮蔽边界环，供沙盘手动烟幕与回放烟幕共用。
import * as THREE from "three";

let cachedCloud: THREE.CanvasTexture | null = null;
let cachedRing: THREE.CanvasTexture | null = null;

/** 生成羽化多层烟团纹理（边缘完全过渡到透明，避免生硬圆柱体块感） */
export function smokeCloudTexture(): THREE.CanvasTexture {
  if (cachedCloud) return cachedCloud;
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d")!;
  const half = size / 2;

  // 底层柔和主雾气（半径 0.96，边缘平滑归零）
  const base = g.createRadialGradient(half, half, 0, half, half, half * 0.96);
  base.addColorStop(0, "rgba(226, 234, 244, 0.72)");
  base.addColorStop(0.45, "rgba(208, 219, 232, 0.56)");
  base.addColorStop(0.76, "rgba(186, 200, 216, 0.24)");
  base.addColorStop(1, "rgba(180, 194, 210, 0)");
  g.fillStyle = base;
  g.fillRect(0, 0, size, size);

  // 叠加 7 朵偏心绒毛烟团，打破纯圆机械感，保留清晰遮蔽范围感
  const lobes: [number, number, number, number][] = [
    [-0.24, -0.18, 0.52, 0.42],
    [0.26, -0.14, 0.48, 0.38],
    [0.18, 0.24, 0.50, 0.40],
    [-0.22, 0.22, 0.46, 0.36],
    [0.02, -0.28, 0.42, 0.34],
    [-0.30, 0.04, 0.40, 0.30],
    [0.04, 0.04, 0.56, 0.35],
  ];
  for (const [ox, oy, rr, alpha] of lobes) {
    const cx = half + ox * half;
    const cy = half + oy * half;
    const r = rr * half;
    const gr = g.createRadialGradient(cx, cy, 0, cx, cy, r);
    gr.addColorStop(0, `rgba(241, 245, 250, ${alpha})`);
    gr.addColorStop(0.55, `rgba(218, 228, 238, ${alpha * 0.48})`);
    gr.addColorStop(1, "rgba(200, 212, 224, 0)");
    g.fillStyle = gr;
    g.beginPath();
    g.arc(cx, cy, r, 0, Math.PI * 2);
    g.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  cachedCloud = tex;
  return tex;
}

/** 生成清晰虚线烟幕边界环纹理（精确标示游戏 LOS 遮蔽半径） */
export function smokeRingTexture(): THREE.CanvasTexture {
  if (cachedRing) return cachedRing;
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d")!;
  const half = size / 2;
  const r = half - 5;

  g.lineCap = "round";
  g.setLineDash([12, 10]);

  // 外层微暗描边保证在亮色草地/雪地也能看清
  g.strokeStyle = "rgba(18, 22, 28, 0.55)";
  g.lineWidth = 5.5;
  g.beginPath();
  g.arc(half, half, r, 0, Math.PI * 2);
  g.stroke();

  g.strokeStyle = "rgba(232, 239, 247, 0.88)";
  g.lineWidth = 2.6;
  g.beginPath();
  g.arc(half, half, r, 0, Math.PI * 2);
  g.stroke();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  cachedRing = tex;
  return tex;
}
