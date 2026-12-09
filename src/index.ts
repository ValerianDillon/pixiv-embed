import type { Context } from "hono";
import { Hono } from "hono";

import type { WaitUntil } from "./cache";
import { cachedAjax, edgeCache } from "./cache";
import { isCrawler } from "./crawler";
import type { Embed } from "./embed";
import { buildEmbed, buildOembed, buildUnavailableEmbed, renderHtml } from "./embed";
import type { PageBody } from "./pixiv";
import { fetchIllust, fetchPages, isIllustId, PIXIV_ORIGIN, UPSTREAM_HEADERS } from "./pixiv";
import { isAllowedPximgPath, PROXY_PREFIX, PXIMG_ORIGIN } from "./proxy";

// 作品情報は変わりにくいが、削除や非公開への切り替えに追従できるよう短めにする。
const AJAX_TTL_SECONDS = 600;
// 同じ URL の master1200 の画像は差し替えられないので長く保存する。
const IMAGE_TTL_SECONDS = 86_400;

const app = new Hono();

// bun test の app.request() には ExecutionContext がないので、そのときは待ってから返す。
function waitUntilOf(c: Context): WaitUntil {
  try {
    const ctx = c.executionCtx;
    return (promise) => ctx.waitUntil(promise);
  } catch {
    return (promise) => {
      promise.catch(() => {});
    };
  }
}

async function loadEmbed(c: Context, id: string, page: number | null): Promise<Embed | null> {
  const waitUntil = waitUntilOf(c);
  const illust = await cachedAjax(
    `illust/${id}`,
    AJAX_TTL_SECONDS,
    () => fetchIllust(id),
    waitUntil,
  );
  if (!illust.ok) return null;
  let pages: PageBody[] | null = null;
  // R-18 と R-18G は画像を出さないので、ページの一覧も取りに行かない。
  if (illust.body.pageCount > 1 && illust.body.xRestrict === 0) {
    const result = await cachedAjax(
      `illust/${id}/pages`,
      AJAX_TTL_SECONDS,
      () => fetchPages(id),
      waitUntil,
    );
    // ページの一覧が取れなくても 1 枚目だけで埋め込みは作れる。
    pages = result.ok ? result.body : null;
  }
  return buildEmbed(illust.body, pages, page);
}

async function artwork(c: Context, id: string | undefined, pageParam: string | undefined) {
  if (id === undefined || !isIllustId(id)) return c.notFound();
  let page: number | null = null;
  if (pageParam !== undefined) {
    if (!/^[1-9]\d{0,3}$/.test(pageParam)) return c.notFound();
    page = Number(pageParam);
  }
  if (!isCrawler(c.req.header("User-Agent"))) {
    return c.redirect(`${PIXIV_ORIGIN}/artworks/${id}`, 302);
  }
  const embed = (await loadEmbed(c, id, page)) ?? buildUnavailableEmbed(id);
  c.header("Cache-Control", "public, max-age=300");
  return c.html(renderHtml(embed, new URL(c.req.url).origin));
}

app.get("/", (c) =>
  c.text(
    "pixiv の作品 URL の pixiv.net をこのサービスのドメインに差し替えると、Discord に全体が見える埋め込みを出す。\n",
  ),
);

app.get("/artworks/:id", (c) => artwork(c, c.req.param("id"), undefined));
app.get("/artworks/:id/:page", (c) => artwork(c, c.req.param("id"), c.req.param("page")));
app.get("/:lang{[a-z]{2}(?:-[a-z]{2,4})?}/artworks/:id", (c) =>
  artwork(c, c.req.param("id"), undefined),
);
app.get("/:lang{[a-z]{2}(?:-[a-z]{2,4})?}/artworks/:id/:page", (c) =>
  artwork(c, c.req.param("id"), c.req.param("page")),
);
// 旧形式の URL (member_illust.php?mode=medium&illust_id=<id>)。
app.get("/member_illust.php", (c) => artwork(c, c.req.query("illust_id"), undefined));

app.get("/oembed", async (c) => {
  const id = c.req.query("id");
  if (id === undefined || !isIllustId(id)) return c.json({ error: "invalid id" }, 400);
  const embed = await loadEmbed(c, id, null);
  if (embed === null) return c.json({ error: "not found" }, 404);
  c.header("Cache-Control", "public, max-age=300");
  return c.json(buildOembed(embed));
});

app.get(`${PROXY_PREFIX}*`, async (c) => {
  const path = c.req.path.slice(PROXY_PREFIX.length);
  if (!isAllowedPximgPath(path)) return c.notFound();

  const cache = edgeCache();
  const cacheKey = `${new URL(c.req.url).origin}${PROXY_PREFIX}${path}`;
  const hit = await cache?.match(cacheKey);
  if (hit !== undefined) return hit;

  const upstream = await fetch(`${PXIMG_ORIGIN}/${path}`, { headers: UPSTREAM_HEADERS });
  const contentType = upstream.headers.get("Content-Type") ?? "";
  if (upstream.status !== 200 || !contentType.startsWith("image/") || upstream.body === null) {
    await upstream.body?.cancel();
    return upstream.status === 404 ? c.notFound() : c.text("Bad Gateway", 502);
  }
  const init = {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": `public, max-age=${IMAGE_TTL_SECONDS}`,
    },
  };
  if (cache === undefined) return new Response(upstream.body, init);
  // Response.clone() の戻り値の型が bun の型定義では Workers の Response と合わないので、本文を tee で分ける。
  const [forClient, forCache] = upstream.body.tee();
  waitUntilOf(c)(cache.put(cacheKey, new Response(forCache, init)));
  return new Response(forClient, init);
});

app.notFound((c) => c.text("Not Found", 404));

export default app;
