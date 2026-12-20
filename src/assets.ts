// 由 vite.config.ts 在构建时注入。开发服务器使用原始路径。
declare const __DATA_VERSIONS__: Record<string, string>;

export function assetUrl(path: string) {
  const version = __DATA_VERSIONS__[path];
  return `${import.meta.env.BASE_URL}${path}${version ? `?v=${version}` : ""}`;
}
