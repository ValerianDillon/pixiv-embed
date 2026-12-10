import { describe, expect, test } from "bun:test";

import type { Fetchers } from "../src/artwork";
import { createArtworkLoader } from "../src/artwork";
import type { FetchResult, IllustBody, PageBody } from "../src/pixiv";
import { fixtures } from "./helpers";

const { tall, tallPages, ugoira } = fixtures;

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
    await loader.load("900000003");
    expect(count).toEqual({ illust: 1, pages: 1 });
    now = 10 * 60 * 1000;
    await loader.load("900000003");
    expect(count).toEqual({ illust: 2, pages: 2 });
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

  test("公開範囲が全体公開でない作品は、取れても返さず、保存もしない", async () => {
    const { fetchers, count } = fakeFetchers(() => ({ ok: true, body: { ...tall, restrict: 1 } }));
    const loader = createArtworkLoader([], fetchers);
    expect(await loader.load("900000003")).toBeNull();
    expect(await loader.load("900000003")).toBeNull();
    expect(count).toEqual({ illust: 2, pages: 0 });
  });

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

  test("ページの一覧が取れなくても作品情報だけで返す", async () => {
    const { fetchers } = fakeFetchers(
      () => ({ ok: true, body: tall }),
      () => ({ ok: false, message: "HTTP 403" }),
    );
    expect(await createArtworkLoader([], fetchers).load("900000003")).toEqual({
      illust: tall,
      pages: null,
    });
  });

  test("保存したページの一覧が今の作品のページ数に足りなければ取り直す", async () => {
    let illust = { ...tall, pageCount: 1 };
    let pages = tallPages.slice(0, 1);
    const { fetchers, count } = fakeFetchers(
      () => ({ ok: true, body: illust }),
      () => ({ ok: true, body: pages }),
    );
    let now = 0;
    const loader = createArtworkLoader([], fetchers, () => now);
    // 1 枚のときは一覧を取らない。2 枚に増えた作品情報を取り直した後は、一覧を取る。
    await loader.load("900000003");
    expect(count.pages).toBe(0);
    illust = { ...tall, pageCount: 2 };
    now = 10 * 60 * 1000;
    pages = tallPages.slice(0, 1);
    await loader.load("900000003");
    expect(count.pages).toBe(1);
    // 保存した 1 項目の一覧は 2 枚の作品に足りないので、保存の期限内でも取り直す。
    pages = tallPages;
    await loader.load("900000003");
    expect(count.pages).toBe(2);
  });
});
