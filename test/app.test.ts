import type { Mock } from "bun:test";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { ExecutionContext } from "hono";

import app from "../src/index";
import ugoiraIllust from "./fixtures/illust-900000001.json";
import tallIllust from "./fixtures/illust-900000003.json";
import tallPages from "./fixtures/pages-900000003.json";

const DISCORD_UA = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
const IMG_PATH = "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg";
const AJAX = "https://www.pixiv.net/ajax/illust";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff]);

// pixiv への取得を置き換える。URL ごとの応答を返し、呼ばれた URL と RequestInit を記録する。
let fetchSpy: Mock<typeof fetch> | undefined;
let calls: { url: string; init: RequestInit | undefined }[] = [];
let routes: Record<string, () => Response | Promise<Response>> = {};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function jpeg(): Response {
  return new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } });
}

beforeEach(() => {
  calls = [];
  routes = {
    [`${AJAX}/900000003`]: () => json(tallIllust),
    [`${AJAX}/900000003/pages`]: () => json(tallPages),
    [`${AJAX}/900000001`]: () => json(ugoiraIllust),
    [`${AJAX}/404`]: () =>
      json(
        { error: true, message: "該当作品は削除されたか、存在しない作品IDです。", body: [] },
        404,
      ),
    [`https://i.pximg.net/${IMG_PATH}`]: jpeg,
  };
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    const route = routes[url];
    return route ? route() : new Response("not found", { status: 404 });
  };
  // bun の fetch の型は preconnect を持つので、何もしないものを足す。
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fake, { preconnect: () => {} }),
  );
});

afterEach(() => {
  fetchSpy?.mockRestore();
});

function get(path: string, ua: string | null = DISCORD_UA): Promise<Response> {
  const headers: Record<string, string> = ua === null ? {} : { "User-Agent": ua };
  return Promise.resolve(app.request(`https://pixiv-embed.test${path}`, { headers }));
}

const urls = () => calls.map((c) => c.url);

