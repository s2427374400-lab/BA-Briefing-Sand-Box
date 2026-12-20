// 战斗反馈：开火短闪、落点圈、落点预警、击毁扩散圈。各由自己的记录驱动，各占一次绘制。
// 移植自 BA-Briefing src/replay/effects.ts：半径与亮度只由“当前时间 − 事件时间”求得，
// 暂停、倒放和逐帧导出落在同一状态。
import {
  AdditiveBlending,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  PlaneGeometry,
  Points,
  ShaderMaterial,
  type Object3D,
} from "three";

export const PULSE_SECONDS = 1.65;
export const FLASH_SECONDS = 0.36;
export const IMPACT_SECONDS = 1.2;
export const SUPPLY_BLAST_SECONDS = 1.4;

/** 落点圈/预警圈/扩散圈贴地绘制：不写深度、不读深度，永远画在地形与单位之上。 */
export const groundRingOverlay = { transparent: true, depthWrite: false, depthTest: false } as const;

// Briefing briefingTheme 调色板（沙盒没有主题切换，直接取默认主题）
const C = {
  pulseRing: "#ffd9a8",
  pulseCore: "#ff8a3d",
  impact: "#ffa64d",
  flash: "#ffcf8a",
};

interface Point3 { x: number; y: number; z: number }

