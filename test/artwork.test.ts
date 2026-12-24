import { describe, expect, spyOn, test } from "bun:test";

import type { Fetchers } from "../src/artwork";
import { createArtworkLoader } from "../src/artwork";
import type { FetchResult, IllustBody, PageBody } from "../src/pixiv";
import { fixtures } from "./helpers";

const { tall, tallPages, ugoira } = fixtures;

const failedPages = (): FetchResult<PageBody[]> => ({ ok: false, message: "HTTP 500" });
const gotPages = (): FetchResult<PageBody[]> => ({ ok: true, body: tallPages });

// pixiv への取得を数えるだけの偽物。応答は試験ごとに差し替える。
function fakeFetchers(
  illust: () => FetchResult<IllustBody>,
  pages: () => FetchResult<PageBody[]> = () => ({ ok: true, body: tallPages }),
) {
  const count = { illust: 0, pages: 0 };
  const fetchers: Fetchers = {
    fetchIllust: async () => {
      count.illust += 1;
      return illust();
    },
    fetchPages: async () => {
      count.pages += 1;
      return pages();
    },
  };
  return { fetchers, count };
}

describe("作品情報の保存", () => {
  test("作品情報とページの一覧を 10 分保存し、その間は pixiv を呼ばない", async () => {
    let now = 0;
    const { fetchers, count } = fakeFetchers(() => ({ ok: true, body: tall }));
    const loader = createArtworkLoader([], fetchers, () => now);
    expect(await loader.load("900000003")).toEqual({ illust: tall, pages: tallPages });
    now = 10 * 60 * 1000 - 1;
    expect(await loader.load("900000003")).toEqual({ illust: tall, pages: tallPages });
    expect(count).toEqual({ illust: 1, pages: 1 });
    now = 10 * 60 * 1000;
    await loader.load("900000003");
    expect(count).toEqual({ illust: 2, pages: 2 });
  });

  test("計算機の時計が戻っても、10 分を過ぎた作品情報は使わない", async () => {
    const { fetchers, count } = fakeFetchers(() => ({ ok: true, body: tall }));
    const loader = createArtworkLoader([], fetchers);
    const start = { wall: Date.now(), monotonic: performance.now() };
    const wall = spyOn(Date, "now").mockReturnValue(start.wall);
    const monotonic = spyOn(performance, "now").mockReturnValue(start.monotonic);
    try {
      await loader.load("900000003");
      wall.mockReturnValue(start.wall - 60 * 60 * 1000);
      monotonic.mockReturnValue(start.monotonic + 10 * 60 * 1000);
      await loader.load("900000003");
    } finally {
      wall.mockRestore();
      monotonic.mockRestore();
    }
    expect(count.illust).toBe(2);
  });

  test("同じ作品を並行して求められたら取得を共有し、先に始めた取得が新しい年齢区分を上書きしない", async () => {
    let rating = 0;
    const pagesGate = Promise.withResolvers<void>();
    const count = { illust: 0 };
    const fetchers: Fetchers = {
      fetchIllust: async () => {
        count.illust += 1;
        return { ok: true, body: { ...tall, xRestrict: rating } };
      },
      fetchPages: async () => {
        await pagesGate.promise;
        return gotPages();
      },
    };
    const loader = createArtworkLoader([], fetchers);
    const first = loader.load("900000003");
    await Bun.sleep(0);
    // 最初の取得がページの一覧を待つあいだに、作者が年齢区分を変える。
    rating = 1;
    const second = loader.load("900000003");
    pagesGate.resolve();
    expect((await first)?.illust.xRestrict).toBe(0);
    expect((await second)?.illust.xRestrict).toBe(0);
    expect(count.illust).toBe(1);
    // 共有した取得の結果だけが保存されている。
    expect((await loader.load("900000003"))?.illust.xRestrict).toBe(0);
    expect(count.illust).toBe(1);
  });

  test("1 枚の作品はページの一覧を取らない", async () => {
    const { fetchers, count } = fakeFetchers(() => ({ ok: true, body: ugoira }));
    expect(await createArtworkLoader([], fetchers).load("900000001")).toEqual({
      illust: ugoira,
      pages: null,
    });
    expect(count.pages).toBe(0);
  });

  test("取得に失敗した作品情報は保存せず、次は取り直す", async () => {
    const { fetchers, count } = fakeFetchers(() => ({ ok: false, message: "HTTP 404" }));
    const loader = createArtworkLoader([], fetchers);
    expect(await loader.load("404")).toBeNull();
    expect(await loader.load("404")).toBeNull();
    expect(count.illust).toBe(2);
  });

  test.each([1, 2])(
    "公開範囲が全体公開でない作品 (restrict %d) は、取れても返さず、保存もしない",
    async (restrict) => {
      const { fetchers, count } = fakeFetchers(() => ({ ok: true, body: { ...tall, restrict } }));
      const loader = createArtworkLoader([], fetchers);
      expect(await loader.load("900000003")).toBeNull();
      expect(await loader.load("900000003")).toBeNull();
      expect(count).toEqual({ illust: 2, pages: 0 });
    },
  );

  test("画像の URL が欠けた作品情報とページの一覧は使うが保存しない", async () => {
    const missing = { ...tall, urls: { regular: null } };
    const holes = tallPages.map((p) => ({ ...p, urls: { regular: null } }));
    const { fetchers, count } = fakeFetchers(
      () => ({ ok: true, body: missing, partial: true }),
      () => ({ ok: true, body: holes, partial: true }),
    );
    const loader = createArtworkLoader([], fetchers);
    expect(await loader.load("900000003")).toEqual({ illust: missing, pages: holes });
    await loader.load("900000003");
    expect(count).toEqual({ illust: 2, pages: 2 });
  });

  test("ページの一覧が揃っていても、作品情報が partial なら保存しない", async () => {
    const missing = { ...tall, urls: { regular: null } };
    const { fetchers, count } = fakeFetchers(() => ({ ok: true, body: missing, partial: true }));
    const loader = createArtworkLoader([], fetchers);
    await loader.load("900000003");
    await loader.load("900000003");
    expect(count).toEqual({ illust: 2, pages: 2 });
  });

  test("作品情報が揃っていても、ページの一覧が partial なら保存しない", async () => {
    const holes = tallPages.map((p) => ({ ...p, urls: { regular: null } }));
    const { fetchers, count } = fakeFetchers(
      () => ({ ok: true, body: tall }),
      () => ({ ok: true, body: holes, partial: true }),
    );
    const loader = createArtworkLoader([], fetchers);
    await loader.load("900000003");
    await loader.load("900000003");
    expect(count).toEqual({ illust: 2, pages: 2 });
  });

  test("ページの一覧が取れなくても作品情報だけで返し、どちらも保存しない", async () => {
    let pages: () => FetchResult<PageBody[]> = failedPages;
    const { fetchers, count } = fakeFetchers(
      () => ({ ok: true, body: tall }),
      () => pages(),
    );
    const loader = createArtworkLoader([], fetchers);
    expect(await loader.load("900000003")).toEqual({ illust: tall, pages: null });
    // 次は作品情報も取り直し、取り直した作品情報とページの一覧を組にして使う。
    pages = gotPages;
    expect(await loader.load("900000003")).toEqual({ illust: tall, pages: tallPages });
    expect(count).toEqual({ illust: 2, pages: 2 });
  });
});
