import * as THREE from "three";

// 日间让投影更多地落在楼体侧面，按太阳高度补偿水平面的亮度。
const ORIGINAL = new THREE.Vector3(-0.54, 0.64, -0.54).normalize();
const DAY = new THREE.Vector3(-0.76, 0.53, -0.44).normalize();

export function updateSun(
  sun: THREE.DirectionalLight, focus: THREE.Vector3, span: number,
  enabled: boolean, day: boolean, mapCenter: THREE.Vector3, mapRadius: number,
) {
  const sh = sun.shadow;
  const wide = span >= 7000;
  const cache = enabled && day && wide;
  if (cache && !sh.autoUpdate && !sh.needsUpdate) return;

  sun.castShadow = enabled && (day || !wide);
  sh.autoUpdate = !cache;
  sh.needsUpdate = cache;
  const dir = day ? DAY : ORIGINAL;
  const r = cache ? mapRadius : THREE.MathUtils.clamp(span * 0.75, 250, 3500);
  sun.intensity = 2.4 * ORIGINAL.y / dir.y;
  sun.target.position.copy(cache ? mapCenter : focus);
  sun.position.copy(sun.target.position).addScaledVector(dir, 8000);
  sun.target.updateMatrixWorld();
  const cam = sh.camera;
  cam.left = -r; cam.right = r; cam.top = r; cam.bottom = -r;
  cam.near = cache ? 1 : 1000;
  cam.far = 16000;
  cam.updateProjectionMatrix();

  // 深度偏移按世界单位设定，避免低楼的投影与墙脚断开。
  sh.bias = day ? -(cache ? 0.65 : 0.18) / (cam.far - cam.near) : -0.0004;
  sh.normalBias = day ? 0.18 : 0.6;
  sh.radius = day ? (cache ? 0.7 : 1.65) : 1;
  sh.intensity = day ? (cache ? 0.92 : 0.78) : 1;
}

// 只在远景阴影缓存需要重绘时筛选投影物。树木按视距分块剔除，
// 兵模也会移动，都不能留在固定的建筑阴影贴图里。
export function renderBuildingShadows(scene: THREE.Scene, render: () => void) {
  const skipped: THREE.Object3D[] = [];
  scene.traverseVisible(o => {
    if (o.castShadow && !o.userData.building && !(o instanceof THREE.Light)) {
      o.castShadow = false;
      skipped.push(o);
    }
  });
  try {
    render();
  } finally {
    for (const o of skipped) o.castShadow = true;
  }
}
