// 文件按内容寻址。正常进房让浏览器带 ETag 校验，失败后绕过旧缓存再试一次。
export async function downloadReplay(url: string, key: string, signal: AbortSignal, retrying: () => void, reload = false) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(120_000);
    let status = 0;
    try {
      const response = await fetch(url, {
        headers: { "x-room-key": key },
        cache: attempt || reload ? "reload" : "no-cache",
        signal: AbortSignal.any([signal, timeout]),
      });
      status = response.status;
      if (status === 404) throw new Error("回放已过期或不存在，请让队友重新上传");
      if (status === 403) throw new Error("房间验证失败，请重新加入房间");
      if (!response.ok) throw new Error(`下载失败（HTTP ${status}）`);
      return await response.arrayBuffer();
    } catch (error) {
      signal.throwIfAborted();
      if (status >= 400 && status < 500 && status !== 408) throw error;
      if (attempt) {
        if (timeout.aborted) throw new Error("下载超时");
        if (error instanceof TypeError) throw new Error("下载中断，请检查网络");
        throw error;
      }
      retrying();
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
  }
}
