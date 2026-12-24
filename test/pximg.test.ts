import { describe, expect, spyOn, test } from "bun:test";

import { fetchImage, isAllowedPximgPath, toPximgPath } from "../src/pximg";
import { countsOf, cutBody, IMG_PATH, JPEG, stub, urls, useFetchStub, warningsOf } from "./helpers";

useFetchStub();

const JPEG_TYPE = { "Content-Type": "image/jpeg" };

describe("isAllowedPximgPath", () => {
  test.each([
    "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003_p13_master1200.png",
    "img-master/img/2026/12/07/00/18/41/900000001_master1200.jpg",
    "img-master/img/2026/12/07/00/18/41/123456789012_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003-0123456789abcdef0123456789abcdef_p0_master1200.jpg",
  ])("許す: %s", (path) => {
    expect(isAllowedPximgPath(path)).toBe(true);
  });

  test.each([
    "img-original/img/2026/12/08/02/13/07/900000003_p0.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.gif",
    "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200xjpg",
    "img-master/img/2026/12/08/02/13/07/000000003_p0_master1200.jpg",
    "c/540x540_70/img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003_p0_square1200.jpg",
    "img-zip-ugoira/img/2026/12/07/00/18/41/900000001_ugoira1920x1080.zip",
    "img-master/img/2026/12/08/02/13/07/../../../../900000003_p0_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg?x=1",
    "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg/",
    "img-master%2Fimg/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003-0123456789abcdef_p0_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003-0123456789ABCDEF0123456789ABCDEF_p0_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003-../0123456789abcdef0123456789ab_p0_master1200.jpg",
    "",
  ])("許さない: %s", (path) => {
    expect(isAllowedPximgPath(path)).toBe(false);
  });
});

describe("toPximgPath", () => {
  test("i.pximg.net の許す URL を path に変え、ほかの host と null は null にする", () => {
    expect(toPximgPath(`https://i.pximg.net/${IMG_PATH}`, "900000003")).toBe(IMG_PATH);
    // 1 つ目は i.pximg.net と同じ長さの host、2 つ目は / の代わりに 1 文字だけ違うものである。host を見ずに先頭を
    // 切り落とすと、どちらも許す path になる。
    for (const origin of ["https://a.pximg.net/", "https://i.pximg.netx"])
      expect(toPximgPath(`${origin}${IMG_PATH}`, "900000003")).toBeNull();
    expect(toPximgPath(`https://i.pximg.net.evil.example/${IMG_PATH}`, "900000003")).toBeNull();
    expect(toPximgPath(null, "900000003")).toBeNull();
  });

  test("ファイル名の作品 ID が返信する作品と違う URL は許さない", () => {
    expect(toPximgPath(`https://i.pximg.net/${IMG_PATH}`, "900000004")).toBeNull();
    expect(toPximgPath(`https://i.pximg.net/${IMG_PATH}`, "90000000")).toBeNull();
  });

  test("ログイン限定の作品の、作品 ID の後ろにハッシュの付いたファイル名も、作品 ID を照合して許す", () => {
    const hashed = IMG_PATH.replace(
      "900000003_p0",
      "900000003-0123456789abcdef0123456789abcdef_p0",
    );
    expect(toPximgPath(`https://i.pximg.net/${hashed}`, "900000003")).toBe(hashed);
    expect(toPximgPath(`https://i.pximg.net/${hashed}`, "900000004")).toBeNull();
    expect(toPximgPath(`https://i.pximg.net/${hashed}`, "90000000")).toBeNull();
  });
});

// 応答の頭の大きさで、読む前に超えると分かるものと、読みながら超えるもの。
const oversizeHeader = () =>
  new Response("x", { headers: { ...JPEG_TYPE, "Content-Length": "5000" } });
const oversizeBody = () => new Response(new Uint8Array(5000), { headers: JPEG_TYPE });

