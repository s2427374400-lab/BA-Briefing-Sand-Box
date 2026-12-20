// 统一线宽（1.75px）的战术沙盘 SVG 图标集，替代杂乱的 Emoji / Unicode 符号。
import type { Tool } from "./tools";

const svg = (body: string, size = 17) =>
  `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const TOOL_ICONS: Record<Tool, string> = {
  pan: svg(`<path d="M5 9l-3 3 3 3"/><path d="M9 5l3-3 3 3"/><path d="M15 19l-3 3-3-3"/><path d="M19 9l3 3-3 3"/><path d="M2 12h20"/><path d="M12 2v20"/>`),
  unit: svg(`<path d="M12 3l7 4v5c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V7l7-4z"/><path d="M9.5 12.5L12 10l2.5 2.5"/>`),
  smoke: svg(`<path d="M6.5 18h11a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.6 8.5 3.8 3.8 0 0 0 6.5 18z"/><path d="M4 21h12" opacity=".65"/>`),
  supply: svg(`<path d="M4 8l8-4 8 4v8l-8 4-8-4V8z"/><path d="M4 8l8 4 8-4"/><path d="M12 12v8"/><path d="M8.5 6l7 3.5" opacity=".55"/>`),
  demolish: svg(`<path d="M4 21h16"/><path d="M6 21V9l4-2 2 3 3-4 3 2v13"/><path d="M11 13l2 2-1.5 2"/><path d="M9 4l1.5 2"/><path d="M15 3l-1 2.5"/>`),
  measure: svg(`<path d="M16.2 3.8l4 4L7.8 20.2l-4-4L16.2 3.8z"/><path d="M13 7l2 2"/><path d="M10 10l2 2"/><path d="M7 13l2 2"/>`),
  route: svg(`<circle cx="5" cy="18" r="2"/><path d="M7 18h10a3 3 0 0 0 0-6H7a3 3 0 0 1 0-6h13m-4-4 4 4-4 4"/>`),
  arrow: svg(`<path d="M5 19L19 5"/><path d="M10 5h9v9"/>`),
  pen: svg(`<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4L16.5 3.5z"/>`),
  area: svg(`<circle cx="12" cy="12" r="8" stroke-dasharray="3.5 3"/>`),
  ring: svg(`<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1" fill="currentColor"/>`),
  mark: svg(`<path d="M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10z"/><circle cx="12" cy="11" r="2"/>`),
  eraser: svg(`<path d="M7 20h13"/><path d="M5.2 15.5l8.3-8.3a2.2 2.2 0 0 1 3.1 0l2.2 2.2a2.2 2.2 0 0 1 0 3.1L12.3 19H8.7l-3.5-3.5z"/><path d="M10.5 10.2l5.3 5.3"/>`),
};

export const UI_ICONS = {
  rotateCcw: svg(`<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>`, 14),
  rotateCw: svg(`<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>`, 14),
  close: svg(`<path d="M18 6L6 18"/><path d="M6 6l12 12"/>`, 14),
  copy: svg(`<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`, 14),
  trash: svg(`<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/>`, 14),
};
