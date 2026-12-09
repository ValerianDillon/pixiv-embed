import type { Context } from "hono";
import { Hono } from "hono";

import type { WaitUntil } from "./cache";
import { cachedAjax, edgeCache, matchOrMiss } from "./cache";
import { isCrawler } from "./crawler";
import type { Embed } from "./embed";
import { buildEmbed, buildOembed, buildUnavailableEmbed, isAllAges, renderHtml } from "./embed";
import type { IllustBody, PageBody } from "./pixiv";
import {
  fetchIllust,
  fetchPages,
  isIllustId,
  parseIllustFor,
  parsePages,
  PIXIV_ORIGIN,
  UPSTREAM_HEADERS,
} from "./pixiv";
import { ALLOWED_IMAGE_TYPES, illustIdFromPath, PROXY_PREFIX, PXIMG_ORIGIN } from "./proxy";

// 作品情報は変わりにくいが、削除や非公開への切り替えに追従できるよう短めにする。
const AJAX_TTL_SECONDS = 600;
// 同じ URL の master1200 の画像は差し替えられないので、Worker の Cache API には長く保存する。
const IMAGE_TTL_SECONDS = 86_400;
// ブラウザや途中の HTTP のキャッシュは Worker を通らずに使い回すので、作品が後から年齢制限ありに変わっても
// 古い画像が出続けないよう、作品情報の保存と同じ長さにとどめる。
const IMAGE_CLIENT_TTL_SECONDS = 600;
// 画像の取得は Discord のメディアプロキシが埋め込みの HTML とは別に行うので、作品情報より長く待つ。
const IMAGE_TIMEOUT_MS = 8_000;

const app = new Hono();

// bun test の app.request() に ExecutionContext を渡さないときは、待たずに捨て、失敗だけを握りつぶす。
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

async function loadIllust(c: Context, id: string): Promise<IllustBody | null> {
  const result = await cachedAjax(
    `illust/${id}`,
    AJAX_TTL_SECONDS,
    () => fetchIllust(id),
    parseIllustFor(id),
    waitUntilOf(c),
  );
  return result.ok ? result.body : null;
}

// complete は、取りに行った情報がすべて取れたかを表す。取れなかった分を補った埋め込みは、HTTP のキャッシュに残さない。
async function loadEmbed(
  c: Context,
  id: string,
  page: number | null,
): Promise<{ embed: Embed; complete: boolean }> {
  const illust = await loadIllust(c, id);
  if (illust === null) return { embed: buildUnavailableEmbed(id), complete: false };
  let pages: PageBody[] | null = null;
  let complete = true;
  // 全年齢でない作品は画像を出さないので、ページの一覧も取りに行かない。
  if (illust.pageCount > 1 && isAllAges(illust)) {
    const result = await cachedAjax(
      `illust/${id}/pages`,
      AJAX_TTL_SECONDS,
      () => fetchPages(id),
      parsePages,
      waitUntilOf(c),
    );
    // ページの一覧が取れなくても 1 枚目だけで埋め込みは作れる。
    pages = result.ok ? result.body : null;
    complete = result.ok;
  }
  return { embed: buildEmbed(illust, pages, page), complete };
}

async function artwork(c: Context, id: string | undefined, pageParam: string | undefined) {
  if (id === undefined || !isIllustId(id)) return c.notFound();
  let page: number | null = null;
  if (pageParam !== undefined) {
    if (!/^[1-9]\d{0,3}$/.test(pageParam)) return c.notFound();
    page = Number(pageParam);
  }
  // 同じ URL でもクローラと人で応答が違うので、HTTP のキャッシュが取り違えないよう明示する。
  c.header("Vary", "User-Agent");
  if (!isCrawler(c.req.header("User-Agent"))) {
    return c.redirect(`${PIXIV_ORIGIN}/artworks/${id}`, 302);
  }
  const { embed, complete } = await loadEmbed(c, id, page);
  c.header("Cache-Control", complete ? "public, max-age=300" : "no-store");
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
  const illust = await loadIllust(c, id);
  if (illust === null) return c.json({ error: "not found" }, 404);
  c.header("Cache-Control", "public, max-age=300");
  return c.json(buildOembed(illust));
});

function clientInit(contentType: string): ResponseInit {
  return {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": `public, max-age=${IMAGE_CLIENT_TTL_SECONDS}`,
    },
  };
}

app.get(`${PROXY_PREFIX}*`, async (c) => {
  const path = c.req.path.slice(PROXY_PREFIX.length);
  const id = illustIdFromPath(path);
  if (id === null) return c.notFound();
  // path を知っていれば年齢制限のある作品の画像も取れてしまうので、作品が全年齢であることを毎回確認する。
  // 作品情報は Cache API に入っているので、埋め込みの直後の画像の取得では pixiv を呼び直さない。
  const illust = await loadIllust(c, id);
  if (illust === null || !isAllAges(illust)) return c.notFound();

  const cache = edgeCache();
  const cacheKey = `${new URL(c.req.url).origin}${PROXY_PREFIX}${path}`;
  const hit = cache === undefined ? undefined : await matchOrMiss(cache, cacheKey);
  if (hit !== undefined) {
    // 保存した応答は Cache API 向けの長い Cache-Control を持つので、クライアント向けに付け直す。
    return new Response(hit.body, clientInit(hit.headers.get("Content-Type") ?? "image/jpeg"));
  }

  let upstream: Response;
  try {
    // リダイレクトに従うと許可していない host や path に届きうるので、従わずに失敗とする。
    upstream = await fetch(`${PXIMG_ORIGIN}/${path}`, {
      headers: UPSTREAM_HEADERS,
      redirect: "manual",
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
  } catch {
    return c.text("Bad Gateway", 502);
  }
  const contentType = (upstream.headers.get("Content-Type") ?? "").split(";")[0]?.trim() ?? "";
  if (
    upstream.status !== 200 ||
    !ALLOWED_IMAGE_TYPES.includes(contentType) ||
    upstream.body === null
  ) {
    try {
      await upstream.body?.cancel();
    } catch {
      // 本文が既に失敗していても、返す状態は上流の状態で決める。
    }
    return upstream.status === 404 ? c.notFound() : c.text("Bad Gateway", 502);
  }
  if (cache === undefined) return new Response(upstream.body, clientInit(contentType));
  // Response.clone() の戻り値の型が bun の型定義では Workers の Response と合わないので、本文を tee で分ける。
  const [forClient, forCache] = upstream.body.tee();
  const stored = new Response(forCache, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": `public, max-age=${IMAGE_TTL_SECONDS}`,
    },
  });
  waitUntilOf(c)(cache.put(cacheKey, stored));
  return new Response(forClient, clientInit(contentType));
});

app.notFound((c) => c.text("Not Found", 404));

export default app;