describe("作品ページ", () => {
  test("人のブラウザは pixiv の作品へ 302 し、pixiv を呼ばない", async () => {
    for (const path of [
      "/artworks/900000003",
      "/en/artworks/900000003",
      "/artworks/900000003/2",
      "/member_illust.php?mode=medium&illust_id=900000003",
    ]) {
      const res = await get(path, BROWSER_UA);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("https://www.pixiv.net/artworks/900000003");
      expect(res.headers.get("Vary")).toBe("User-Agent");
    }
    expect(calls).toEqual([]);
  });

  test("Discordbot には複数の og:image を持つ HTML を返す", async () => {
    const res = await get("/artworks/900000003");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toStartWith("text/html");
    expect(res.headers.get("Vary")).toBe("User-Agent");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    const html = await res.text();
    expect(html.match(/property="og:image"/g)).toHaveLength(2);
    expect(html).toContain(`content="https://pixiv-embed.test/img/${IMG_PATH}"`);
    expect(html).toContain('href="https://pixiv-embed.test/oembed?id=900000003"');
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`]);
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("Referer")).toBe("https://www.pixiv.net/");
    expect(headers.get("User-Agent")).toContain("pixiv-embed/0.1");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  test("言語付きの path、ページ指定、旧形式の URL も扱う", async () => {
    const lang = await (await get("/en/artworks/900000003")).text();
    expect(lang.match(/property="og:image"/g)).toHaveLength(2);
    const page = await (await get("/artworks/900000003/2")).text();
    expect(page.match(/property="og:image"/g)).toHaveLength(1);
    expect(page).toContain("900000003_p1_master1200");
    const legacy = await (await get("/member_illust.php?mode=medium&illust_id=900000003")).text();
    expect(legacy.match(/property="og:image"/g)).toHaveLength(2);
  });

  test("1 枚の作品はページの一覧を取りに行かない", async () => {
    const res = await get("/artworks/900000001");
    expect(res.status).toBe(200);
    expect(urls()).toEqual([`${AJAX}/900000001`]);
  });

  test("R-18 作品は画像を出さず、ページの一覧も取りに行かない", async () => {
    routes[`${AJAX}/900000003`] = () =>
      json({ ...tallIllust, body: { ...tallIllust.body, xRestrict: 1 } });
    const html = await (await get("/artworks/900000003")).text();
    expect(html).not.toContain("og:image");
    expect(html).toContain("R-18 作品のため画像は表示しない");
    expect(urls()).toEqual([`${AJAX}/900000003`]);
  });

  test.each([
    ["pixiv がエラーを返す", () => json({ error: true, message: "x", body: [] }, 404)],
    ["本文が null", () => json(null)],
    ["body がない", () => json({ error: false, message: "" })],
    [
      "xRestrict がない",
      () => json({ ...tallIllust, body: { ...tallIllust.body, xRestrict: undefined } }),
    ],
    ["JSON でない", () => new Response("<html>", { status: 403 })],
    ["別の作品の情報", () => json(ugoiraIllust)],
    [
      "接続に失敗する",
      () => {
        throw new TypeError("network down");
      },
    ],
  ])(
    "作品情報を取れないとき (%s) は理由と元の作品へのリンクを 200 で返し、HTTP のキャッシュに残さない",
    async (_name, route) => {
      routes[`${AJAX}/900000003`] = route;
      const res = await get("/artworks/900000003");
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const html = await res.text();
      expect(html).toContain("作品情報を取得できなかった");
      expect(html).toContain('content="https://www.pixiv.net/artworks/900000003"');
      expect(html).not.toContain("og:image");
    },
  );

  test.each([
    ["500 を返す", () => new Response("oops", { status: 500 })],
    ["null のページを含む", () => json({ ...tallPages, body: [tallPages.body[0], null] })],
    [
      "接続に失敗する",
      () => {
        throw new TypeError("network down");
      },
    ],
  ])(
    "ページの一覧が取れない (%s) ときは 1 枚目で埋め込みを返し、HTTP のキャッシュに残さない",
    async (_name, route) => {
      routes[`${AJAX}/900000003/pages`] = route;
      const res = await get("/artworks/900000003");
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const html = await res.text();
      expect(html.match(/property="og:image"/g)).toHaveLength(1);
      expect(html).toContain(
        `<meta property="og:image" content="https://pixiv-embed.test/img/${IMG_PATH}">`,
      );
      expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`]);
    },
  );

  test("数字でない ID や不正なページは 404 で、pixiv を呼ばない", async () => {
    for (const path of [
      "/artworks/abc",
      "/artworks/0123",
      "/artworks/900000003/0",
      "/artworks/900000003/x",
      "/member_illust.php",
      "/member_illust.php?illust_id=../1",
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    expect(calls).toEqual([]);
  });
});

describe("oEmbed", () => {
  test("作者名と作者ページを JSON で返し、ページの一覧は取りに行かない", async () => {
    const res = await get("/oembed?id=900000003");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: "1.0",
      type: "link",
      author_name: "見本の作者 C",
      author_url: "https://www.pixiv.net/users/900000103",
      provider_name: "pixiv",
      provider_url: "https://www.pixiv.net",
    });
    expect(urls()).toEqual([`${AJAX}/900000003`]);
  });

  test("不正な ID は 400、取得できない作品は 404", async () => {
    expect((await get("/oembed?id=x")).status).toBe(400);
    expect((await get("/oembed")).status).toBe(400);
    expect((await get("/oembed?id=404")).status).toBe(404);
  });
});

