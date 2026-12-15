import { describe, expect, test } from "bun:test";

import type { Artwork, ArtworkLoader } from "../src/artwork";
import type { FetchedImage } from "../src/pximg";
import type { ChannelContext, ImageFetcher } from "../src/responder";
import { buildReply } from "../src/responder";
import { fixtures } from "./helpers";

const { tall, tallPages, many, manyPages } = fixtures;

function loaderOf(artwork: Artwork | null): ArtworkLoader {
  return { load: async () => artwork };
}

// 取りに来た path と上限を記録し、size バイトの画像を返す偽物。
function imagesOf(size = 3, fail: string[] = []) {
  const requests: { path: string; maxBytes: number }[] = [];
  const fetcher: ImageFetcher = async (path, maxBytes) => {
    requests.push({ path, maxBytes });
    if (fail.includes(path) || size > maxBytes) return null;
    return { name: path.slice(path.lastIndexOf("/") + 1), data: new Uint8Array(size) };
  };
  return { fetcher, requests };
}

const plain: ChannelContext = { ageRestricted: async () => false, canAttach: true, posterId: "42" };
const adult: ChannelContext = { ageRestricted: async () => true, canAttach: true, posterId: "42" };
const names = (files: FetchedImage[] | undefined) => files?.map((f) => f.name);

