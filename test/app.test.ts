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
let routes: Record<string, (init?: RequestInit) => Response | Promise<Response>> = {};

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
    return route ? route(init) : new Response("not found", { status: 404 });
  };
  // bun の fetch の型は preconnect を持つので、何もしないものを足す。
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fake, { preconnect: () => {} }),
  );
});

afterEach(() => {
  fetchSpy?.mockRestore();
});

function get(
  path: string,
  ua: string | null = DISCORD_UA,
  env: { PIXIV_COOKIES?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = ua === null ? {} : { "User-Agent": ua };
  return Promise.resolve(app.request(`https://pixiv-embed.test${path}`, { headers }, env));
}

const cookieOf = (i: number) => new Headers(calls[i]?.init?.headers).get("Cookie");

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
    expect(html).toContain('<script id="discord:component-embed" type="application/json">');
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`]);
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("Referer")).toBe("https://www.pixiv.net/");
    expect(headers.get("User-Agent")).toContain("pixiv-embed/0.1");
    expect(headers.get("Cookie")).toBeNull();
    expect(calls[0]?.init?.redirect).toBe("manual");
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

  test("R-18 作品も画像とページの一覧を出し、説明の先頭に R-18 と書く", async () => {
    routes[`${AJAX}/900000003`] = () =>
      json({ ...tallIllust, body: { ...tallIllust.body, xRestrict: 1 } });
    const html = await (await get("/artworks/900000003")).text();
    expect(html.match(/property="og:image"/g)).toHaveLength(2);
    expect(html).toContain('content="R-18 · 全 2 枚');
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`]);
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
  test("許す path は、作品情報を取らず、リダイレクトに従わずに i.pximg.net から取って返す", async () => {
    const res = await get(`/img/${IMG_PATH}`, null, { PIXIV_COOKIES: "session1" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    expect(urls()).toEqual([`https://i.pximg.net/${IMG_PATH}`]);
    const init = calls[0]?.init;
    expect(new Headers(init?.headers).get("Referer")).toBe("https://www.pixiv.net/");
    expect(cookieOf(0)).toBeNull();
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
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
  let putKeys: string[];
  let pending: Promise<unknown>[];
  let matchError = false;

  const ctx: ExecutionContext = {
    waitUntil: (promise: Promise<unknown>) => {
      pending.push(promise);
    },
    passThroughOnException: () => {},
    props: {},
  };

  async function getCached(path: string, env: { PIXIV_COOKIES?: string } = {}): Promise<Response> {
    const res = await app.request(
      `https://pixiv-embed.test${path}`,
      { headers: { "User-Agent": DISCORD_UA } },
      env,
      ctx,
    );
    await Promise.all(pending);
    return res;
  }

  beforeEach(() => {
    store = new Map();
    putKeys = [];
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
            putKeys.push(key);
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

  test("画像の URL が欠けたままの作品情報とページの一覧は保存せず、HTML もキャッシュさせない", async () => {
    routes[`${AJAX}/900000003`] = r18Missing;
    routes[`${AJAX}/900000003/pages`] = () =>
      json({ ...tallPages, body: tallPages.body.map((p) => ({ ...p, urls: { regular: null } })) });
    const res = await getCached("/artworks/900000003", { PIXIV_COOKIES: "session1" });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.text()).toContain('content="R-18 · 全 2 枚');
    expect([...store.keys()]).toEqual([]);
    expect(putKeys).toEqual([]);
  });

  test("締め切りまでに画像の URL が取れなければ、取れた作品情報を保存せず、締め切りの後は取らない", async () => {
    // 1 回目の取得は画像の URL を返さず、2 回目からは締め切りまで応答しない。どのアカウントから始まっても同じになる。
    let count = 0;
    routes[`${AJAX}/900000003`] = (init) => {
      count += 1;
      if (count === 1) return r18Missing();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("", "TimeoutError")));
      });
    };
    routes[`${AJAX}/900000003/pages`] = () => new Response("", { status: 503 });
    const log = captureWarn();
    let res: Response;
    try {
      res = await getCached("/artworks/900000003", { PIXIV_COOKIES: "a,b" });
    } finally {
      log.restore();
    }
    const illustCalls = calls.filter((c) => c.url === `${AJAX}/900000003`);
    expect(illustCalls).toHaveLength(2);
    expect(illustCalls[0]?.init?.signal).toBe(illustCalls[1]?.init?.signal);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.text()).toContain('content="R-18');
    expect(putKeys).toEqual([]);
  }, 10_000);

  test("作品のページ数より短いページの一覧は、取り直しても揃わなければ保存しない", async () => {
    routes[`${AJAX}/900000003/pages`] = () =>
      json({ ...tallPages, body: tallPages.body.slice(0, 1) });
    const log = captureWarn();
    let res: Response;
    try {
      res = await getCached("/artworks/900000003/2", { PIXIV_COOKIES: "a" });
    } finally {
      log.restore();
    }
    expect(calls.filter((c) => c.url === `${AJAX}/900000003/pages`)).toHaveLength(2);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(putKeys).toEqual(["https://ajax-cache.pixiv-embed.internal/illust/900000003"]);
  });

  test("保存したページの一覧が今の作品のページ数に足りなければ、HTML をキャッシュさせない", async () => {
    const [first] = tallPages.body;
    store.set(
      "https://ajax-cache.pixiv-embed.internal/illust/900000003/pages",
      new Response(
        JSON.stringify([{ urls: first?.urls, width: first?.width, height: first?.height }]),
      ),
    );
    const res = await getCached("/artworks/900000003");
    expect(urls()).toEqual([`${AJAX}/900000003`]);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  test("公開範囲が全体公開でない作品の情報は保存しない", async () => {
    routes[`${AJAX}/900000003`] = () =>
      json({ ...tallIllust, body: { ...tallIllust.body, restrict: 1 } });
    const html = await (await getCached("/artworks/900000003")).text();
    expect(html).toContain("作品情報を取得できなかった");
    expect(putKeys).toEqual([]);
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
    expect(second.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(second.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(JPEG);
    expect(urls()).toEqual([]);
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

const r18Missing = () =>
  json({ ...tallIllust, body: { ...tallIllust.body, xRestrict: 1, urls: { regular: null } } });

const r18 = () => json({ ...tallIllust, body: { ...tallIllust.body, xRestrict: 1 } });

// 1 枚の R-18 作品。Cookie が good のときだけ画像の URL を返し、ほかでは空文字を返す (null の場合は r18Missing で試す)。
const SINGLE_IMG = "img-master/img/2026/12/08/02/13/07/900000003_master1200.jpg";
function singleR18ByCookie(init?: RequestInit): Response {
  const good = new Headers(init?.headers).get("Cookie") === "PHPSESSID=good";
  const regular = good ? `https://i.pximg.net/${SINGLE_IMG}` : "";
  return json({
    ...tallIllust,
    body: { ...tallIllust.body, xRestrict: 1, pageCount: 1, urls: { regular } },
  });
}

// console.warn に出た行を集める。mockRestore は記録も消すので、戻す前に写しておく。
function captureWarn(): { lines: () => string[]; restore: () => void } {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let saved: string[] | null = null;
  const read = () => warn.mock.calls.map((args) => args.join(" "));
  return {
    lines: () => saved ?? read(),
    restore: () => {
      saved = read();
      warn.mockRestore();
    },
  };
}

describe("pixiv のアカウントの Cookie", () => {
  test("PIXIV_COOKIES のアカウントの PHPSESSID を付けて取り、値を HTML に出さない", async () => {
    const html = await (
      await get("/artworks/900000003", DISCORD_UA, { PIXIV_COOKIES: "session1" })
    ).text();
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003/pages`]);
    expect(cookieOf(0)).toBe("PHPSESSID=session1");
    expect(cookieOf(1)).toBe("PHPSESSID=session1");
    expect(html).toContain('<meta property="og:title" content="縦に長い 2 枚の見本">');
    expect(html).not.toContain("session1");
  });

  test("要求ごとに最初に使うアカウントをずらし、取れたらほかのアカウントは使わない", async () => {
    const env = { PIXIV_COOKIES: "session1\nsession2" };
    await get("/artworks/900000001", DISCORD_UA, env);
    expect(calls).toHaveLength(1);
    await get("/artworks/900000001", DISCORD_UA, env);
    expect(calls).toHaveLength(2);
    expect(new Set([cookieOf(0), cookieOf(1)])).toEqual(
      new Set(["PHPSESSID=session1", "PHPSESSID=session2"]),
    );
  });

  test("作品情報とページの一覧は、それぞれ要求ごとに始まりのアカウントをずらす", async () => {
    const env = { PIXIV_COOKIES: "session1,session2" };
    await get("/artworks/900000003", DISCORD_UA, env);
    await get("/artworks/900000003", DISCORD_UA, env);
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
    routes[`${AJAX}/900000003`] = r18;
    // session2 は 2 ページ目まで揃い、ページ数を超えた 3 項目目だけが欠ける。session1 とログインなしは 2 ページ目が欠ける。
    routes[`${AJAX}/900000003/pages`] = (init) => {
      const extra = new Headers(init?.headers).get("Cookie") === "PHPSESSID=session2";
      const [first, second] = tallPages.body;
      const body = extra
        ? [first, second, { ...second, urls: { regular: null } }]
        : [first, { ...second, urls: { regular: null } }];
      return json({ ...tallPages, body });
    };
    const log = captureWarn();
    let res: Response;
    try {
      res = await get("/artworks/900000003", DISCORD_UA, { PIXIV_COOKIES: "session1,session2" });
    } finally {
      log.restore();
    }
    const html = await res.text();
    expect(html).toContain("900000003_p1_master1200");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
  });

  test("どのアカウントでも揃わなければ、欠けの最も少ない応答を使う", async () => {
    routes[`${AJAX}/900000003`] = r18;
    // session2 だけが 2 ページ目の URL を返す。1 ページ目はどの応答にも無く、表紙で補う。
    routes[`${AJAX}/900000003/pages`] = (init) => {
      const better = new Headers(init?.headers).get("Cookie") === "PHPSESSID=session2";
      const body = tallPages.body.map((p, i) =>
        better && i === 1 ? p : { ...p, urls: { regular: null } },
      );
      return json({ ...tallPages, body });
    };
    const log = captureWarn();
    try {
      // 始まりのアカウントは要求ごとに入れ替わるので、2 回で session2 が先の順と後の順の両方を通る。
      for (let i = 0; i < 2; i++) {
        const html = await (
          await get("/artworks/900000003", DISCORD_UA, { PIXIV_COOKIES: "session1,session2" })
        ).text();
        expect(html.match(/property="og:image"/g)).toHaveLength(2);
        expect(html).toContain("900000003_p0_master1200");
        expect(html).toContain("900000003_p1_master1200");
      }
    } finally {
      log.restore();
    }
    // 1 回の要求でページの一覧を 3 回 (アカウント 2 つとログインなし) 取るので、各回の最初は 0 番目と 3 番目。
    const pageCookies = calls.flatMap((c, i) =>
      c.url === `${AJAX}/900000003/pages` ? [cookieOf(i)] : [],
    );
    expect(pageCookies).toHaveLength(6);
    expect([pageCookies[0], pageCookies[3]].map(String).toSorted()).toEqual([
      "PHPSESSID=session1",
      "PHPSESSID=session2",
    ]);
  });

  test("403 のアカウントは飛ばして次のアカウントで取り、最後はログインせずに取る", async () => {
    routes[`${AJAX}/900000001`] = () => json({ error: true, message: "x", body: [] }, 403);
    const log = captureWarn();
    try {
      await get("/artworks/900000001", DISCORD_UA, { PIXIV_COOKIES: "session1,session2" });
    } finally {
      log.restore();
    }
    expect(urls()).toEqual([`${AJAX}/900000001`, `${AJAX}/900000001`, `${AJAX}/900000001`]);
    expect(new Set([cookieOf(0), cookieOf(1)])).toEqual(
      new Set(["PHPSESSID=session1", "PHPSESSID=session2"]),
    );
    expect(cookieOf(2)).toBeNull();
  });

  test("画像の URL が無ければ次のアカウントで取り直し、取り直した応答の画像を出す", async () => {
    routes[`${AJAX}/900000003`] = singleR18ByCookie;
    const env = { PIXIV_COOKIES: "bad,good" };
    const log = captureWarn();
    let htmls: string[];
    try {
      // 始まりのアカウントは要求ごとに入れ替わるので、2 回のうち 1 回は bad から始まって取り直す。
      htmls = [
        await (await get("/artworks/900000003", DISCORD_UA, env)).text(),
        await (await get("/artworks/900000003", DISCORD_UA, env)).text(),
      ];
    } finally {
      log.restore();
    }
    expect(urls()).toEqual([`${AJAX}/900000003`, `${AJAX}/900000003`, `${AJAX}/900000003`]);
    expect(calls.map((_, i) => cookieOf(i))).toContain("PHPSESSID=bad");
    for (const html of htmls) {
      expect(html).toContain(`content="https://pixiv-embed.test/img/${SINGLE_IMG}"`);
    }
    expect(log.lines()).toEqual([
      "pixiv のアカウント 1 で illust/900000003 を取れない: 画像の URL が無い",
    ]);
  });

  test("一部のページだけ URL の無い一覧は取り直し、指定したページの画像を出す", async () => {
    routes[`${AJAX}/900000003`] = r18;
    // good の Cookie のときだけ 2 ページ目の URL を返す。ほかの応答では 2 ページ目が欠ける。
    routes[`${AJAX}/900000003/pages`] = (init) => {
      const good = new Headers(init?.headers).get("Cookie") === "PHPSESSID=good";
      const body = tallPages.body.map((p, i) =>
        good || i === 0 ? p : { ...p, urls: { regular: null } },
      );
      return json({ ...tallPages, body });
    };
    const log = captureWarn();
    try {
      // 始まりのアカウントは要求ごとに入れ替わるので、2 回のうち 1 回は bad から始まって取り直す。
      for (let i = 0; i < 2; i++) {
        const html = await (
          await get("/artworks/900000003/2", DISCORD_UA, { PIXIV_COOKIES: "bad,good" })
        ).text();
        expect(html.match(/property="og:image"/g)).toHaveLength(1);
        expect(html).toContain("900000003_p1_master1200");
      }
    } finally {
      log.restore();
    }
    const pageCookies = calls.flatMap((c, i) =>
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

  test("どのアカウントでも画像の URL が無ければ、画像の無い埋め込みを出す", async () => {
    routes[`${AJAX}/900000003`] = r18Missing;
    routes[`${AJAX}/900000003/pages`] = () => json({ error: true, message: "x", body: [] }, 403);
    const log = captureWarn();
    let res: Response;
    try {
      res = await get("/artworks/900000003", DISCORD_UA, { PIXIV_COOKIES: "session1" });
    } finally {
      log.restore();
    }
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const html = await res.text();
    expect(html).not.toContain("og:image");
    expect(html).toContain('content="R-18 · 全 2 枚');
  });

  test("取れない作品はすべてのアカウントとログインなしで試してから諦め、ログには順番と状態だけを出す", async () => {
    routes[`${AJAX}/404`] = () =>
      json({ error: true, message: "PHPSESSID=session1 session2", body: [] }, 404);
    const log = captureWarn();
    let html: string;
    try {
      html = await (
        await get("/artworks/404", DISCORD_UA, { PIXIV_COOKIES: "session1,session2" })
      ).text();
    } finally {
      log.restore();
    }
    expect(urls()).toEqual([`${AJAX}/404`, `${AJAX}/404`, `${AJAX}/404`]);
    expect(html).toContain("作品情報を取得できなかった");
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
    routes[`${AJAX}/900000001`] = route;
    const log = captureWarn();
    try {
      await get("/artworks/900000001", DISCORD_UA, { PIXIV_COOKIES: "session1" });
    } finally {
      log.restore();
    }
    // アカウント 1 とログインなしの 2 回分を出し、どちらにも Cookie の値を含めない。
    expect(log.lines()).toHaveLength(2);
    expect(log.lines()[0]).toMatch(/^pixiv の illust\/900000001 を取れない \(アカウント 1\): /);
    expect(log.lines().some((line) => line.includes("session1"))).toBe(false);
  });

  test("リダイレクトには従わず、次のアカウントで取る", async () => {
    // 最初に使った Cookie にはリダイレクトを返し、別の Cookie のときだけ作品情報を返す。
    let firstCookie: string | null | undefined;
    routes[`${AJAX}/900000001`] = (init) => {
      const cookie = new Headers(init?.headers).get("Cookie");
      if (firstCookie === undefined) firstCookie = cookie;
      if (cookie !== firstCookie) return json(ugoiraIllust);
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });
    };
    const log = captureWarn();
    let html: string;
    try {
      html = await (
        await get("/artworks/900000001", DISCORD_UA, { PIXIV_COOKIES: "session1,session2" })
      ).text();
    } finally {
      log.restore();
    }
    expect(urls()).toEqual([`${AJAX}/900000001`, `${AJAX}/900000001`]);
    expect(calls.every((c) => c.init?.redirect === "manual")).toBe(true);
    expect(html).toContain("og:image");
    expect(log.lines()).toHaveLength(1);
    expect(log.lines()[0]).toMatch(
      /^pixiv の illust\/900000001 を取れない \(アカウント [12]\): 応答が JSON でない \(HTTP 302、/,
    );
  });

  test("header を壊す値は使わず、残りの値を PIXIV_COOKIES での順番のまま使う", async () => {
    routes[`${AJAX}/900000001`] = () => json({ error: true, message: "x", body: [] }, 403);
    const log = captureWarn();
    try {
      await get("/artworks/900000001", DISCORD_UA, { PIXIV_COOKIES: "bad;value\r\nX: y,good" });
    } finally {
      log.restore();
    }
    expect(calls.map((_, i) => cookieOf(i))).toEqual(["PHPSESSID=good", null]);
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

describe("公開範囲", () => {
  test("全体公開でない作品は、取れても出さない", async () => {
    routes[`${AJAX}/900000003`] = () =>
      json({ ...tallIllust, body: { ...tallIllust.body, restrict: 1 } });
    const html = await (
      await get("/artworks/900000003", DISCORD_UA, { PIXIV_COOKIES: "s" })
    ).text();
    expect(html).toContain("作品情報を取得できなかった");
    expect(html).not.toContain("縦に長い");
    expect((await get("/oembed?id=900000003")).status).toBe(404);
  });
});
