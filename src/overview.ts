// 南侧斜俯视，留出工具栏和回放条的空间。透视投影下南边比北边宽，
// 以南边的宽度和南北两边的投影总高度为约束，令两条边到屏幕中心等距。
export function overviewCamera(width: number, height: number, aspect: number, fov: number) {
  const tilt = 0.70;
  const sin = Math.sin(tilt), cos = Math.cos(tilt);
  const tan = Math.tan(fov * Math.PI / 360);
  const depthSpan = height * sin;
  const nearDepth = Math.max(
    width / (2 * tan * aspect * 0.91),
    (height * cos / (tan * 0.80) - depthSpan) / 2,
  );
  const targetToSouth = height * nearDepth / (2 * nearDepth + depthSpan);
  const distance = nearDepth + targetToSouth * sin;
  return { targetZ: height - targetToSouth, distance, dy: distance * cos, dz: distance * sin };
}
