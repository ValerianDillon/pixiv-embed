import { describe, expect, test } from "bun:test";

import type { Artwork } from "../src/artwork";
import { cachingFetcher } from "../src/imageCache";
import type { IllustBody } from "../src/pixiv";
import type { FetchedImage } from "../src/pximg";

// path ごとに、決めた大きさの画像か null を返し、呼ばれた path を記録する偽物。
function fakeFetcher(sizes: Record<string, number | null>) {
  const calls: string[] = [];
  const fetchImg = async (path: string): Promise<FetchedImage | null> => {
    calls.push(path);
    const size = sizes[path];
    if (size === undefined || size === null) return null;
    return { name: path, data: new Uint8Array(size) };
  };
  return { fetchImg, calls };
}

// 保存は作品情報の object の同一性だけを見るので、中身の無い作品情報で足りる。
function artwork(): Artwork {
  return { illust: {} as IllustBody, pages: null };
}

const ART = artwork();

describe("cachingFetcher", () => {
  test("取れた画像を置き、期限のあいだは取り直さない", async () => {
    let now = 0;
    const { fetchImg, calls } = fakeFetcher({ a: 10 });
    const cached = cachingFetcher(fetchImg, {
      maxTotalBytes: 1000,
      ttlMs: 50,
      now: () => now,
    });
    const first = await cached("a", ART);
    expect(await cached("a", ART)).toBe(first);
    expect(calls).toEqual(["a"]);
    now = 50;
    await cached("a", ART);
    expect(calls).toHaveLength(2);
  });

  test("既定では、合計 32 MiB まで置く", async () => {
    const MiB = 1024 * 1024;
    const { fetchImg, calls } = fakeFetcher({ a: 16 * MiB, b: 16 * MiB, c: 1 });
    const cached = cachingFetcher(fetchImg);
    const get = (path: string) => cached(path, ART);
    await get("a");
    await get("b");
    await get("a");
    await get("b");
    expect(calls).toHaveLength(2);
    await get("c");
    await get("a");
    expect(calls).toEqual(["a", "b", "c", "a"]);
  });

  test("既定では 10 分のあいだ置く", async () => {
    let now = 0;
    const { fetchImg, calls } = fakeFetcher({ a: 1 });
    const cached = cachingFetcher(fetchImg, { now: () => now });
    await cached("a", ART);
    now = 10 * 60 * 1000 - 1;
    await cached("a", ART);
    expect(calls).toHaveLength(1);
    now += 1;
    await cached("a", ART);
    expect(calls).toHaveLength(2);
  });

  test("取得中の画像は、並行して求められても 1 回だけ取る", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: 10 });
    const cached = cachingFetcher(fetchImg);
    const [x, y] = await Promise.all([cached("a", ART), cached("a", ART)]);
    expect(x).not.toBeNull();
    expect(y).toBe(x);
    expect(calls).toHaveLength(1);
  });

  test("取れなかった画像は置かず、次に求められたら取り直す", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: null });
    const cached = cachingFetcher(fetchImg);
    expect(await cached("a", ART)).toBeNull();
    expect(await cached("a", ART)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  test("合計の上限を超えるときは、先に置いた画像から捨てる", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: 40, b: 40, c: 40 });
    const cached = cachingFetcher(fetchImg, { maxTotalBytes: 100 });
    await cached("a", ART);
    await cached("b", ART);
    await cached("c", ART);
    await cached("b", ART);
    await cached("c", ART);
    expect(calls).toEqual(["a", "b", "c"]);
    await cached("a", ART);
    expect(calls).toEqual(["a", "b", "c", "a"]);
  });

  test("同じ path でも、取り直した作品情報では前の作品情報で取った画像を使わない", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: 10 });
    const cached = cachingFetcher(fetchImg);
    const before = artwork();
    await cached("a", before);
    await cached("a", before);
    expect(calls).toHaveLength(1);
    await cached("a", artwork());
    expect(calls).toHaveLength(2);
  });

  test("時計が戻って掃除が期限の過ぎた画像を残しても、使わずに取り直す", async () => {
    let now = 100;
    const { fetchImg, calls } = fakeFetcher({ a: 10, b: 10 });
    const cached = cachingFetcher(fetchImg, { ttlMs: 50, now: () => now });
    await cached("a", ART);
    now = 40;
    await cached("b", ART);
    // a の期限は 150、b の期限は 90 で、掃除は先に入れた a で止まる。
    now = 90;
    await cached("b", ART);
    expect(calls).toEqual(["a", "b", "b"]);
  });

  test("合計の上限より大きい画像は置かない", async () => {
    const { fetchImg, calls } = fakeFetcher({ big: 200 });
    const cached = cachingFetcher(fetchImg, { maxTotalBytes: 100 });
    expect((await cached("big", ART))?.data.byteLength).toBe(200);
    await cached("big", ART);
    expect(calls).toHaveLength(2);
  });
});
