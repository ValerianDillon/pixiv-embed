import { describe, expect, spyOn, test } from "bun:test";

import type { Artwork } from "../src/artwork";
import { createArtworkLoader } from "../src/artwork";
import { fetchIllust, fetchPages, parseSessions } from "../src/pixiv";
import { selectImages } from "../src/render";
import {
  AJAX,
  captureWarn,
  cookieOf,
  countsOf,
  cutBody,
  fixtures,
  json,
  stub,
  urls,
  useFetchStub,
  warningsOf,
} from "./helpers";

useFetchStub();

const { tallJson, tallPagesJson, ugoiraJson } = fixtures;

// 保存を通さずに毎回取るよう、呼ぶたびに新しい loader を作る。
function load(id: string, cookies?: string): Promise<Artwork | null> {
  return createArtworkLoader(parseSessions(cookies)).load(id);
}

function paths(artwork: Artwork | null, page: number | null = null): string[] {
  if (artwork === null) throw new Error("作品を取れなかった");
  return selectImages(artwork.illust, artwork.pages, page).paths;
}

const r18Missing = () =>
  json({ ...tallJson, body: { ...tallJson.body, xRestrict: 1, urls: { regular: null } } });

const r18 = () => json({ ...tallJson, body: { ...tallJson.body, xRestrict: 1 } });

// 1 枚の R-18 作品。Cookie が good のときだけ画像の URL を返し、ほかでは空文字を返す (null の場合は r18Missing で試す)。
const SINGLE_IMG = "img-master/img/2026/12/08/02/13/07/900000003_master1200.jpg";
function singleR18ByCookie(init?: RequestInit): Response {
  const good = new Headers(init?.headers).get("Cookie") === "PHPSESSID=good";
  const regular = good ? `https://i.pximg.net/${SINGLE_IMG}` : "";
  return json({
    ...tallJson,
    body: { ...tallJson.body, xRestrict: 1, pageCount: 1, urls: { regular } },
  });
}

