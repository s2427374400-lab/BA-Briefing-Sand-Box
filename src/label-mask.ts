// 彩色前景只取原有笔画的内边缘。局部细于两倍线宽的线条原样保留，
// 因而同一张图里的实心块、镂空和细节线不需要按整图填充率分类。
export function outlineMask(rgba: Uint8ClampedArray, width: number, height: number) {
  const radius = Math.max(1, Math.round(width / 64));
  const solid = new Uint8Array(width * height);
  for (let i = 0; i < solid.length; i++) solid[i] = rgba[i * 4 + 3] >= 100 ? 1 : 0;

  for (let y = radius; y < height - radius; y++) {
    pixel: for (let x = radius; x < width - radius; x++) {
      const i = y * width + x;
      if (!solid[i]) continue;
      for (let dy = -radius; dy <= radius; dy++) {
        const row = i + dy * width;
        for (let dx = -radius; dx <= radius; dx++) {
          if (!solid[row + dx]) continue pixel;
        }
      }
      rgba[i * 4 + 3] = 0;
    }
  }
}

// 仅用于压暗地形的底层。内部半透明，不参与着色。
export function softenMask(rgba: Uint8ClampedArray, width: number, height: number) {
  const size = width * height;
  const outside = new Uint8Array(size);
  const queue = new Uint32Array(size);
  let count = 0;
  function visit(i: number) {
    if (outside[i] || rgba[i * 4 + 3] >= 100) return;
    outside[i] = 1;
    queue[count++] = i;
  }

  // 从边界漫入透明背景，保留轮廓之间连通的空隙。
  for (let x = 0; x < width; x++) {
    visit(x);
    visit(size - width + x);
  }
  for (let i = 0; i < size; i += width) {
    visit(i);
    visit(i + width - 1);
  }
  for (let j = 0; j < count; j++) {
    const i = queue[j];
    if (i % width) visit(i - 1);
    if ((i + 1) % width) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i < size - width) visit(i + width);
  }

  const edge = Math.max(1, Math.round(width / 64));
  for (let i = 0; i < size; i++) {
    if (outside[i]) continue;
    const x = i % width;
    const rim = x < edge || x >= width - edge || i < width * edge || i >= size - width * edge ||
      outside[i - edge] || outside[i + edge] || outside[i - width * edge] || outside[i + width * edge];
    rgba[i * 4 + 3] = rim ? 255 : 168;
  }
}
