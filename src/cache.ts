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

// 読み出しの失敗はキャッシュにないものとして扱う。キャッシュの不調で埋め込みや画像を失敗させないため。
export async function matchOrMiss(cache: EdgeCache, key: string): Promise<Response | undefined> {
  try {
    return await cache.match(key);
  } catch {
    return undefined;
  }
}

// pixiv の ajax の成功した結果だけを ttlSeconds のあいだ保存する。失敗と partial は保存せず、次の要求で取り直す。
// 保存した値も取り出すときに parse で確認し直し、壊れていればキャッシュにないものとして取り直す。
export async function cachedAjax<T>(
  key: string,
  ttlSeconds: number,
  load: () => Promise<FetchResult<T>>,
  parse: (body: unknown) => T | null,
  waitUntil: WaitUntil,
): Promise<FetchResult<T>> {
  const cache = edgeCache();
  const url = `${AJAX_CACHE_ORIGIN}/${key}`;
  if (cache !== undefined) {
    const hit = await matchOrMiss(cache, url);
    if (hit !== undefined) {
      let stored: T | null = null;
      try {
        stored = parse(await hit.json());
      } catch {
        stored = null;
      }
      if (stored !== null) return { ok: true, body: stored };
    }
  }
  const result = await load();
  if (result.ok && result.partial !== true && cache !== undefined) {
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