describe("fetchImage", () => {
  test("ログインしたユーザーだけに公開された作品の画像は、添付のファイル名から 32 桁の英数字を除く", async () => {
    const path =
      "img-master/img/2026/12/08/02/13/07/900000003-0123456789abcdef0123456789abcdef_p1_master1200.jpg";
    stub.routes[`https://i.pximg.net/${path}`] = () => new Response("x", { headers: JPEG_TYPE });
    expect((await fetchImage(path))?.name).toBe("900000003_p1_master1200.jpg");
  });

  test("i.pximg.net から Referer を付け、リダイレクトに従わずに取る", async () => {
    expect(await fetchImage(IMG_PATH, 1024)).toEqual({
      name: "900000003_p0_master1200.jpg",
      data: JPEG,
    });
    expect(urls()).toEqual([`https://i.pximg.net/${IMG_PATH}`]);
    const headers = new Headers(stub.calls[0]?.init?.headers);
    expect(headers.get("Referer")).toBe("https://www.pixiv.net/");
    // pixiv の画像のサーバは、curl の既定の User-Agent に 403 を返した。
    expect(headers.get("User-Agent")).toStartWith("Mozilla/5.0 (compatible; pixiv-embed/");
    expect(stub.calls[0]?.init?.redirect).toBe("manual");
  });

  test.each([
    ["HTTP 404", () => new Response("", { status: 404 })],
    [
      "接続できない (TypeError)",
      () => {
        throw new TypeError("secret detail");
      },
    ],
    ["本文が空", () => new Response("", { headers: JPEG_TYPE })],
    ["本文を読めない", () => new Response(cutBody(), { headers: JPEG_TYPE })],
    ["上限の 1024 バイトを超える", oversizeHeader],
    ["上限の 1024 バイトを超える", oversizeBody],
  ])("ログの path では、画像のファイル名のハッシュを伏せる (%#): %s", async (reason, route) => {
    const hashed =
      "img-master/img/2026/12/08/02/13/07/900000003-0123456789abcdef0123456789abcdef_p0_master1200.jpg";
    stub.routes[`https://i.pximg.net/${hashed}`] = route;
    let result: unknown;
    const lines = await warningsOf(async () => {
      result = await fetchImage(hashed, 1024);
    });
    expect(result).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("/900000003-<伏せた>_p0_master1200.jpg ");
    expect(lines[0]).not.toContain("0123456789abcdef");
    expect(lines[0]).toEndWith(`: ${reason}`);
  });

  test.each([
    ["image.fetched", () => new Response(JPEG, { headers: JPEG_TYPE })],
    [
      "image.failed.connect",
      () => {
        throw new TypeError("x");
      },
    ],
    ["image.failed.http403", () => new Response("x", { status: 403 })],
    ["image.failed.type", () => new Response("x", { headers: { "Content-Type": "text/html" } })],
    ["image.failed.read", () => new Response(cutBody(), { headers: JPEG_TYPE })],
    ["image.failed.empty", () => new Response("", { headers: JPEG_TYPE })],
    ["image.tooLarge", oversizeHeader],
    ["image.tooLarge", oversizeBody],
  ])("結果を /status の数に 1 つだけ入れる (%#): %s", async (name, route) => {
    stub.routes[`https://i.pximg.net/${IMG_PATH}`] = route;
    expect(await countsOf(() => fetchImage(IMG_PATH, 1024))).toEqual({ [name]: 1 });
  });

  test("形式の後ろに引数の付いた Content-Type の画像も取る", async () => {
    stub.routes[`https://i.pximg.net/${IMG_PATH}`] = () =>
      new Response(JPEG, { headers: { "Content-Type": "image/jpeg; charset=binary" } });
    expect((await fetchImage(IMG_PATH, 1024))?.data).toEqual(JPEG);
  });

  test("画像のサーバが応えなければ 10 秒で諦める", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      await fetchImage(IMG_PATH, 1024);
      expect(timeout.mock.calls).toEqual([[10_000]]);
      const [result] = timeout.mock.results;
      expect(result?.type).toBe("return");
      expect(stub.calls[0]?.init?.signal === result?.value).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });

  test("許さない path は取りに行かない", async () => {
    expect(await fetchImage("img-original/img/2026/12/08/02/13/07/1_p0.jpg", 1024)).toBeNull();
    expect(urls()).toEqual([]);
  });

  test.each([
    [
      "403",
      403,
      () => new Response("secret", { status: 403, headers: { "Content-Type": "image/jpeg" } }),
    ],
    [
      "リダイレクト",
      302,
      () => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }),
    ],
    [
      "画像でない形式",
      "画像の形式でない",
      () => new Response("<html>", { headers: { "Content-Type": "text/html" } }),
    ],
  ])("%s の応答は省き、固定の理由だけをログに出す", async (_name, reason, route) => {
    stub.routes[`https://i.pximg.net/${IMG_PATH}`] = route;
    let result: unknown;
    const lines = await warningsOf(async () => {
      result = await fetchImage(IMG_PATH, 1024);
    });
    expect(result).toBeNull();
    expect(lines).toEqual([
      `pixiv の画像 ${IMG_PATH} を取れない: ${typeof reason === "number" ? `HTTP ${reason}` : reason}`,
    ]);
  });

  test("上限を超える画像は、Content-Length が無くても、超えた時点で読むのをやめて捨てる", async () => {
    // 600 バイトずつ 5 回まで返す本文で、n 回目の塊はすべて n のバイトにする。読まれた回数と、取り消されたかを記録する。
    let pulls = 0;
    let cancelled = false;
    stub.routes[`https://i.pximg.net/${IMG_PATH}`] = () => {
      pulls = 0;
      cancelled = false;
      return new Response(
        new ReadableStream(
          {
            pull(controller) {
              pulls += 1;
              if (pulls > 5) controller.close();
              else controller.enqueue(new Uint8Array(600).fill(pulls));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "Content-Type": "image/jpeg" } },
      );
    };
    const lines = await warningsOf(async () => {
      expect(await fetchImage(IMG_PATH, 1000)).toBeNull();
    });
    expect(lines).toEqual([`pixiv の画像 ${IMG_PATH} を取らない: 上限の 1000 バイトを超える`]);
    expect(pulls).toBe(2);
    expect(cancelled).toBe(true);
    const whole = await fetchImage(IMG_PATH, 3000);
    expect(whole?.data.byteLength).toBe(3000);
    // 塊が読んだ順に並ぶ。
    expect([0, 599, 600, 1799, 2400, 2999].map((i) => whole?.data[i])).toEqual([1, 1, 2, 3, 5, 5]);
    expect(cancelled).toBe(false);
  });

  test("既定では 1 枚 8 MiB まで取る", async () => {
    let size = 8 * 1024 * 1024;
    stub.routes[`https://i.pximg.net/${IMG_PATH}`] = () =>
      new Response("x", { headers: { ...JPEG_TYPE, "Content-Length": String(size) } });
    expect((await fetchImage(IMG_PATH))?.data).toHaveLength(1);
    size += 1;
    const lines = await warningsOf(async () => {
      expect(await fetchImage(IMG_PATH)).toBeNull();
    });
    expect(lines).toEqual([`pixiv の画像 ${IMG_PATH} を取らない: 上限の 8388608 バイトを超える`]);
  });

  test("Content-Length が上限を超えていれば読まずに捨てる", async () => {
    let pulls = 0;
    let cancelled = false;
    stub.routes[`https://i.pximg.net/${IMG_PATH}`] = () =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              pulls += 1;
              controller.enqueue(new Uint8Array(600));
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { "Content-Type": "image/png", "Content-Length": "5000" } },
      );
    const lines = await warningsOf(async () => {
      expect(await fetchImage(IMG_PATH, 1000)).toBeNull();
    });
    expect(lines).toEqual([`pixiv の画像 ${IMG_PATH} を取らない: 上限の 1000 バイトを超える`]);
    expect(pulls).toBe(0);
    expect(cancelled).toBe(true);
  });
});
