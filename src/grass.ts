import * as THREE from "three";

// 两个通道共享一张小纹理。R 是无缝的多尺度色斑，G 是近看的细颗粒。
// 固定种子，不随切图、缩放或房间成员改变。
const SIZE = 256;
function grassPixels() {
  let seed = 27283;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const field = new Float32Array(SIZE * SIZE);
  for (let cells = 8; cells <= SIZE; cells *= 2) {
    const grid = Float32Array.from({ length: cells * cells }, () => rand() - 0.5);
    const step = SIZE / cells;
    const weight = Math.pow(8 / cells, 0.45);
    for (let y = 0; y < SIZE; y++) {
      const row = Math.floor(y / step);
      const a = row * cells, b = ((row + 1) % cells) * cells;
      const v = (y % step) / step, fy = v * v * (3 - 2 * v);
      for (let x = 0; x < SIZE; x++) {
        const i = Math.floor(x / step), j = (i + 1) % cells;
        const u = (x % step) / step, fx = u * u * (3 - 2 * u);
        const top = grid[a + i] * (1 - fx) + grid[a + j] * fx;
        const bottom = grid[b + i] * (1 - fx) + grid[b + j] * fx;
        field[y * SIZE + x] += (top * (1 - fy) + bottom * fy) * weight;
      }
    }
  }
  const pixels = new Uint8ClampedArray(field.length * 2);
  for (let i = 0; i < field.length; i++) {
    pixels[i * 2] = 128 + field[i] * 158;
    pixels[i * 2 + 1] = rand() * 255;
  }
  return new Uint8Array(pixels.buffer);
}

const pixels = grassPixels();
export function grassTexture() {
  const tex = new THREE.DataTexture(pixels, SIZE, SIZE, THREE.RGFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export const GRASS_FRAG = /* glsl */ `
uniform sampler2D uGrass;
vec3 meadow(vec2 p, vec3 base) {
  // 交错采样，保持近处的纹理固定在地面上。细节随 mip 层级平滑淡出。
  vec2 q = mat2(.8,.6,-.6,.8) * p;
  float large = texture2D(uGrass, q / 2070.).r - .5;
  vec2 broken = p + vec2(71.,-43.) * large;
  float mottle = texture2D(uGrass, broken / 325.).r - .5;
  vec2 tuft = texture2D(uGrass, (q + vec2(5.,2.) * mottle) / 26.).rg - .5;
  float blade = texture2D(uGrass, p / vec2(15.,52.)).g - .5;
  float dry = large * .76 + mottle * .57 + tuft.r * .35;
  vec3 turf = base + vec3(.10,.033,-.035) * dry;
  turf *= 1. + .072 * large + .092 * mottle + .155 * tuft.r + .185 * tuft.g + .18 * blade;
  return turf;
}
`;
