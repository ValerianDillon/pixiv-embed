// Workers の Cache API (caches.default) の薄い包み。
// bun test の実行環境には caches がないので、そのときはキャッシュせずに毎回取得する。

import type { FetchResult } from "./pixiv";

export interface EdgeCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

export type WaitUntil = (promise: Promise<unknown>) => void;

export function edgeCache(): EdgeCache | undefined {
  return (globalThis as { caches?: { default?: EdgeCache } }).caches?.default;
}

// Cache API のキーは URL でなければならないので、ajax の結果には外から届かない架空の host を使う。
const AJAX_CACHE_ORIGIN = "https://ajax-cache.pixiv-embed.internal";

// pixiv の ajax の成功した結果だけを ttlSeconds のあいだ保存する。失敗は保存せず、次の要求で取り直す。
export async function cachedAjax<T>(
  key: string,
  ttlSeconds: number,
  load: () => Promise<FetchResult<T>>,
  waitUntil: WaitUntil,
): Promise<FetchResult<T>> {
  const cache = edgeCache();
  const url = `${AJAX_CACHE_ORIGIN}/${key}`;
  if (cache !== undefined) {
    const hit = await cache.match(url);
    if (hit !== undefined) return { ok: true, body: (await hit.json()) as T };
  }
  const result = await load();
  if (result.ok && cache !== undefined) {
    const stored = new Response(JSON.stringify(result.body), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttlSeconds}`,
      },
    });
    waitUntil(cache.put(url, stored));
  }
  return result;
}