describe("画像の代理取得", () => {
  test("全年齢の作品の許す path は、リダイレクトに従わずに i.pximg.net から取って返す", async () => {
    const res = await get(`/img/${IMG_PATH}`, null);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=600");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    expect(urls()).toEqual([`${AJAX}/900000003`, `https://i.pximg.net/${IMG_PATH}`]);
    const init = calls[1]?.init;
    expect(new Headers(init?.headers).get("Referer")).toBe("https://www.pixiv.net/");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  test.each([
    ["R-18", () => json({ ...tallIllust, body: { ...tallIllust.body, xRestrict: 1 } })],
    ["取得できない作品", () => json({ error: true, message: "x", body: [] }, 404)],
    ["別の作品の情報しか返らない作品", () => json(ugoiraIllust)],
  ])("%s の画像は 404 で、i.pximg.net を呼ばない", async (_name, route) => {
    routes[`${AJAX}/900000003`] = route;
    expect((await get(`/img/${IMG_PATH}`)).status).toBe(404);
    expect(urls()).toEqual([`${AJAX}/900000003`]);
  });

  test("許さない path は 404 で、pixiv を呼ばない", async () => {
    for (const path of [
      "/img/img-original/img/2026/12/08/02/13/07/900000003_p0.jpg",
      "/img/c/540x540_70/img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
      "/img/https://evil.example/x.jpg",
      "/img/img-master/img/2026/12/08/02/13/07/..%2F900000003_p0_master1200.jpg",
      "/img/",
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    expect(calls).toEqual([]);
  });

  test.each([
    ["404", () => new Response("", { status: 404 }), 404],
    ["403", () => new Response("", { status: 403 }), 502],
    [
      "リダイレクト",
      () => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }),
      502,
    ],
    ["HTML", () => new Response("<html>", { headers: { "Content-Type": "text/html" } }), 502],
    ["GIF", () => new Response(JPEG, { headers: { "Content-Type": "image/gif" } }), 502],
    [
      "接続の失敗",
      () => {
        throw new TypeError("network down");
      },
      502,
    ],
    [
      "403 で本文が既に失敗している",
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("broken"));
            },
          }),
          { status: 403 },
        ),
      502,
    ],
  ])("上流が %s のときの状態を返す", async (_name, route, status) => {
    routes[`https://i.pximg.net/${IMG_PATH}`] = route;
    expect((await get(`/img/${IMG_PATH}`)).status).toBe(status);
  });

  test("Content-Type の引数は無視して形式を見る", async () => {
    routes[`https://i.pximg.net/${IMG_PATH}`] = () =>
      new Response(JPEG, { headers: { "Content-Type": "image/png; charset=binary" } });
    const res = await get(`/img/${IMG_PATH}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
  });
});

// Workers の caches.default と ExecutionContext を置き換え、waitUntil に渡された保存を待ってから確認する。
describe("Cache API", () => {
  let store: Map<string, Response>;
  let pending: Promise<unknown>[];
  let matchError = false;

  const ctx: ExecutionContext = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => {},
    props: {},
  };

  async function getCached(path: string): Promise<Response> {
    const res = await app.request(
      `https://pixiv-embed.test${path}`,
      { headers: { "User-Agent": DISCORD_UA } },
      {},
      ctx,
    );
    await Promise.all(pending);
    return res;
  }

  beforeEach(() => {
    store = new Map();
    pending = [];
    matchError = false;
    Object.defineProperty(globalThis, "caches", {
      configurable: true,
      value: {
        default: {
          match: async (key: string) => {
            if (matchError) throw new Error("cache unavailable");
            return store.get(key)?.clone();
          },
          // 保存は遅れて終わる。waitUntil に登録されずに捨てられた保存は、確認の時点で終わっていない。
          put: async (key: string, response: Response) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            store.set(key, response);
          },
        },
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "caches");
  });

  test("作品情報は確認した値を 10 分保存し、2 回目は pixiv を呼ばない", async () => {
    routes[`${AJAX}/900000003`] = () =>
      json({ ...tallIllust, body: { ...tallIllust.body, userIllusts: { "1": null } } });
    await getCached("/artworks/900000003");
    expect(pending.length).toBeGreaterThan(0);
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`]);
    const stored = store.get("https://ajax-cache.pixiv-embed.internal/illust/900000003");
    expect(stored?.headers.get("Cache-Control")).toBe("public, max-age=600");
    const body: unknown = await stored?.clone().json();
    expect(body).toMatchObject({ illustId: "900000003", xRestrict: 0 });
    expect(body).not.toHaveProperty("userIllusts");

    calls = [];
    const again = await (await getCached("/en/artworks/900000003")).text();
    expect(again.match(/property="og:image"/g)).toHaveLength(2);
    expect(calls).toEqual([]);
  });

  test("取得に失敗した作品情報は保存しない", async () => {
    await getCached("/artworks/404");
    expect([...store.keys()]).toEqual([]);
    calls = [];
    await getCached("/artworks/404");
    expect(urls()).toEqual([`${AJAX}/404`]);
  });

  test("画像は 1 日保存し、2 回目は i.pximg.net を呼ばずに同じ本文をクライアント向けの期限で返す", async () => {
    const first = await getCached(`/img/${IMG_PATH}`);
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(JPEG);
    const stored = store.get(`https://pixiv-embed.test/img/${IMG_PATH}`);
    expect(stored?.headers.get("Cache-Control")).toBe("public, max-age=86400");

    calls = [];
    const second = await getCached(`/img/${IMG_PATH}?v=2`);
    expect(second.status).toBe(200);
    expect(second.headers.get("Cache-Control")).toBe("public, max-age=600");
    expect(second.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(JPEG);
    expect(urls()).toEqual([]);
  });

  test("保存した画像があっても、作品が年齢制限ありに変わったら返さない", async () => {
    expect((await getCached(`/img/${IMG_PATH}`)).status).toBe(200);
    expect(store.has(`https://pixiv-embed.test/img/${IMG_PATH}`)).toBe(true);
    store.delete("https://ajax-cache.pixiv-embed.internal/illust/900000003");
    routes[`${AJAX}/900000003`] = () =>
      json({ ...tallIllust, body: { ...tallIllust.body, xRestrict: 1 } });
    expect((await getCached(`/img/${IMG_PATH}`)).status).toBe(404);
  });

  test("キャッシュの読み出しに失敗しても pixiv から取って返す", async () => {
    matchError = true;
    const html = await (await getCached("/artworks/900000003")).text();
    expect(html.match(/property="og:image"/g)).toHaveLength(2);
    expect((await getCached(`/img/${IMG_PATH}`)).status).toBe(200);
  });

  test("壊れた保存値は使わずに取り直す", async () => {
    store.set(
      "https://ajax-cache.pixiv-embed.internal/illust/900000003",
      new Response("{not json"),
    );
    store.set(
      "https://ajax-cache.pixiv-embed.internal/illust/900000001",
      new Response(JSON.stringify({ illustId: "900000001" })),
    );
    expect(await (await getCached("/artworks/900000003")).text()).toContain("og:image");
    expect(await (await getCached("/artworks/900000001")).text()).toContain("og:image");
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`, `${AJAX}/900000001`]);
  });

  test("上流の失敗した画像は保存しない", async () => {
    routes[`https://i.pximg.net/${IMG_PATH}`] = () => new Response("", { status: 403 });
    expect((await getCached(`/img/${IMG_PATH}`)).status).toBe(502);
    expect(store.has(`https://pixiv-embed.test/img/${IMG_PATH}`)).toBe(false);
  });
});

test("ほかの path は 404", async () => {
  expect((await get("/users/1")).status).toBe(404);
  expect((await get("/")).status).toBe(200);
});

async function warnings(path: string): Promise<string[]> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await get(path);
    return warn.mock.calls.map((args) => args.map(String).join(" "));
  } finally {
    warn.mockRestore();
  }
}

