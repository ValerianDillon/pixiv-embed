import { describe, expect, test } from "bun:test";

import { fetchImage, isAllowedPximgPath, toPximgPath } from "../src/pximg";
import { IMG_PATH, JPEG, stub, urls, useFetchStub, warningsOf } from "./helpers";

useFetchStub();

describe("isAllowedPximgPath", () => {
  test.each([
    "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003_p13_master1200.png",
    "img-master/img/2026/12/07/00/18/41/900000001_master1200.jpg",
    "img-master/img/2026/12/08/02/13/07/900000003-0123456789abcdef0123456789abcdef_p0_master1200.jpg",
  ])("許す: %s", (path) => {
    expect(isAllowedPximgPath(path)).toBe(true);
  });

  test.each([
    "img-original/img/2026/12/08/02/13/07/900000003_p0.jpg",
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
    expect(toPximgPath(`https://evil.example/${IMG_PATH}`, "900000003")).toBeNull();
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

describe("fetchImage", () => {
  test("i.pximg.net から Referer を付け、リダイレクトに従わずに取る", async () => {
    expect(await fetchImage(IMG_PATH, 1024)).toEqual({
      name: "900000003_p0_master1200.jpg",
      data: JPEG,
    });
    expect(urls()).toEqual([`https://i.pximg.net/${IMG_PATH}`]);
    expect(new Headers(stub.calls[0]?.init?.headers).get("Referer")).toBe("https://www.pixiv.net/");
    expect(stub.calls[0]?.init?.redirect).toBe("manual");
  });

  test("ログには、画像のファイル名のハッシュを伏せた path を出す", async () => {
    const hashed =
      "img-master/img/2026/12/08/02/13/07/900000003-0123456789abcdef0123456789abcdef_p0_master1200.jpg";
    stub.routes[`https://i.pximg.net/${hashed}`] = () => new Response("", { status: 404 });
    const lines = await warningsOf(async () => {
      await fetchImage(hashed, 1024);
    });
    expect(lines).toEqual([
      "pixiv の画像 img-master/img/2026/12/08/02/13/07/900000003-<伏せた>_p0_master1200.jpg を取れない: HTTP 404",
    ]);
    expect(lines.join("")).not.toContain("0123456789abcdef");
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

  test("本文が空の応答は省く", async () => {
    stub.routes[`https://i.pximg.net/${IMG_PATH}`] = () =>
      new Response("", { headers: { "Content-Type": "image/png" } });
    let result: unknown;
    const lines = await warningsOf(async () => {
      result = await fetchImage(IMG_PATH, 1024);
    });
    expect(result).toBeNull();
    expect(lines).toEqual([`pixiv の画像 ${IMG_PATH} を取れない: 本文が空`]);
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
