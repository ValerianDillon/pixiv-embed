import type { Context } from "hono";
import { Hono } from "hono";

import type { WaitUntil } from "./cache";
import { cachedAjax, edgeCache, matchOrMiss } from "./cache";
import { isCrawler } from "./crawler";
import type { Embed } from "./embed";
import { buildEmbed, buildOembed, buildUnavailableEmbed, renderHtml } from "./embed";
import type { FetchResult, IllustBody, PageBody, Session } from "./pixiv";
import {
  fetchIllust,
  fetchPages,
  isIllustId,
  pagesMissingImages,
  parseIllustFor,
  parsePages,
  parseSessions,
  PIXIV_ORIGIN,
  UPSTREAM_HEADERS,
} from "./pixiv";
import { ALLOWED_IMAGE_TYPES, isAllowedPximgPath, PROXY_PREFIX, PXIMG_ORIGIN } from "./proxy";

// 作品情報は変わりにくいが、削除や非公開への切り替えに追従できるよう短めにする。
const AJAX_TTL_SECONDS = 600;
// 同じ URL の master1200 の画像は差し替えられないので、Worker の Cache API にもクライアントにも長く保存させる。
const IMAGE_TTL_SECONDS = 86_400;
// 画像の取得は Discord のメディアプロキシが埋め込みの HTML とは別に行うので、作品情報より長く待つ。
const IMAGE_TIMEOUT_MS = 8_000;

// PIXIV_COOKIES は secret で、cloudflare.config.ts から作る型には出ないので、ここで宣言する。
type Bindings = { PIXIV_COOKIES?: string };
type AppContext = Context<{ Bindings: Bindings }>;

const app = new Hono<{ Bindings: Bindings }>();

function sessionsOf(c: AppContext): Session[] {
  return parseSessions(c.env?.PIXIV_COOKIES);
}

// bun test の app.request() に ExecutionContext を渡さないときは、待たずに捨て、失敗だけを握りつぶす。
function waitUntilOf(c: AppContext): WaitUntil {
  try {
    const ctx = c.executionCtx;
    return (promise) => ctx.waitUntil(promise);
  } catch {
    return (promise) => {
      promise.catch(() => {});
    };
  }
}

// 公開範囲が全体公開でない作品は、置いたアカウントだけに見えている作品なので、取れなかったものとして扱う。
// complete は、取りに行った情報がすべて取れたかを表す。取れなかった分を補った埋め込みは、HTTP のキャッシュに残さない。
async function loadIllust(
  c: AppContext,
  id: string,
): Promise<{ illust: IllustBody | null; complete: boolean }> {
  // 全体公開でない作品の情報は共有の Cache API に保存しない。保存すると、公開範囲を見ない古いバージョンに戻したときに出てしまう。
  const result = await cachedAjax(
    `illust/${id}`,
    AJAX_TTL_SECONDS,
    async (): Promise<FetchResult<IllustBody>> => {
      const fetched = await fetchIllust(id, sessionsOf(c));
      return fetched.ok && fetched.body.restrict !== 0
        ? { ok: false, message: "公開範囲が全体公開でない" }
        : fetched;
    },
    parseIllustFor(id),
    waitUntilOf(c),
  );
  if (!result.ok || result.body.restrict !== 0) return { illust: null, complete: false };
  return { illust: result.body, complete: result.partial !== true };
}

async function loadEmbed(
  c: AppContext,
  id: string,
  page: number | null,
): Promise<{ embed: Embed; complete: boolean }> {
  const loaded = await loadIllust(c, id);
  const illust = loaded.illust;
  if (illust === null) return { embed: buildUnavailableEmbed(id), complete: false };
  let pages: PageBody[] | null = null;
  let complete = loaded.complete;
  if (illust.pageCount > 1) {
    const result = await cachedAjax(
      `illust/${id}/pages`,
      AJAX_TTL_SECONDS,
      () => fetchPages(id, illust.pageCount, sessionsOf(c)),
      parsePages,
      waitUntilOf(c),
    );
    // ページの一覧が取れなくても 1 枚目だけで埋め込みは作れる。
    // 欠けの確認は保存した一覧にもかける。保存した時の作品のページ数が今と違うことがあるため。
    pages = result.ok ? result.body : null;
    complete &&= pages !== null && pagesMissingImages(pages, illust.pageCount) === 0;
  }
  return { embed: buildEmbed(illust, pages, page), complete };
}

async function artwork(c: AppContext, id: string | undefined, pageParam: string | undefined) {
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
  const { illust } = await loadIllust(c, id);
  if (illust === null) return c.json({ error: "not found" }, 404);
  c.header("Cache-Control", "public, max-age=300");
  return c.json(buildOembed(illust));
});

function clientInit(contentType: string): ResponseInit {
  return {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": `public, max-age=${IMAGE_TTL_SECONDS}`,
    },
  };
}

app.get(`${PROXY_PREFIX}*`, async (c) => {
  const path = c.req.path.slice(PROXY_PREFIX.length);
  // 許す path (埋め込みに使う縮小版) だけを中継する。作品情報は確認しない。年齢で絞らないので、確認する理由が無い。
  if (!isAllowedPximgPath(path)) return c.notFound();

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