describe("作品情報の取得", () => {
  test("作品情報を取り、複数ページの作品はページの一覧も取る。1 枚の作品は一覧を取らない", async () => {
    expect(paths(await load("900000003"))).toEqual([
      "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
      "img-master/img/2026/12/08/02/13/07/900000003_p1_master1200.jpg",
    ]);
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`]);
    stub.calls = [];
    await load("900000001");
    expect(urls()).toEqual([`${AJAX}/900000001`]);
  });

  test("名乗った User-Agent と pixiv の Referer を付け、リダイレクトに従わない", async () => {
    await load("900000001");
    const headers = new Headers(stub.calls[0]?.init?.headers);
    expect(headers.get("User-Agent")).toStartWith("Mozilla/5.0 (compatible; pixiv-embed/");
    expect(headers.get("Referer")).toBe("https://www.pixiv.net/");
    expect(headers.get("Accept")).toBe("application/json");
    expect(stub.calls[0]?.init?.redirect).toBe("manual");
  });

  test("応答の公開範囲が全体公開でない作品は、取れても出さない", async () => {
    stub.routes[`${AJAX}/900000003`] = () =>
      json({ ...tallJson, body: { ...tallJson.body, restrict: 1 } });
    expect(await load("900000003", "s")).toBeNull();
  });

  test.each([
    ["error の無い 200", () => json({ body: tallJson.body })],
    ["error が false の 500", () => json(tallJson, 500)],
  ])("作品情報があっても、成功の応答でなければ使わない: %s", async (_name, route) => {
    stub.routes[`${AJAX}/900000003`] = route;
    await warningsOf(async () => {
      expect(await fetchIllust("900000003", [])).toMatchObject({ ok: false });
    });
  });

  test("要求した作品と違う作品の応答は使わない", async () => {
    stub.routes[`${AJAX}/5`] = () => json(tallJson);
    let result: unknown;
    const lines = await warningsOf(async () => {
      result = await fetchIllust("5", []);
    });
    expect(result).toMatchObject({ ok: false });
    expect(lines).toEqual([expect.stringContaining("作品情報の形が違う")]);
  });

  test("画像の URL が無い作品情報と、ページの足りないか使えない一覧は、揃っていないものとして返す", async () => {
    stub.routes[`${AJAX}/900000003`] = r18Missing;
    const [first, second] = tallPagesJson.body;
    const original = { regular: "https://i.pximg.net/img-original/img/2026/12/08/02/13/07/1.jpg" };
    await warningsOf(async () => {
      expect(await fetchIllust("900000003", [])).toMatchObject({ ok: true, partial: true });
      const hole = { ...second, urls: { regular: null } };
      // 最後の一覧は、ページ数より多いが、2 ページ目の URL が無い。
      for (const body of [[first], [first, { ...second, urls: original }], [first, hole, second]]) {
        stub.routes[`${AJAX}/900000003/pages`] = () => json({ ...tallPagesJson, body });
        expect(await fetchPages("900000003", 2, [])).toMatchObject({ ok: true, partial: true });
      }
    });
  });

  test("pixiv が応えなければ 10 秒で諦め、残りのアカウントでは試さない", async () => {
    // 1 つ目のアカウントで待っているあいだに締め切りが来た状態にする。
    const deadline = new AbortController();
    stub.routes[`${AJAX}/900000003`] = () => {
      deadline.abort();
      throw deadline.signal.reason;
    };
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      await warningsOf(() => fetchIllust("900000003", parseSessions("a,b")));
      expect(timeout.mock.calls).toEqual([[10_000]]);
    } finally {
      timeout.mockRestore();
    }
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.init?.signal).toBe(deadline.signal);
  });

  test("作品情報の取得とアカウントの試し直しは、1 つの締め切りを共有する", async () => {
    stub.routes[`${AJAX}/900000003`] = r18Missing;
    stub.routes[`${AJAX}/900000003/pages`] = () => new Response("", { status: 503 });
    const log = captureWarn();
    try {
      await fetchIllust("900000003", parseSessions("a"));
    } finally {
      log.restore();
    }
    const illustCalls = stub.calls.filter((c) => c.url === `${AJAX}/900000003`);
    expect(illustCalls).toHaveLength(2);
    expect(illustCalls[0]?.init?.signal).toBeDefined();
    expect(illustCalls[0]?.init?.signal).toBe(illustCalls[1]?.init?.signal);
  });
});

const warnings = (id: string) => warningsOf(() => fetchIllust(id, []));

describe("取得の失敗のログ", () => {
  test("pixiv の前段が弾いた HTML の 403 は、状態と Content-Type と cf-mitigated をログに出す", async () => {
    stub.routes[`${AJAX}/900000003`] = () =>
      new Response("<!DOCTYPE html><title>Just a moment...</title>", {
        status: 403,
        headers: { "Content-Type": "text/html; charset=UTF-8", "cf-mitigated": "challenge" },
      });
    expect(await warnings("900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 応答が JSON でない (HTTP 403、Content-Type: text/html、cf-mitigated: challenge、cf-error-type: なし)",
    ]);
  });

  test("pixiv のエラーの本文はログに出さず、状態だけを出す", async () => {
    expect(await warnings("404")).toEqual([
      "pixiv の illust/404 を取れない: エラーの応答 (HTTP 404、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし、pixiv の形)",
    ]);
  });

  test("Cloudflare が JSON で返した拒否は error_code をログに出す", async () => {
    stub.routes[`${AJAX}/900000003`] = () =>
      new Response(JSON.stringify({ error_code: 1010, error_name: "browser_signature_banned" }), {
        status: 403,
        headers: { "Content-Type": "application/json; charset=utf-8", "cf-error-type": "1010" },
      });
    expect(await warnings("900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: エラーの応答 (HTTP 403、Content-Type: application/json、cf-mitigated: なし、cf-error-type: 1010、pixiv の形でない、error_code: 1010)",
    ]);
  });

  test.each([
    [
      "接続できない",
      { "pixiv.failed.connect": 1 },
      () => {
        throw new TypeError("x");
      },
    ],
    ["本文を読めない", { "pixiv.failed.read": 1 }, () => new Response(cutBody())],
    [
      "JSON でない",
      { "pixiv.http403": 1, "pixiv.failed.notJson": 1 },
      () => new Response("x", { status: 403 }),
    ],
    [
      "エラーの応答",
      { "pixiv.http404": 1, "pixiv.failed.error": 1 },
      () => json({ error: true }, 404),
    ],
    ["応答の形が違う", { "pixiv.failed.shape": 1 }, () => json(null)],
    ["作品情報の形が違う", { "pixiv.failed.shape": 1 }, () => json({ error: false })],
  ])("失敗を理由ごとに /status の数に入れる: %s", async (_name, expected, route) => {
    stub.routes[`${AJAX}/900000003`] = route;
    expect(await countsOf(() => fetchIllust("900000003", []))).toEqual(expected);
  });

  test("画像の URL を返さなかったアカウントの数を /status の数に入れる", async () => {
    stub.routes[`${AJAX}/900000003`] = r18Missing;
    expect(await countsOf(() => fetchIllust("900000003", parseSessions("a,b")))).toEqual({
      "pixiv.failed.session": 2,
    });
  });

  test("数でない error_code はログに出さない", async () => {
    stub.routes[`${AJAX}/900000003`] = () => json({ error_code: "PHPSESSID=secret" }, 403);
    const lines = await warnings("900000003");
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("secret");
  });

  test("pixiv の形でない JSON の 404 は、作品が無いときと別の警告になる", async () => {
    stub.routes[`${AJAX}/900000003`] = () => json({ message: "Access denied" }, 404);
    expect(await warnings("900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: エラーの応答 (HTTP 404、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし、pixiv の形でない)",
    ]);
  });

  test("200 でも error が true ならエラーの応答として記録する", async () => {
    stub.routes[`${AJAX}/900000003`] = () => json({ error: true, message: "x", body: [] });
    expect(await warnings("900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: エラーの応答 (HTTP 200、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし、pixiv の形)",
    ]);
  });

  test("本文を読めないときと、JSON の形が違うときを分けてログに出す", async () => {
    stub.routes[`${AJAX}/900000003`] = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("broken"));
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    expect(await warnings("900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 応答の本文を読めない (HTTP 200、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし)",
    ]);
    stub.routes[`${AJAX}/900000003`] = () => json(null);
    expect(await warnings("900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 応答の形が違う (HTTP 200、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし)",
    ]);
    stub.routes[`${AJAX}/900000003`] = () => json({ error: false });
    expect(await warnings("900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 作品情報の形が違う (HTTP 200、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし)",
    ]);
  });

  test("接続の例外は、例外の種類だけをログに出す", async () => {
    stub.routes[`${AJAX}/900000003`] = () => {
      throw new TypeError("secret detail");
    };
    expect(await warnings("900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 接続できない (TypeError)",
    ]);
  });

  test("ヘッダは決まった形の値だけを出し、ほかは「その他」とする", async () => {
    stub.routes[`${AJAX}/900000003`] = () =>
      new Response("x", {
        status: 403,
        headers: {
          "Content-Type": `text/html<script>${"a".repeat(80)}`,
          // 英小文字だけの値も、決まった値でなければ出さない。
          "cf-mitigated": "abcdefghij",
          // 数字だけの値も、Cloudflare のエラーの番号でなければ出さない。
          "cf-error-type": "12345678",
        },
      });
    const lines = await warnings("900000003");
    expect(lines).toEqual([
      "pixiv の illust/900000003 を取れない: 応答が JSON でない (HTTP 403、Content-Type: その他、cf-mitigated: その他、cf-error-type: その他)",
    ]);
    expect(lines.join("")).not.toContain("12345678");
    expect(lines.join("")).not.toContain("abcdefghij");
  });
});

describe("pixiv のアカウントの Cookie", () => {
  test("PIXIV_COOKIES のアカウントの PHPSESSID を付けて取る", async () => {
    await load("900000003", "session1");
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`]);
    expect(cookieOf(0)).toBe("PHPSESSID=session1");
    expect(cookieOf(1)).toBe("PHPSESSID=session1");
  });

  test("値の前後の空白と改行、空の項目を除いて読む", () => {
    expect(parseSessions("a\r\n\n b ,c\n")).toEqual([
      { position: 1, value: "a" },
      { position: 2, value: "b" },
      { position: 3, value: "c" },
    ]);
  });

  test("取得ごとに最初に使うアカウントをずらし、取れたらほかのアカウントは使わない", async () => {
    const cookies = "session1\nsession2";
    await load("900000001", cookies);
    expect(stub.calls).toHaveLength(1);
    await load("900000001", cookies);
    expect(stub.calls).toHaveLength(2);
    expect(new Set([cookieOf(0), cookieOf(1)])).toEqual(
      new Set(["PHPSESSID=session1", "PHPSESSID=session2"]),
    );
  });

  test("作品情報とページの一覧は、それぞれ取得ごとに始まりのアカウントをずらす", async () => {
    const cookies = "session1,session2";
    await load("900000003", cookies);
    await load("900000003", cookies);
    expect(urls()).toEqual([
      `${AJAX}/900000003`,
      `${AJAX}/900000003/pages`,
      `${AJAX}/900000003`,
      `${AJAX}/900000003/pages`,
    ]);
    const both = new Set(["PHPSESSID=session1", "PHPSESSID=session2"]);
    expect(new Set([cookieOf(0), cookieOf(2)])).toEqual(both);
    expect(new Set([cookieOf(1), cookieOf(3)])).toEqual(both);
  });

  test("作品のページ数を超えた分の欠けは数えず、ページ数までが揃った一覧を使う", async () => {
    stub.routes[`${AJAX}/900000003`] = r18;
    // session2 は 2 ページ目まで揃い、ページ数を超えた 3 項目目だけが欠ける。session1 とログインなしは 2 ページ目が欠ける。
    stub.routes[`${AJAX}/900000003/pages`] = (init) => {
      const extra = new Headers(init?.headers).get("Cookie") === "PHPSESSID=session2";
      const [first, second] = tallPagesJson.body;
      const body = extra
        ? [first, second, { ...second, urls: { regular: null } }]
        : [first, { ...second, urls: { regular: null } }];
      return json({ ...tallPagesJson, body });
    };
    const log = captureWarn();
    let artwork: Artwork | null;
    try {
      artwork = await load("900000003", "session1,session2");
    } finally {
      log.restore();
    }
    expect(paths(artwork)).toContain(
      "img-master/img/2026/12/08/02/13/07/900000003_p1_master1200.jpg",
    );
  });

  test("どのアカウントでも揃わなければ、欠けの最も少ない応答を使う", async () => {
    stub.routes[`${AJAX}/900000003`] = r18;
    // session2 だけが 2 ページ目の URL を返す。1 ページ目はどの応答にも無く、表紙で補う。
    stub.routes[`${AJAX}/900000003/pages`] = (init) => {
      const better = new Headers(init?.headers).get("Cookie") === "PHPSESSID=session2";
      const body = tallPagesJson.body.map((p, i) =>
        better && i === 1 ? p : { ...p, urls: { regular: null } },
      );
      return json({ ...tallPagesJson, body });
    };
    const log = captureWarn();
    try {
      // 始まりのアカウントは取得ごとに入れ替わるので、2 回で session2 が先の順と後の順の両方を通る。
      for (let i = 0; i < 2; i++) {
        expect(paths(await load("900000003", "session1,session2"))).toEqual([
          "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
          "img-master/img/2026/12/08/02/13/07/900000003_p1_master1200.jpg",
        ]);
      }
    } finally {
      log.restore();
    }
    // 1 回の取得でページの一覧を 3 回 (アカウント 2 つとログインなし) 取るので、各回の最初は 0 番目と 3 番目。
    const pageCookies = stub.calls.flatMap((c, i) =>
      c.url === `${AJAX}/900000003/pages` ? [cookieOf(i)] : [],
    );
    expect(pageCookies).toHaveLength(6);
    expect([pageCookies[0], pageCookies[3]].map(String).toSorted()).toEqual([
      "PHPSESSID=session1",
      "PHPSESSID=session2",
    ]);
  });

  test("403 のアカウントは飛ばして次のアカウントで取り、最後はログインせずに取る", async () => {
    stub.routes[`${AJAX}/900000001`] = () => json({ error: true, message: "x", body: [] }, 403);
    const log = captureWarn();
    try {
      await load("900000001", "session1,session2");
    } finally {
      log.restore();
    }
    expect(urls()).toEqual([`${AJAX}/900000001`, `${AJAX}/900000001`, `${AJAX}/900000001`]);
    expect(new Set([cookieOf(0), cookieOf(1)])).toEqual(
      new Set(["PHPSESSID=session1", "PHPSESSID=session2"]),
    );
    expect(cookieOf(2)).toBeNull();
  });

  test("画像の URL が無ければ次のアカウントで取り直し、取り直した応答の画像を使う", async () => {
    stub.routes[`${AJAX}/900000003`] = singleR18ByCookie;
    const cookies = "bad,good";
    const log = captureWarn();
    let artworks: (Artwork | null)[];
    try {
      // 始まりのアカウントは取得ごとに入れ替わるので、2 回のうち 1 回は bad から始まって取り直す。
      artworks = [await load("900000003", cookies), await load("900000003", cookies)];
    } finally {
      log.restore();
    }
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003`, `${AJAX}/900000003`]);
    expect(stub.calls.map((_, i) => cookieOf(i))).toContain("PHPSESSID=bad");
    for (const artwork of artworks) expect(paths(artwork)).toEqual([SINGLE_IMG]);
    expect(log.lines()).toEqual([
      "pixiv のアカウント 1 で illust/900000003 を取れない: 画像の URL が無い",
    ]);
  });

  test("一部のページだけ URL の無い一覧は取り直し、指定したページの画像を使う", async () => {
    stub.routes[`${AJAX}/900000003`] = r18;
    // good の Cookie のときだけ 2 ページ目の URL を返す。ほかの応答では 2 ページ目が欠ける。
    stub.routes[`${AJAX}/900000003/pages`] = (init) => {
      const good = new Headers(init?.headers).get("Cookie") === "PHPSESSID=good";
      const body = tallPagesJson.body.map((p, i) =>
        good || i === 0 ? p : { ...p, urls: { regular: null } },
      );
      return json({ ...tallPagesJson, body });
    };
    const log = captureWarn();
    try {
      // 始まりのアカウントは取得ごとに入れ替わるので、2 回のうち 1 回は bad から始まって取り直す。
      for (let i = 0; i < 2; i++) {
        expect(paths(await load("900000003", "bad,good"), 2)).toEqual([
          "img-master/img/2026/12/08/02/13/07/900000003_p1_master1200.jpg",
        ]);
      }
    } finally {
      log.restore();
    }
    const pageCookies = stub.calls.flatMap((c, i) =>
      c.url === `${AJAX}/900000003/pages` ? [cookieOf(i)] : [],
    );
    expect(pageCookies.map(String).toSorted()).toEqual([
      "PHPSESSID=bad",
      "PHPSESSID=good",
      "PHPSESSID=good",
    ]);
    expect(log.lines()).toContain(
      "pixiv のアカウント 1 で illust/900000003/pages を取れない: 画像の URL が無い",
    );
  });

  test("どのアカウントでも画像の URL が無ければ、画像の無い作品として返す", async () => {
    stub.routes[`${AJAX}/900000003`] = r18Missing;
    stub.routes[`${AJAX}/900000003/pages`] = () =>
      json({ error: true, message: "x", body: [] }, 403);
    const log = captureWarn();
    let artwork: Artwork | null;
    try {
      artwork = await load("900000003", "session1");
    } finally {
      log.restore();
    }
    expect(artwork?.illust.xRestrict).toBe(1);
    expect(artwork?.pages).toBeNull();
    expect(paths(artwork)).toEqual([]);
  });

  test("取れない作品はすべてのアカウントとログインなしで試してから諦め、ログには順番と状態だけを出す", async () => {
    stub.routes[`${AJAX}/404`] = () =>
      json({ error: true, message: "PHPSESSID=session1 session2", body: [] }, 404);
    const log = captureWarn();
    let artwork: Artwork | null;
    try {
      artwork = await load("404", "session1,session2");
    } finally {
      log.restore();
    }
    expect(urls()).toEqual([`${AJAX}/404`, `${AJAX}/404`, `${AJAX}/404`]);
    expect(artwork).toBeNull();
    const detail =
      "エラーの応答 (HTTP 404、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし、pixiv の形)";
    expect(log.lines().toSorted()).toEqual([
      `pixiv の illust/404 を取れない (アカウント 1): ${detail}`,
      `pixiv の illust/404 を取れない (アカウント 2): ${detail}`,
      `pixiv の illust/404 を取れない: ${detail}`,
    ]);
  });

  test.each([
    ["200 のエラー", () => json({ error: true, message: "PHPSESSID=session1", body: [] })],
    [
      "取得の例外",
      () => {
        throw new TypeError("PHPSESSID=session1");
      },
    ],
    ["JSON でない本文", () => new Response("PHPSESSID=session1")],
  ])("%s でも、ログには固定の文言だけを出す", async (_name, route) => {
    stub.routes[`${AJAX}/900000001`] = route;
    const lines = await warningsOf(() => load("900000001", "session1"));
    // アカウント 1 とログインなしの 2 回分を出し、どちらにも Cookie の値を含めない。
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^pixiv の illust\/900000001 を取れない \(アカウント 1\): /);
    expect(lines.some((line) => line.includes("session1"))).toBe(false);
  });

  test("リダイレクトには従わず、次のアカウントで取る", async () => {
    // 最初に使った Cookie にはリダイレクトを返し、別の Cookie のときだけ作品情報を返す。
    let firstCookie: string | null | undefined;
    stub.routes[`${AJAX}/900000001`] = (init) => {
      const cookie = new Headers(init?.headers).get("Cookie");
      if (firstCookie === undefined) firstCookie = cookie;
      if (cookie !== firstCookie) return json(ugoiraJson);
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });
    };
    const log = captureWarn();
    let artwork: Artwork | null;
    try {
      artwork = await load("900000001", "session1,session2");
    } finally {
      log.restore();
    }
    expect(urls()).toEqual([`${AJAX}/900000001`, `${AJAX}/900000001`]);
    expect(stub.calls.every((c) => c.init?.redirect === "manual")).toBe(true);
    expect(paths(artwork)).toHaveLength(1);
    expect(log.lines()).toHaveLength(1);
    expect(log.lines()[0]).toMatch(
      /^pixiv の illust\/900000001 を取れない \(アカウント [12]\): 応答が JSON でない \(HTTP 302、/,
    );
  });

  test("header を壊す値は使わず、残りの値を PIXIV_COOKIES での順番のまま使う", async () => {
    stub.routes[`${AJAX}/900000001`] = () => json({ error: true, message: "x", body: [] }, 403);
    const log = captureWarn();
    try {
      await load("900000001", "bad;value\r\nX: y,good");
    } finally {
      log.restore();
    }
    expect(stub.calls.map((_, i) => cookieOf(i))).toEqual(["PHPSESSID=good", null]);
    expect(log.lines()).toContain("PIXIV_COOKIES の 1 番目は PHPSESSID の値の形でないので使わない");
    expect(
      log
        .lines()
        .some((line) =>
          line.startsWith(
            "pixiv の illust/900000001 を取れない (アカウント 3): エラーの応答 (HTTP 403、",
          ),
        ),
    ).toBe(true);
  });
});