describe("buildReply", () => {
  test("全年齢の作品は、どのチャンネルでも画像を添付する", async () => {
    const { fetcher } = imagesOf();
    const reply = await buildReply(
      { id: "900000003", page: null },
      loaderOf({ illust: tall, pages: tallPages }),
      plain,
      fetcher,
    );
    expect(names(reply?.files)).toEqual([
      "900000003_p0_master1200.jpg",
      "900000003_p1_master1200.jpg",
    ]);
  });

  test("R-18 の作品は、年齢制限のないチャンネルでは画像を取りに行かず、添付もしない", async () => {
    const { fetcher, requests } = imagesOf();
    const reply = await buildReply(
      { id: "900000003", page: null },
      loaderOf({ illust: { ...tall, xRestrict: 1 }, pages: tallPages }),
      plain,
      fetcher,
    );
    expect(requests).toEqual([]);
    expect(reply?.files).toEqual([]);
    expect(JSON.stringify(reply?.components)).toContain(
      "画像、説明文、タグは年齢制限のあるチャンネルでのみ表示する",
    );
    expect(JSON.stringify(reply?.components)).not.toContain("試験のために合成した");
  });

  test.each([1, 2])(
    "xRestrict %d の作品も、年齢制限のあるチャンネルでは画像を添付する",
    async (xRestrict) => {
      const { fetcher } = imagesOf();
      const reply = await buildReply(
        { id: "900000003", page: null },
        loaderOf({ illust: { ...tall, xRestrict }, pages: tallPages }),
        adult,
        fetcher,
      );
      expect(reply?.files).toHaveLength(2);
    },
  );

  test("ファイルを添付できないチャンネルでは画像を取りに行かない", async () => {
    const { fetcher, requests } = imagesOf();
    const reply = await buildReply(
      { id: "900000003", page: null },
      loaderOf({ illust: tall, pages: tallPages }),
      { ...plain, canAttach: false },
      fetcher,
    );
    expect(requests).toEqual([]);
    expect(reply?.files).toEqual([]);
  });

  test("作品を取れなければ返信しない", async () => {
    expect(await buildReply({ id: "404", page: null }, loaderOf(null), plain)).toBeNull();
  });

  test("取れなかった画像は省き、残りを添付する", async () => {
    const { fetcher } = imagesOf(3, [
      "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
    ]);
    const reply = await buildReply(
      { id: "900000003", page: null },
      loaderOf({ illust: tall, pages: tallPages }),
      plain,
      fetcher,
    );
    expect(names(reply?.files)).toEqual(["900000003_p1_master1200.jpg"]);
  });

  test("画像を取るあいだにチャンネルの年齢制限が外されたら、R-18 の画像と本文を出さない返信に組み直す", async () => {
    let restricted = true;
    const { fetcher, requests } = imagesOf();
    const used: Artwork[] = [];
    const flipping: ImageFetcher = async (path, maxBytes, artwork) => {
      restricted = false;
      used.push(artwork);
      return fetcher(path, maxBytes, artwork);
    };
    const reply = await buildReply(
      { id: "900000003", page: null },
      loaderOf({ illust: { ...tall, xRestrict: 1 }, pages: tallPages }),
      { ...plain, ageRestricted: async () => restricted },
      flipping,
    );
    expect(requests).toHaveLength(2);
    // 画像の保存の鍵に入る作品情報として、返信に使う作品情報を渡す。
    expect(used.map((a) => a.illust.xRestrict)).toEqual([1, 1]);
    expect(reply?.files).toEqual([]);
    const json = JSON.stringify(reply?.components);
    expect(json).toContain("画像、説明文、タグは年齢制限のあるチャンネルでのみ表示する");
    expect(json).not.toContain("試験のために合成した");
    expect(json).not.toContain("attachment://");
  });

  test("全年齢の作品は、年齢制限が外されても取り直さない", async () => {
    let restricted = true;
    const { fetcher, requests } = imagesOf();
    const flipping: ImageFetcher = async (path, maxBytes, artwork) => {
      restricted = false;
      return fetcher(path, maxBytes, artwork);
    };
    const reply = await buildReply(
      { id: "900000003", page: null },
      loaderOf({ illust: tall, pages: tallPages }),
      { ...plain, ageRestricted: async () => restricted },
      flipping,
    );
    expect(requests).toHaveLength(2);
    expect(reply?.files).toHaveLength(2);
  });

  test("1 枚の上限と送信の全体の上限を、残りの容量に合わせて渡し、使い切ったら取りに行かない", async () => {
    const MiB = 1024 * 1024;
    // 7 MiB の画像は 3 枚で 21 MiB。4 枚目は残りの 3 MiB を上限に渡されて省かれ、残りが 7 MiB に満たないので以降も省かれる。
    const seven = imagesOf(7 * MiB);
    const partial = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages }),
      plain,
      seven.fetcher,
    );
    expect(partial?.files).toHaveLength(3);
    expect(seven.requests.map((r) => r.maxBytes)).toEqual([
      8 * MiB,
      8 * MiB,
      8 * MiB,
      3 * MiB,
      3 * MiB,
      3 * MiB,
      3 * MiB,
      3 * MiB,
      3 * MiB,
      3 * MiB,
    ]);
    // 8 MiB の画像は 3 枚で 24 MiB の上限を使い切るので、4 枚目からは取りに行かない。
    const eight = imagesOf(8 * MiB);
    const full = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages }),
      plain,
      eight.fetcher,
    );
    expect(full?.files).toHaveLength(3);
    expect(eight.requests).toHaveLength(3);
  });

  test("11 枚目以降は、続きの返信に 10 枚ずつ載せ、呼んだときに取る", async () => {
    const { fetcher, requests } = imagesOf();
    const reply = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages }),
      plain,
      fetcher,
    );
    expect(reply?.files).toHaveLength(10);
    expect(JSON.stringify(reply?.components)).toContain("全 14 枚 (続きは別の返信で表示)");
    expect(reply?.continuations).toHaveLength(1);
    expect(requests).toHaveLength(10);
    const next = await reply?.continuations[0]?.();
    expect(next?.complete).toBe(true);
    expect(names(next?.payload.files)).toEqual(
      [10, 11, 12, 13].map((n) => `900000002_p${n}_master1200.jpg`),
    );
    expect(JSON.stringify(next?.payload.components)).toContain("の続き");
  });

  test("年齢制限のある作品の続きは、送る前にチャンネルの年齢制限が外されていれば出さず、以後も出さない", async () => {
    let restricted = true;
    const { fetcher } = imagesOf();
    // 25 ページの作品にして、続きを 2 通にする。
    const first = manyPages[0];
    if (first === undefined) throw new Error("fixture");
    const pages = Array.from({ length: 25 }, (_, n) => ({
      ...first,
      urls: { ...first.urls, regular: first.urls.regular?.replace("_p0_", `_p${n}_`) ?? null },
    }));
    const reply = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: { ...many, xRestrict: 1, pageCount: 25 }, pages }),
      { ...adult, ageRestricted: async () => restricted },
      fetcher,
    );
    expect(reply?.files).toHaveLength(10);
    expect(reply?.continuations).toHaveLength(2);
    restricted = false;
    expect(await reply?.continuations[0]?.()).toBeNull();
    restricted = true;
    expect(await reply?.continuations[1]?.()).toBeNull();
  });

  test("ページの数で区切らず、201 ページ目以降も続きに載せる", async () => {
    const first = manyPages[0];
    if (first === undefined) throw new Error("fixture");
    const pages = Array.from({ length: 205 }, (_, n) => ({
      ...first,
      urls: { ...first.urls, regular: first.urls.regular?.replace("_p0_", `_p${n}_`) ?? null },
    }));
    const { fetcher } = imagesOf();
    const reply = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: { ...many, pageCount: 205 }, pages }),
      plain,
      fetcher,
    );
    expect(reply?.continuations).toHaveLength(20);
    const last = await reply?.continuations[19]?.();
    expect(names(last?.payload.files)).toEqual(
      [200, 201, 202, 203, 204].map((n) => `900000002_p${n}_master1200.jpg`),
    );
  });

  test("続きの画像が一部しか取れなければ、取れた画像を載せ、出し切れなかったとする", async () => {
    const { fetcher } = imagesOf(3, [
      "img-master/img/2026/12/07/16/44/43/900000002_p11_master1200.jpg",
    ]);
    const reply = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages }),
      plain,
      fetcher,
    );
    const next = await reply?.continuations[0]?.();
    expect(next?.complete).toBe(false);
    expect(names(next?.payload.files)).toEqual(
      [10, 12, 13].map((n) => `900000002_p${n}_master1200.jpg`),
    );
  });

  test("続きは 1 通目と同じ作品情報から選び、作品を読み直さない", async () => {
    let loads = 0;
    const loader: ArtworkLoader = {
      load: async () => {
        loads += 1;
        return { illust: many, pages: manyPages };
      },
    };
    const { fetcher } = imagesOf();
    const reply = await buildReply({ id: "900000002", page: null }, loader, plain, fetcher);
    const next = await reply?.continuations[0]?.();
    expect(loads).toBe(1);
    expect(next?.complete).toBe(true);
  });

  test("1 通目の画像が一部しか取れないか、URL の欠けたページがあれば、出し切れなかったとする", async () => {
    const { fetcher } = imagesOf(3, [
      "img-master/img/2026/12/07/16/44/43/900000002_p0_master1200.jpg",
    ]);
    const partial = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages }),
      plain,
      fetcher,
    );
    expect(partial?.files).toHaveLength(9);
    expect(partial?.complete).toBe(false);
    const holes = manyPages.map((p, i) => (i === 12 ? { ...p, urls: { regular: null } } : p));
    const ok = imagesOf();
    const gapped = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: holes }),
      plain,
      ok.fetcher,
    );
    expect(gapped?.files).toHaveLength(10);
    expect(gapped?.complete).toBe(false);
    const whole = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages }),
      plain,
      ok.fetcher,
    );
    expect(whole?.complete).toBe(true);
    const withheld = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: { ...many, xRestrict: 1 }, pages: manyPages }),
      plain,
      ok.fetcher,
    );
    expect(withheld?.complete).toBe(true);
  });

  test("ページの一覧が作品のページ数より短いか取れなければ、出し切れなかったとする", async () => {
    const { fetcher } = imagesOf();
    const short = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages.slice(0, 12) }),
      plain,
      fetcher,
    );
    expect(short?.complete).toBe(false);
    const none = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: null }),
      plain,
      fetcher,
    );
    expect(none?.files).toHaveLength(1);
    expect(none?.complete).toBe(false);
    const single = await buildReply(
      { id: "900000002", page: 5 },
      loaderOf({ illust: many, pages: manyPages }),
      plain,
      fetcher,
    );
    expect(single?.complete).toBe(true);
  });

  test("年齢制限のある作品の続きは、画像を取るあいだにチャンネルの年齢制限が外されても出さない", async () => {
    let restricted = true;
    const inner = imagesOf();
    // 続きの画像を取ったところで年齢制限を外す。
    const fetcher: ImageFetcher = async (path, maxBytes, artwork) => {
      const image = await inner.fetcher(path, maxBytes, artwork);
      if (path.includes("_p13_")) restricted = false;
      return image;
    };
    const reply = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: { ...many, xRestrict: 1 }, pages: manyPages }),
      { ...adult, ageRestricted: async () => restricted },
      fetcher,
    );
    expect(reply?.files).toHaveLength(10);
    expect(await reply?.continuations[0]?.()).toBeNull();
    expect(inner.requests.map((r) => r.path)).toContain(
      "img-master/img/2026/12/07/16/44/43/900000002_p13_master1200.jpg",
    );
  });

  test("年齢制限のある作品の続きは、チャンネルの年齢制限が付いたままなら出す", async () => {
    const { fetcher } = imagesOf();
    const reply = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: { ...many, xRestrict: 1 }, pages: manyPages }),
      adult,
      fetcher,
    );
    const next = await reply?.continuations[0]?.();
    expect(names(next?.payload.files)).toEqual(
      [10, 11, 12, 13].map((n) => `900000002_p${n}_master1200.jpg`),
    );
  });

  test("画像を出さない返信には、続きを付けない", async () => {
    const { fetcher, requests } = imagesOf();
    const reply = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: { ...many, xRestrict: 1 }, pages: manyPages }),
      plain,
      fetcher,
    );
    expect(reply?.continuations).toEqual([]);
    expect(requests).toEqual([]);
    const noAttach = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages }),
      { ...plain, canAttach: false },
      fetcher,
    );
    expect(noAttach?.continuations).toEqual([]);
  });
});
