export const REPLIES_KEY = "ba-sandbox:quick-replies:v1";
export const DEFAULT_REPLIES = [
  "总座高见", "优势在我", "我军败了",
  "总座三思", "好活", "收到",
  "慢一点", "暂停一下", "再看一遍",
];
export const MAX_REPLIES = 18;
export const MAX_LENGTH = 24;

export function cleanReplies(value: unknown): string[] {
  if (!Array.isArray(value)) return DEFAULT_REPLIES.slice();
  const valid = value.filter((s): s is string => typeof s === "string")
    .map(s => s.trim()).filter(s => s && s.length <= MAX_LENGTH);
  return [...new Set(valid)].slice(0, MAX_REPLIES);
}

export function loadReplies(): string[] {
  try {
    const raw = localStorage.getItem(REPLIES_KEY);
    return raw === null ? DEFAULT_REPLIES.slice() : cleanReplies(JSON.parse(raw));
  } catch {
    return DEFAULT_REPLIES.slice();
  }
}
