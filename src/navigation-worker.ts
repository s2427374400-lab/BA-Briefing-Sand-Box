import { NavigatorGrid, type NavInit, type PathReply, type PathRequest } from "./navigation";
import { GraphNavigator, decodeGraphs } from "./game-navigation";

async function initialize({grid, graphs}: NavInit) {
  if (graphs) {
    try {
      const response = await fetch(graphs.url, {signal: AbortSignal.timeout(12000)});
      if (!response.ok || !response.body) throw Error("导航数据加载失败");
      const plain = response.body.pipeThrough(new DecompressionStream("gzip"));
      const pair = decodeGraphs(await new Response(plain).arrayBuffer(), graphs.slug, grid);
      return { nav: new GraphNavigator(grid, pair), loadFailed: false };
    } catch (error) {
      console.warn("改用地表寻路", error);
    }
  }
  return { nav: new NavigatorGrid(grid), loadFailed: !!graphs };
}

let ready: ReturnType<typeof initialize>;
self.onmessage = async ({ data }: MessageEvent<NavInit | PathRequest>) => {
  if ("grid" in data) {
    ready = initialize(data);
    return;
  }
  const { id, a, b, mode, speed, baseline, elevation, startHeight } = data;
  try {
    const { nav, loadFailed } = await ready;
    const result = nav.route(a, b, mode, speed, baseline, elevation, startHeight);
    self.postMessage({ id, result, loadFailed } satisfies PathReply);
  } catch (error) {
    console.error(error);
    self.postMessage({ id, result: null, failed: true } satisfies PathReply);
  }
};
