// 作品情報から Discord の埋め込み (OG タグと oEmbed) を組み立てる純粋関数。
// 上限は Discord の Link Previews の仕様による: タイトル 70 バイト、説明 350 バイト、og:image は 4 枚まで。

import type { IllustBody, PageBody } from "./pixiv";
import { PIXIV_ORIGIN } from "./pixiv";
import { toProxyPath } from "./proxy";

export const MAX_IMAGES = 4;
export const TITLE_MAX_BYTES = 70;
export const DESCRIPTION_MAX_BYTES = 350;
export const THEME_COLOR = "#0096fa";

export interface EmbedImage {
  path: string;
  width: number;
  height: number;
}

export interface Embed {
  id: string;
  title: string;
  description: string;
  url: string;
  // 作者が分かる (oEmbed で作者行を出せる) とき true。
  hasAuthor: boolean;
  publishedAt: string;
  images: EmbedImage[];
}

// master1200 は長辺を 1200px に収めた縮小版で、元より大きくはしない (1200x2064 の作品で 698x1200 を実測)。
export function masterSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, 1200 / Math.max(width, height));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) {
      return safeFromCodePoint(Number.parseInt(name.slice(2), 16), whole);
    }
    if (name.startsWith("#")) return safeFromCodePoint(Number.parseInt(name.slice(1), 10), whole);
    const key = name.toLowerCase();
    return Object.hasOwn(NAMED_ENTITIES, key) ? (NAMED_ENTITIES[key] ?? whole) : whole;
  });
}

function safeFromCodePoint(code: number, fallback: string): string {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
    ? String.fromCodePoint(code)
    : fallback;
}

// pixiv の作品説明 (illustComment) は HTML なので、改行を残して平文にする。
export function commentToText(html: string): string {
  const text = html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "");
  return decodeEntities(text)
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// UTF-8 のバイト数で切り、切ったときは末尾に … を付ける。サロゲートペアは割らない。
export function truncateBytes(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  const ellipsis = "…";
  const budget = maxBytes - encoder.encode(ellipsis).length;
  let used = 0;
  let out = "";
  for (const ch of text) {
    const size = encoder.encode(ch).length;
    if (used + size > budget) break;
    used += size;
    out += ch;
  }
  return out + ellipsis;
}

// 画像を出してよいのは xRestrict が 0 (全年齢) と分かっている作品だけである。
export function isAllAges(illust: IllustBody): boolean {
  return illust.xRestrict === 0;
}

function restrictionNote(illust: IllustBody): string | null {
  if (isAllAges(illust)) return null;
  if (illust.xRestrict === 1) return "R-18 作品のため画像は表示しない";
  if (illust.xRestrict === 2) return "R-18G 作品のため画像は表示しない";
  return "年齢制限のある作品のため画像は表示しない";
}

// pages は複数ページの作品の /pages の応答で、1 枚の作品か取得に失敗したときは null。
// 範囲外の page や、pages がなくて選べない page は、指定がないものとして扱う。
function collectImages(
  illust: IllustBody,
  pages: PageBody[] | null,
  page: number | null,
): { images: EmbedImage[]; selectedPage: number | null } {
  const sources: { url: string | null; width: number; height: number }[] =
    pages !== null && pages.length > 0
      ? pages.map((p) => ({ url: p.urls.regular, width: p.width, height: p.height }))
      : [{ url: illust.urls.regular, width: illust.width, height: illust.height }];
  const selectedPage = page !== null && page >= 1 && page <= sources.length ? page : null;
  const selected =
    selectedPage !== null
      ? sources.slice(selectedPage - 1, selectedPage)
      : sources.slice(0, MAX_IMAGES);
  const images: EmbedImage[] = [];
  for (const src of selected) {
    const path = toProxyPath(src.url);
    if (path !== null) images.push({ path, ...masterSize(src.width, src.height) });
  }
  return { images, selectedPage };
}

