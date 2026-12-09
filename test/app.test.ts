import type { Mock } from "bun:test";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import app from "../src/index";
import ugoiraIllust from "./fixtures/illust-152932082.json";
import tallIllust from "./fixtures/illust-152973883.json";
import tallPages from "./fixtures/pages-152973883.json";

const DISCORD_UA = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
const IMG_PATH = "img-master/img/2026/12/08/02/13/07/152973883_p0_master1200.jpg";

// pixiv への取得を置き換える。URL ごとの応答を返し、呼ばれた URL とヘッダを記録する。
let fetchSpy: Mock<typeof fetch> | undefined;
let calls: { url: string; headers: Headers }[] = [];
let routes: Record<string, () => Response> = {};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  calls = [];
  routes = {
    "https://www.pixiv.net/ajax/illust/152973883": () => json(tallIllust),
    "https://www.pixiv.net/ajax/illust/152973883/pages": () => json(tallPages),
    "https://www.pixiv.net/ajax/illust/152932082": () => json(ugoiraIllust),
    "https://www.pixiv.net/ajax/illust/404": () =>
      json(
        { error: true, message: "該当作品は削除されたか、存在しない作品IDです。", body: [] },
        404,
      ),
    [`https://i.pximg.net/${IMG_PATH}`]: () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        headers: { "Content-Type": "image/jpeg" },
      }),
  };
  const fake = async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, headers: new Headers(init?.headers) });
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

describe("作品ページ", () => {
  test("人のブラウザは pixiv の作品へ 302 し、pixiv を呼ばない", async () => {
    for (const path of [
      "/artworks/152973883",
      "/en/artworks/152973883",
      "/artworks/152973883/2",
      "/member_illust.php?mode=medium&illust_id=152973883",
    ]) {
      const res = await get(path, BROWSER_UA);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("https://www.pixiv.net/artworks/152973883");
    }
    expect(calls).toEqual([]);
  });

  test("Discordbot には複数の og:image を持つ HTML を返す", async () => {
    const res = await get("/artworks/152973883");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toStartWith("text/html");
    const html = await res.text();
    expect(html.match(/property="og:image"/g)).toHaveLength(2);
    expect(html).toContain(`content="https://pixiv-embed.test/img/${IMG_PATH}"`);
    expect(html).toContain('href="https://pixiv-embed.test/oembed?id=152973883"');
    expect(calls.map((c) => c.url)).toEqual([
      "https://www.pixiv.net/ajax/illust/152973883",
      "https://www.pixiv.net/ajax/illust/152973883/pages",
    ]);
    expect(calls[0]?.headers.get("Referer")).toBe("https://www.pixiv.net/");
    expect(calls[0]?.headers.get("User-Agent")).toContain("pixiv-embed");
  });

  test("言語付きの path、ページ指定、旧形式の URL も扱う", async () => {
    const lang = await (await get("/en/artworks/152973883")).text();
    expect(lang.match(/property="og:image"/g)).toHaveLength(2);
    const page = await (await get("/artworks/152973883/2")).text();
    expect(page.match(/property="og:image"/g)).toHaveLength(1);
    expect(page).toContain("152973883_p1_master1200");
    const legacy = await (await get("/member_illust.php?mode=medium&illust_id=152973883")).text();
    expect(legacy).toContain("og:image");
  });

  test("1 枚の作品はページの一覧を取りに行かない", async () => {
    const res = await get("/artworks/152932082");
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual(["https://www.pixiv.net/ajax/illust/152932082"]);
  });

  test("R-18 作品は画像を出さず、ページの一覧も取りに行かない", async () => {
    routes["https://www.pixiv.net/ajax/illust/152973883"] = () =>
      json({ ...tallIllust, body: { ...tallIllust.body, xRestrict: 1 } });
    const html = await (await get("/artworks/152973883")).text();
    expect(html).not.toContain("og:image");
    expect(html).toContain("R-18 作品のため画像は表示しない");
    expect(calls.map((c) => c.url)).toEqual(["https://www.pixiv.net/ajax/illust/152973883"]);
  });

  test("取得できない作品は理由と元の作品へのリンクを 200 で返す", async () => {
    const res = await get("/artworks/404");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("作品情報を取得できなかった");
    expect(html).toContain('content="https://www.pixiv.net/artworks/404"');
  });

  test("ページの一覧の取得に失敗しても 1 枚目で埋め込みを返す", async () => {
    routes["https://www.pixiv.net/ajax/illust/152973883/pages"] = () =>
      new Response("oops", { status: 500 });
    const html = await (await get("/artworks/152973883")).text();
    expect(html.match(/property="og:image"/g)).toHaveLength(1);
  });

  test("数字でない ID や不正なページは 404 で、pixiv を呼ばない", async () => {
    for (const path of [
      "/artworks/abc",
      "/artworks/0123",
      "/artworks/152973883/0",
      "/artworks/152973883/x",
      "/member_illust.php",
      "/member_illust.php?illust_id=../1",
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    expect(calls).toEqual([]);
  });
});

describe("oEmbed", () => {
  test("作者名と作者ページを JSON で返す", async () => {
    const res = await get("/oembed?id=152973883");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      author_name: "幸永",
      author_url: "https://www.pixiv.net/users/743604",
      provider_name: "pixiv",
    });
  });

  test("不正な ID は 400、取得できない作品は 404", async () => {
    expect((await get("/oembed?id=x")).status).toBe(400);
    expect((await get("/oembed")).status).toBe(400);
    expect((await get("/oembed?id=404")).status).toBe(404);
  });
});

describe("画像の代理取得", () => {
  test("許す path は Referer 付きで i.pximg.net から取り、長いキャッシュを付けて返す", async () => {
    const res = await get(`/img/${IMG_PATH}`, null);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff]));
    expect(calls[0]?.url).toBe(`https://i.pximg.net/${IMG_PATH}`);
    expect(calls[0]?.headers.get("Referer")).toBe("https://www.pixiv.net/");
  });

  test("許さない path は 404 で、i.pximg.net を呼ばない", async () => {
    for (const path of [
      "/img/img-original/img/2026/12/08/02/13/07/152973883_p0.jpg",
      "/img/c/540x540_70/img-master/img/2026/12/08/02/13/07/152973883_p0_master1200.jpg",
      "/img/https://evil.example/x.jpg",
      "/img/img-master/img/2026/12/08/02/13/07/..%2F152973883_p0_master1200.jpg",
      "/img/",
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    expect(calls).toEqual([]);
  });

  test("上流が 404 なら 404、それ以外の失敗や画像でない応答は 502", async () => {
    const missing = "img-master/img/2026/12/08/02/13/07/1_p0_master1200.jpg";
    expect((await get(`/img/${missing}`)).status).toBe(404);
    routes[`https://i.pximg.net/${IMG_PATH}`] = () =>
      new Response("<html>", { headers: { "Content-Type": "text/html" } });
    expect((await get(`/img/${IMG_PATH}`)).status).toBe(502);
    routes[`https://i.pximg.net/${IMG_PATH}`] = () => new Response("", { status: 403 });
    expect((await get(`/img/${IMG_PATH}`)).status).toBe(502);
  });
});

test("ほかの path は 404", async () => {
  expect((await get("/users/1")).status).toBe(404);
  expect((await get("/")).status).toBe(200);
});
