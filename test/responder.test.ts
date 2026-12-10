import { describe, expect, test } from "bun:test";

import type { Artwork, ArtworkLoader } from "../src/artwork";
import type { FetchedImage } from "../src/pximg";
import type { ChannelContext, ImageFetcher } from "../src/responder";
import { buildReply, MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES } from "../src/responder";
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

const plain: ChannelContext = { ageRestricted: false, canAttach: true, posterId: "42" };
const adult: ChannelContext = { ageRestricted: true, canAttach: true, posterId: "42" };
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

  test("1 枚の上限と送信の全体の上限を、残りの容量に合わせて渡し、使い切ったら取りに行かない", async () => {
    const size = 7 * 1024 * 1024;
    const { fetcher, requests } = imagesOf(size);
    const reply = await buildReply(
      { id: "900000002", page: null },
      loaderOf({ illust: many, pages: manyPages }),
      plain,
      fetcher,
    );
    // 7 MiB を 3 枚で 21 MiB。4 枚目は残り 3 MiB を上限に渡されて省かれ、それ以降も残りが 7 MiB に満たないので省かれる。
    expect(reply?.files).toHaveLength(3);
    expect(requests[0]?.maxBytes).toBe(MAX_IMAGE_BYTES);
    expect(requests[3]?.maxBytes).toBe(MAX_TOTAL_IMAGE_BYTES - 3 * size);
    expect(requests).toHaveLength(10);
  });
});