describe("取得の失敗のログ", () => {
  test("pixiv の前段が弾いた HTML の 403 は、状態と Content-Type と cf-mitigated をログに出す", async () => {
    routes[`${AJAX}/900000003`] = () =>
      new Response("<!DOCTYPE html><title>Just a moment...</title>", {
        status: 403,
        headers: { "Content-Type": "text/html; charset=UTF-8", "cf-mitigated": "challenge" },
      });
    expect(await warnings("/artworks/900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 応答が JSON でない (HTTP 403、Content-Type: text/html; charset=UTF-8、cf-mitigated: challenge、cf-error-type: なし)",
    ]);
  });

  test("pixiv のエラーの本文はログに出さず、状態だけを出す", async () => {
    const lines = await warnings("/artworks/404");
    expect(lines).toEqual([
      "pixiv の illust/404 を取れない: エラーの応答 (HTTP 404、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし、pixiv の形)",
    ]);
  });

  test("Cloudflare が JSON で返した拒否は error_code をログに出す", async () => {
    routes[`${AJAX}/900000003`] = () =>
      new Response(JSON.stringify({ error_code: 1010, error_name: "browser_signature_banned" }), {
        status: 403,
        headers: { "Content-Type": "application/json; charset=utf-8", "cf-error-type": "1010" },
      });
    expect(await warnings("/artworks/900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: エラーの応答 (HTTP 403、Content-Type: application/json; charset=utf-8、cf-mitigated: なし、cf-error-type: 1010、pixiv の形でない、error_code: 1010)",
    ]);
  });

  test("pixiv の形でない JSON の 404 は、作品が無いときと別の警告になる", async () => {
    routes[`${AJAX}/900000003`] = () => json({ message: "Access denied" }, 404);
    expect(await warnings("/artworks/900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: エラーの応答 (HTTP 404、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし、pixiv の形でない)",
    ]);
  });

  test("200 でも error が true ならエラーの応答として記録する", async () => {
    routes[`${AJAX}/900000003`] = () => json({ error: true, message: "x", body: [] });
    expect(await warnings("/artworks/900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: エラーの応答 (HTTP 200、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし、pixiv の形)",
    ]);
  });

  test("本文を読めないときと、JSON の形が違うときを分けてログに出す", async () => {
    routes[`${AJAX}/900000003`] = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("broken"));
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    expect(await warnings("/artworks/900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 応答の本文を読めない (HTTP 200、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし)",
    ]);
    routes[`${AJAX}/900000003`] = () => json(null);
    expect(await warnings("/artworks/900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 応答の形が違う (HTTP 200、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし)",
    ]);
    routes[`${AJAX}/900000003`] = () => json({ error: false });
    expect(await warnings("/artworks/900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 作品情報の形が違う (HTTP 200、Content-Type: application/json、cf-mitigated: なし、cf-error-type: なし)",
    ]);
  });

  test("接続の例外は、例外の種類だけをログに出す", async () => {
    routes[`${AJAX}/900000003`] = () => {
      throw new TypeError("secret detail");
    };
    expect(await warnings("/artworks/900000003")).toEqual([
      "pixiv の illust/900000003 を取れない: 接続できない (TypeError)",
    ]);
  });

  test("ヘッダの値は許す文字だけを 60 文字まで出す", async () => {
    routes[`${AJAX}/900000003`] = () =>
      new Response("x", {
        status: 403,
        headers: { "Content-Type": `text/html<script>${"a".repeat(80)}` },
      });
    // 「text/htmlscript」の 15 文字と a の 45 文字で 60 文字になる。
    expect(await warnings("/artworks/900000003")).toEqual([
      `pixiv の illust/900000003 を取れない: 応答が JSON でない (HTTP 403、Content-Type: text/htmlscript${"a".repeat(45)}、cf-mitigated: なし、cf-error-type: なし)`,
    ]);
  });
});
