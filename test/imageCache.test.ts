import { describe, expect, test } from "bun:test";

import { cachingFetcher } from "../src/imageCache";
import type { FetchedImage } from "../src/pximg";

// path ごとに、決めた大きさの画像か null を返し、呼ばれた path と読む上限を記録する偽物。
function fakeFetcher(sizes: Record<string, number | null>) {
  const calls: { path: string; maxBytes: number }[] = [];
  const fetchImg = async (path: string, maxBytes: number): Promise<FetchedImage | null> => {
    calls.push({ path, maxBytes });
    const size = sizes[path];
    if (size === undefined || size === null) return null;
    return { name: path, data: new Uint8Array(size) };
  };
  return { fetchImg, calls };
}

describe("cachingFetcher", () => {
  test("取れた画像を置き、期限のあいだは取り直さない", async () => {
    let now = 0;
    const { fetchImg, calls } = fakeFetcher({ a: 10 });
    const cached = cachingFetcher(fetchImg, 100, {
      maxTotalBytes: 1000,
      ttlMs: 50,
      now: () => now,
    });
    const first = await cached("a", 100, 0);
    expect(await cached("a", 100, 0)).toBe(first);
    expect(calls).toEqual([{ path: "a", maxBytes: 100 }]);
    now = 50;
    await cached("a", 100, 0);
    expect(calls).toHaveLength(2);
  });

  test("取得中の画像は、並行して求められても 1 回だけ取る", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: 10 });
    const cached = cachingFetcher(fetchImg, 100);
    const [x, y] = await Promise.all([cached("a", 100, 0), cached("a", 100, 0)]);
    expect(x).not.toBeNull();
    expect(y).toBe(x);
    expect(calls).toHaveLength(1);
  });

  test("取れなかった画像は置かず、次に求められたら取り直す", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: null });
    const cached = cachingFetcher(fetchImg, 100);
    expect(await cached("a", 100, 0)).toBeNull();
    expect(await cached("a", 100, 0)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  test("読む上限は呼び出しの枠によらず fetchLimit にし、枠を超える画像はその呼び出しにだけ渡さない", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: 30 });
    const cached = cachingFetcher(fetchImg, 100);
    expect(await cached("a", 20, 0)).toBeNull();
    expect((await cached("a", 30, 0))?.data.byteLength).toBe(30);
    expect(calls).toEqual([{ path: "a", maxBytes: 100 }]);
  });

  test("合計の上限を超えるときは、先に置いた画像から捨てる", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: 40, b: 40, c: 40 });
    const cached = cachingFetcher(fetchImg, 100, { maxTotalBytes: 100 });
    await cached("a", 100, 0);
    await cached("b", 100, 0);
    await cached("c", 100, 0);
    await cached("b", 100, 0);
    await cached("c", 100, 0);
    expect(calls.map((c) => c.path)).toEqual(["a", "b", "c"]);
    await cached("a", 100, 0);
    expect(calls.map((c) => c.path)).toEqual(["a", "b", "c", "a"]);
  });

  test("同じ path でも、年齢区分が違えば別の画像として取り直す", async () => {
    const { fetchImg, calls } = fakeFetcher({ a: 10 });
    const cached = cachingFetcher(fetchImg, 100);
    await cached("a", 100, 1);
    await cached("a", 100, 1);
    expect(calls).toHaveLength(1);
    await cached("a", 100, 0);
    expect(calls).toHaveLength(2);
  });

  test("合計の上限より大きい画像は置かない", async () => {
    const { fetchImg, calls } = fakeFetcher({ big: 200 });
    const cached = cachingFetcher(fetchImg, 1000, { maxTotalBytes: 100 });
    expect((await cached("big", 1000, 0))?.data.byteLength).toBe(200);
    await cached("big", 1000, 0);
    expect(calls).toHaveLength(2);
  });
});
