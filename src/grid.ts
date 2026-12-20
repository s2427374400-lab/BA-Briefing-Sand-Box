// 与地形、沙盘边框共用地图坐标系，原点在西北角。
export const GRID_STEP = 500;
export const KEYPAD = [7, 8, 9, 4, 5, 6, 1, 2, 3] as const;
type Size = readonly [number, number];
export type GridCell = {
  code: string; main: string; col: number; row: number; center: [number, number];
  // 北向上、按行排列的索引 0..8，由同一张小键盘表转换为报点数字。
  sub: number | null;
};

function cell(col: number, row: number, [w, h]: Size, sub: number | null): GridCell {
  const x = col * GRID_STEP, y = row * GRID_STEP;
  const main = String.fromCharCode(65 + col) + (row + 1);
  const u = sub === null ? .5 : (sub % 3 + .5) / 3;
  const v = sub === null ? .5 : (Math.floor(sub / 3) + .5) / 3;
  return {
    code: sub === null ? main : main + "-" + KEYPAD[sub], main, col, row, sub,
    center: [x + u * Math.min(GRID_STEP, w - x), y + v * Math.min(GRID_STEP, h - y)],
  };
}

function third(p: number, index: number, extent: number) {
  const start = index * GRID_STEP, step = Math.min(GRID_STEP, extent - start) / 3;
  return p < start + step ? 0 : p < start + 2 * step ? 1 : 2;
}

export function gridAt([x, y]: Size, size: Size, fine = false) {
  const [w, h] = size;
  if (!(x >= 0 && y >= 0 && x <= w && y <= h)) return null;
  // 地图最东、最南的边线归入最后一格。
  const col = Math.min(Math.floor(x / GRID_STEP), Math.ceil(w / GRID_STEP) - 1);
  const row = Math.min(Math.floor(y / GRID_STEP), Math.ceil(h / GRID_STEP) - 1);
  const sub = fine ? third(x, col, w) + 3 * third(y, row, h) : null;
  return cell(col, row, size, sub);
}

export function parseGrid(text: string, size: Size) {
  const match = /^([a-z])\s*0?([1-9]\d?)(?:\s*[-–—]\s*([1-9]))?$/i.exec(text.normalize("NFKC").trim());
  if (!match) return null;
  const col = match[1].toUpperCase().charCodeAt(0) - 65, row = Number(match[2]) - 1;
  const sub = match[3] ? KEYPAD.findIndex(k => k === Number(match[3])) : null;
  return col * GRID_STEP < size[0] && row * GRID_STEP < size[1] ? cell(col, row, size, sub) : null;
}

// 用普通聊天消息传递，旧客户端也能直接读。显式带图名，房间中不同地图不混用。
export function gridMessage(cell: GridCell, mapName: string) {
  return `📍 ${cell.code} · ${mapName}`;
}

export function readGridMessage(text: string) {
  const m = /^📍 ([A-Z][1-9]\d?(?:-[1-9])?) · (.+)$/u.exec(text);
  return m ? { code: m[1], mapName: m[2] } : null;
}
