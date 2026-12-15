// 取った画像をプロセスのメモリに置き、同じ画像を続けて求められたら pixiv から取り直さない。
// 同じ作品が何度貼られても、i.pximg.net への取得は期限のあいだ 1 回にとどまる。

import type { FetchedImage } from "./pximg";
import type { ImageFetcher } from "./responder";

// 作品情報の保存 (src/artwork.ts) と同じ長さにする。作者が画像を差し替えてから最大でこの時間は、前の画像を出しうる。
export const IMAGE_TTL_MS = 10 * 60 * 1000;
// 置く画像の合計の上限。Pod の memory の limits (384Mi) から、起動の直後の使用量 (約 32 MiB) と、
// 同時に処理する 3 件の返信が抱える画像 (1 通に最大 24 MiB) を引いて、余裕を残した値である。
export const IMAGE_CACHE_BYTES = 64 * 1024 * 1024;

// fetchLimit は、置くかどうかによらず 1 枚の取得で読む上限である。呼び出しごとの maxBytes (返信の残りの枠) は、
// 取った後の大きさと比べる。取得中の画像を、枠の違う別の返信と共有するため。
export function cachingFetcher(
  fetchImg: ImageFetcher,
  fetchLimit: number,
  options: { maxTotalBytes?: number; ttlMs?: number; now?: () => number } = {},
): ImageFetcher {
  const maxTotalBytes = options.maxTotalBytes ?? IMAGE_CACHE_BYTES;
  const ttlMs = options.ttlMs ?? IMAGE_TTL_MS;
  const now = options.now ?? Date.now;
  // 入れた順に並ぶ。期限の長さは一定で入れ直さないので、先頭から期限の早い順でもある。
  const entries = new Map<string, { image: FetchedImage; expiresAt: number }>();
  const inflight = new Map<string, Promise<FetchedImage | null>>();
  let totalBytes = 0;

  function drop(path: string): void {
    const entry = entries.get(path);
    if (entry === undefined) return;
    entries.delete(path);
    totalBytes -= entry.image.data.byteLength;
  }

  function sweep(): void {
    const at = now();
    for (const [path, entry] of entries) {
      if (entry.expiresAt > at) break;
      drop(path);
    }
  }

  function store(path: string, image: FetchedImage): void {
    const size = image.data.byteLength;
    if (size > maxTotalBytes) return;
    while (totalBytes + size > maxTotalBytes) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      drop(oldest.value);
    }
    entries.set(path, { image, expiresAt: now() + ttlMs });
    totalBytes += size;
  }

  async function load(path: string): Promise<FetchedImage | null> {
    const hit = entries.get(path);
    if (hit !== undefined) return hit.image;
    const running = inflight.get(path);
    if (running !== undefined) return running;
    const fetching = fetchImg(path, fetchLimit)
      .then((image) => {
        // 取れなかった画像は置かない。一時的な失敗なら、次に求められたときに取り直せる。
        if (image !== null) store(path, image);
        return image;
      })
      .finally(() => inflight.delete(path));
    inflight.set(path, fetching);
    return fetching;
  }

  return async (path, maxBytes) => {
    sweep();
    const image = await load(path);
    return image !== null && image.data.byteLength <= maxBytes ? image : null;
  };
}