// page は 1 始まりのページ番号 (URL の /artworks/:id/:page)。
export function buildEmbed(
  illust: IllustBody,
  pages: PageBody[] | null,
  page: number | null,
): Embed {
  const restriction = restrictionNote(illust);
  const { images, selectedPage: validPage } =
    restriction === null ? collectImages(illust, pages, page) : { images: [], selectedPage: null };

  const notes: string[] = [];
  if (restriction !== null) notes.push(restriction);
  if (illust.illustType === 2) notes.push("うごイラ (1 枚目の静止画)");
  if (illust.aiType === 2) notes.push("AI 生成作品");
  if (illust.pageCount > 1) {
    if (validPage !== null) notes.push(`全 ${illust.pageCount} 枚中 ${validPage} 枚目`);
    else if (restriction === null && illust.pageCount > images.length && images.length > 0)
      notes.push(`全 ${illust.pageCount} 枚 (最初の ${images.length} 枚を表示)`);
    else notes.push(`全 ${illust.pageCount} 枚`);
  }

  const tags = illust.tags.tags.map((t) => `#${t.tag}`).join(" ");
  const parts = [notes.join(" · "), commentToText(illust.illustComment), tags].filter(
    (part) => part.length > 0,
  );

  return {
    id: illust.illustId,
    title: truncateBytes(illust.illustTitle, TITLE_MAX_BYTES),
    description: truncateBytes(parts.join("\n\n"), DESCRIPTION_MAX_BYTES),
    url: `${PIXIV_ORIGIN}/artworks/${illust.illustId}`,
    hasAuthor: true,
    publishedAt: illust.createDate,
    images,
  };
}

// 作品情報を取れなかったときの埋め込み。Discord は 2xx でないとプレビューを出さないので、理由と元の作品へのリンクを出す。
// 削除や非公開の作品、未ログインで取れない作品、pixiv に届かないときがここに来る。
export function buildUnavailableEmbed(id: string): Embed {
  return {
    id,
    title: `pixiv の作品 ${id}`,
    description: "作品情報を取得できなかった。削除・非公開か、ログインが要る作品の可能性がある。",
    url: `${PIXIV_ORIGIN}/artworks/${id}`,
    hasAuthor: false,
    publishedAt: "",
    images: [],
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function meta(attr: "property" | "name", key: string, value: string): string {
  return `<meta ${attr}="${key}" content="${escapeHtml(value)}">`;
}

// origin はこのサービス自身の origin (例: https://pixiv-embed.example.workers.dev)。
export function renderHtml(embed: Embed, origin: string): string {
  const tags = [
    meta("property", "og:title", embed.title),
    meta("property", "og:description", embed.description),
    meta("property", "og:url", embed.url),
    meta("property", "og:site_name", "pixiv"),
    meta("property", "og:type", "article"),
    meta("name", "theme-color", THEME_COLOR),
    meta("name", "twitter:card", embed.images.length > 0 ? "summary_large_image" : "summary"),
  ];
  if (embed.publishedAt !== "") tags.push(meta("property", "og:pubdate", embed.publishedAt));
  for (const image of embed.images) {
    tags.push(
      meta("property", "og:image", `${origin}${image.path}`),
      meta("property", "og:image:width", String(image.width)),
      meta("property", "og:image:height", String(image.height)),
    );
  }
  if (embed.hasAuthor) {
    const oembedUrl = `${origin}/oembed?id=${embed.id}`;
    tags.push(
      `<link rel="alternate" type="application/json+oembed" href="${escapeHtml(oembedUrl)}">`,
    );
  }
  tags.push(
    // canonical は置かない。canonical の先 (pixiv の切り抜き画像を返すページ) を取り直すクライアントがあると、直した埋め込みが出なくなるため。
    // クローラと誤判定されたブラウザも元の作品へ移す。Discord は JavaScript も refresh も実行しない。
    `<meta http-equiv="refresh" content="0; url=${escapeHtml(embed.url)}">`,
  );
  return [
    "<!DOCTYPE html>",
    '<html lang="ja"><head><meta charset="utf-8">',
    `<title>${escapeHtml(embed.title)}</title>`,
    ...tags,
    "</head><body>",
    `<a href="${escapeHtml(embed.url)}">${escapeHtml(embed.title)}</a>`,
    "</body></html>",
  ].join("\n");
}

export interface OEmbed {
  version: "1.0";
  type: "link";
  author_name: string;
  author_url: string;
  provider_name: string;
  provider_url: string;
}

// Discord では oEmbed の author_name / author_url がプレビューに作者を出す唯一の方法である。
// 作者の情報は作品情報だけで決まるので、ページの一覧には頼らない。
export function buildOembed(illust: IllustBody): OEmbed {
  return {
    version: "1.0",
    type: "link",
    author_name: illust.userName,
    author_url: `${PIXIV_ORIGIN}/users/${illust.userId}`,
    provider_name: "pixiv",
    provider_url: PIXIV_ORIGIN,
  };
}