/** 平放在地面的圆形效果：一组实例，progress 为 0–1 的进度；colored 时每个实例带颜色（vColor）。 */
function groundQuads(parent: Object3D, capacity: number, fragment: string, uniforms: Record<string, { value: unknown }>, order: number, colored = false) {
  const quad = new PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
  const progress = new InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage);
  quad.setAttribute("progress", progress);
  const mesh = new InstancedMesh(quad, new ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */ `
      attribute float progress;
      varying vec2 vUv;
      varying float vProgress;
      varying vec3 vColor;
      void main() {
        vUv = uv * 2.0 - 1.0;
        vProgress = progress;
        #ifdef USE_INSTANCING_COLOR
        vColor = instanceColor;
        #else
        vColor = vec3(1.0);
        #endif
        gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: fragment,
    ...groundRingOverlay,
    blending: AdditiveBlending,
  }), capacity);
  mesh.instanceMatrix.setUsage(DynamicDrawUsage);
  if (colored) mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
  mesh.frustumCulled = false;
  mesh.renderOrder = order;
  parent.add(mesh);
  return { mesh, progress, count: 0 };
}

export class EffectLayer {
  private pulses;
  private impacts;
  private marks;
  private supplyBlasts;
  private flashes: Points;
  private flashPos: Float32BufferAttribute;
  private flashPower: Float32BufferAttribute;
  private flashSize: Float32BufferAttribute;
  private flashCount = 0;
  private matrix = new Matrix4();
  private worldPerPixel = 1;

  constructor(parent: Object3D, pixelRatio: number | { value: number } = 1, capacity = 1024) {
    this.pulses = groundQuads(parent, capacity, /* glsl */ `
      uniform vec3 uRing;
      uniform vec3 uCore;
      varying vec2 vUv;
      varying float vProgress;
      void main() {
        float r = length(vUv);
        float d = abs(r - 0.82);
        float aa = max(0.012, fwidth(r));
        float line = 1.0 - smoothstep(0.014, 0.014 + aa, d);
        float halo = exp(-d * 16.0) * step(r, 1.0);
        float strength = pow(1.0 - vProgress, 0.7);
        vec3 color = mix(uCore * 1.3, uRing * 1.8, line);
        gl_FragColor = vec4(color, strength * (0.9 * line + 0.45 * halo));
        #include <colorspace_fragment>
      }`, { uRing: { value: new Color(C.pulseRing) }, uCore: { value: new Color(C.pulseCore) } }, 6);

    // 落点圈：杀伤半径内一层淡淡的填充，边缘一道细环；随时间扩到全半径并淡出
    this.impacts = groundQuads(parent, capacity, /* glsl */ `
      uniform vec3 uColor;
      varying vec2 vUv;
      varying float vProgress;
      void main() {
        float r = length(vUv);
        float grow = 0.35 + 0.65 * (1.0 - pow(1.0 - vProgress, 3.0));
        float aa = max(0.01, fwidth(r));
        float edge = 1.0 - smoothstep(0.02, 0.02 + aa * 1.5, abs(r - grow));
        float fill = (1.0 - smoothstep(grow - aa, grow, r)) * (0.18 + 0.5 * (1.0 - smoothstep(0.0, 0.25, vProgress)) * (1.0 - r));
        float fade = pow(1.0 - vProgress, 1.4);
        gl_FragColor = vec4(uColor * 1.4, fade * (0.75 * edge + fill));
        #include <colorspace_fragment>
      }`, { uColor: { value: new Color(C.impact) } }, 5);

    // 落点预警：间瞄炮弹与航弹飞行途中，在落点画一圈虚线和中心点，越接近落地越亮
    this.marks = groundQuads(parent, capacity, /* glsl */ `
      varying vec2 vUv;
      varying float vProgress;
      varying vec3 vColor;
      void main() {
        float r = length(vUv);
        float aa = fwidth(r);
        float ring = 1.0 - smoothstep(aa * 0.7, aa * 1.7, abs(r - 0.9));
        float dash = step(0.42, fract(atan(vUv.y, vUv.x) / 6.2831853 * 16.0));
        float pip = 1.0 - smoothstep(aa * 1.2, aa * 2.4, r);
        float fill = (1.0 - smoothstep(0.86, 0.9, r)) * 0.07 * vProgress;
        float a = (0.28 + 0.72 * vProgress * vProgress) * (ring * dash + pip) + fill;
        gl_FragColor = vec4(vColor * 1.25, a);
        #include <colorspace_fragment>
      }`, {}, 5, true);

    this.supplyBlasts = groundQuads(parent, capacity, /* glsl */ `
      varying vec2 vUv;
      varying float vProgress;
      void main() {
        float radius = mix(0.15, 0.95, 1.0 - pow(1.0 - vProgress, 2.0));
        float r = length(vUv);
        float aa = max(0.006, fwidth(r));
        float ring = 1.0 - smoothstep(0.013, 0.013 + aa, abs(r - radius));
        gl_FragColor = vec4(1.0, 0.24, 0.012, ring * (1.0 - vProgress));
        #include <colorspace_fragment>
      }`, {}, 6);

    const geo = new BufferGeometry();
    this.flashPos = new Float32BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
    this.flashPower = new Float32BufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage);
    this.flashSize = new Float32BufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage);
    geo.setAttribute("position", this.flashPos);
    geo.setAttribute("power", this.flashPower);
    geo.setAttribute("size", this.flashSize);
    this.flashes = new Points(geo, new ShaderMaterial({
      uniforms: { uRatio: typeof pixelRatio === "number" ? { value: pixelRatio } : pixelRatio, uColor: { value: new Color(C.flash) } },
      vertexShader: /* glsl */ `
        attribute float power;
        attribute float size;
        uniform float uRatio;
        varying float vPower;
        void main() {
          vPower = power;
          gl_PointSize = (14.0 + 14.0 * power) * size * uRatio;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vPower;
        void main() {
          vec2 p = abs(gl_PointCoord * 2.0 - 1.0);
          float r = length(p);
          float beam = exp(-min(p.x, p.y) * 26.0) * exp(-r * 3.2);
          float core = exp(-r * r * 36.0);
          gl_FragColor = vec4(uColor * 2.2, vPower * (core + 0.8 * beam) * (1.0 - smoothstep(0.6, 1.0, r)));
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: AdditiveBlending,
    }));
    this.flashes.frustumCulled = false;
    this.flashes.renderOrder = 7;
    parent.add(this.flashes);
  }

  begin(worldPerPixel: number) {
    this.worldPerPixel = worldPerPixel;
    this.pulses.count = 0;
    this.impacts.count = 0;
    this.marks.count = 0;
    this.supplyBlasts.count = 0;
    this.flashCount = 0;
  }

  /** 击毁扩散圈：age 为当前时间减击毁时间（秒），不在 [0, PULSE_SECONDS) 内时不画。 */
  pulse(position: Point3, age: number) {
    const q = this.pulses;
    if (age < 0 || age >= PULSE_SECONDS || q.count >= q.mesh.instanceMatrix.count) return;
    const p = age / PULSE_SECONDS;
    const r = (8 + 52 * (1 - (1 - p) ** 1.45)) * this.worldPerPixel;
    this.matrix.makeScale(r, 1, r).setPosition(position.x, position.y + 1, position.z);
    q.mesh.setMatrixAt(q.count, this.matrix);
    q.progress.setX(q.count++, p);
  }

  supplyExplosion(position: Point3, age: number) {
    const q = this.supplyBlasts;
    if (age < 0 || age >= SUPPLY_BLAST_SECONDS || q.count >= q.mesh.instanceMatrix.count) return;
    const radius = Math.max(54, 15 * this.worldPerPixel);
    this.matrix.makeScale(radius, 1, radius).setPosition(position.x, position.y + 1, position.z);
    q.mesh.setMatrixAt(q.count, this.matrix);
    q.progress.setX(q.count++, age / SUPPLY_BLAST_SECONDS);
  }

  /** 落点圈：radius 为杀伤半径（世界单位），屏幕上至少 6 像素。 */
  impact(position: Point3, radius: number, age: number) {
    const q = this.impacts;
    if (age < 0 || age >= IMPACT_SECONDS || q.count >= q.mesh.instanceMatrix.count) return;
    const r = Math.max(radius, 6 * this.worldPerPixel);
    this.matrix.makeScale(r, 1, r).setPosition(position.x, position.y + 0.8, position.z);
    q.mesh.setMatrixAt(q.count, this.matrix);
    q.progress.setX(q.count++, age / IMPACT_SECONDS);
  }

  /** 落点预警：progress 为飞行进度（0–1），radius 为杀伤半径（世界单位），屏幕上至少 9 像素。 */
  mark(position: Point3, radius: number, progress: number, color: Color) {
    const q = this.marks;
    if (progress < 0 || progress >= 1 || q.count >= q.mesh.instanceMatrix.count) return;
    const r = Math.max(radius, 9 * this.worldPerPixel);
    this.matrix.makeScale(r, 1, r).setPosition(position.x, position.y + 0.8, position.z);
    q.mesh.setMatrixAt(q.count, this.matrix);
    q.mesh.setColorAt(q.count, color);
    q.progress.setX(q.count++, progress);
  }

  /** 开火短闪：age 为当前时间减开火时间（秒），size 按武器放大或缩小。 */
  flash(position: Point3, age: number, size = 1) {
    if (age < 0 || age >= FLASH_SECONDS || size <= 0 || this.flashCount >= this.flashPower.count) return;
    this.flashPos.setXYZ(this.flashCount, position.x, position.y + 2, position.z);
    this.flashSize.setX(this.flashCount, size);
    this.flashPower.setX(this.flashCount++, (1 - age / FLASH_SECONDS) ** 0.65);
  }

  end() {
    for (const q of [this.pulses, this.impacts, this.marks, this.supplyBlasts]) {
      q.mesh.count = q.count;
      q.mesh.visible = q.count > 0;
      q.mesh.instanceMatrix.needsUpdate = true;
      if (q.mesh.instanceColor) q.mesh.instanceColor.needsUpdate = true;
      q.progress.needsUpdate = true;
    }
    this.flashes.geometry.setDrawRange(0, this.flashCount);
    this.flashes.visible = this.flashCount > 0;
    this.flashPos.needsUpdate = true;
    this.flashPower.needsUpdate = true;
    this.flashSize.needsUpdate = true;
  }

  get stats() { return { pulses: this.pulses.count, impacts: this.impacts.count, marks: this.marks.count, flashes: this.flashCount }; }

  /** 清空所有实例（退出回放时调用）。 */
  clear() {
    this.pulses.count = 0;
    this.impacts.count = 0;
    this.marks.count = 0;
    this.supplyBlasts.count = 0;
    this.flashCount = 0;
    this.end();
  }
}
