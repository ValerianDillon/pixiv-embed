// 取った画像をプロセスのメモリに置き、同じ画像を続けて求められたら pixiv から取り直さない。
// 同じ作品が何度貼られても、i.pximg.net への取得は期限のあいだ 1 回にとどまる。
// 画像は、取ったときに使っていた作品情報 (Artwork の object) と組にして置き、同じ作品情報で返信するときだけ使い回す。
// path だけ、または年齢区分と path の組を鍵にすると、作者が年齢区分を変えて同じ path の画像を差し替えたとき、
// 前の作品情報のもとで取った R-18 の画像を、取り直した全年齢の作品情報で年齢制限の無いチャンネルに出しうるため。
// pixiv が差し替えで path を変えるかは確認していない。作品情報を取り直すと、前の作品情報で取った画像は使われず、期限か上限で捨てられる。

import type { Artwork } from "./artwork";
import type { FetchedImage } from "./pximg";
import type { ImageFetcher } from "./responder";

// 作品情報の保存 (src/artwork.ts) と同じ長さにする。作者が画像を差し替えてから最大でこの時間は、前の画像を出しうる。
export const IMAGE_TTL_MS = 10 * 60 * 1000;
// 置く画像の合計の上限。Pod の memory の limits (384Mi) に、起動の直後の使用量 (約 32 MiB)、この保存、
// 同時に処理する 3 件の返信の画像 (1 通に最大 24 MiB) と、送信のときのその複製 2 つ (@discordjs/rest の Blob と、
// Bun の fetch が組み立てる multipart の本文) を足して、32 + 32 + 72 × 3 = 280 MiB で収まるように決めた。
export const IMAGE_CACHE_BYTES = 32 * 1024 * 1024;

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
  // 作品情報の object ごとの番号。作品情報を取り直すと新しい object になり、番号も変わる。
  const generations = new WeakMap<Artwork, number>();
  let nextGeneration = 0;

  function generationOf(artwork: Artwork): number {
    let generation = generations.get(artwork);
    if (generation === undefined) {
      generation = nextGeneration;
      nextGeneration += 1;
      generations.set(artwork, generation);
    }
    return generation;
  }

  function drop(key: string): void {
    const entry = entries.get(key);
    if (entry === undefined) return;
    entries.delete(key);
    totalBytes -= entry.image.data.byteLength;
  }

  function sweep(): void {
    const at = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt > at) break;
      drop(key);
    }
  }

  function store(key: string, image: FetchedImage): void {
    const size = image.data.byteLength;
    if (size > maxTotalBytes) return;
    while (totalBytes + size > maxTotalBytes) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      drop(oldest.value);
    }
    entries.set(key, { image, expiresAt: now() + ttlMs });
    totalBytes += size;
  }

  async function load(path: string, artwork: Artwork): Promise<FetchedImage | null> {
    const key = `${generationOf(artwork)}:${path}`;
    const hit = entries.get(key);
    // 掃除は入れた順に進むので、時計が戻ると期限の過ぎたものが残りうる。使う前に期限を見る。
    if (hit !== undefined && hit.expiresAt > now()) return hit.image;
    drop(key);
    const running = inflight.get(key);
    if (running !== undefined) return running;
    const fetching = fetchImg(path, fetchLimit, artwork)
      .then((image) => {
        // 取れなかった画像は置かない。一時的な失敗なら、次に求められたときに取り直せる。
        if (image !== null) store(key, image);
        return image;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, fetching);
    return fetching;
  }

  return async (path, maxBytes, artwork) => {
    sweep();
    const image = await load(path, artwork);
    return image !== null && image.data.byteLength <= maxBytes ? image : null;
  };
}
