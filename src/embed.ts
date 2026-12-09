// 作品情報から Discord の埋め込み (Component Embed、OG タグ、oEmbed) を組み立てる純粋関数。
// 上限は Discord の Link Previews の仕様による: タイトル 70 バイト、説明 350 バイト、og:image は 4 枚まで。
// Component Embed は、Media Gallery に 10 枚まで、JSON 全体で 3000 バイトまで。

import type { IllustBody, PageBody } from "./pixiv";
import { PIXIV_ORIGIN } from "./pixiv";
import { toProxyPath } from "./proxy";

export const MAX_IMAGES = 4;
export const MAX_GALLERY_IMAGES = 10;
export const COMPONENT_EMBED_MAX_BYTES = 3000;
// Component Embed の本文 (補足、説明文、タグ) は OG の説明より長く出せるが、JSON の上限に収まるよう、まずこの長さで切る。
const COMPONENT_TEXT_MAX_BYTES = 1000;
export const TITLE_MAX_BYTES = 70;
export const DESCRIPTION_MAX_BYTES = 350;
export const THEME_COLOR = "#0096fa";
const THEME_COLOR_INT = 0x00_96_fa;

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
  // 作者が分かるときだけ値を持つ。oEmbed と Component Embed の作者行に使う。
  author: { name: string; url: string } | null;
  publishedAt: string;
  // og:image に出す画像 (4 枚まで)。
  images: EmbedImage[];
  // Component Embed の Media Gallery に出す画像 (10 枚まで) と、その下に添える本文。author が null なら使わない。
  gallery: EmbedImage[];
  galleryText: string;
  // 年齢区分 (R-18 など)。Component Embed では本文を切っても残るよう、作者の行に書く。
  rating: string | null;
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

// 年齢制限のある作品も画像を出す。貼った作品の内容は貼った人が責任を持ち、このサービスは作品をそのまま見せる。
// URL を差し替える形ではチャンネルが NSFW 指定かを知る手段がないので、検閲はせず、説明の先頭に区分を書くだけにする。
function restrictionLabel(illust: IllustBody): string | null {
  if (illust.xRestrict === 0) return null;
  if (illust.xRestrict === 1) return "R-18";
  if (illust.xRestrict === 2) return "R-18G";
  return "年齢制限あり";
}

// pages は複数ページの作品の /pages の応答で、1 枚の作品か取得に失敗したときは null。
// 作品のページ数を超える page や、使える pages がなくて選べない page は、指定がないものとして扱う。
// 許可しない形の URL のページは飛ばすので、返す枚数が limit より少ないことがある。
function collectImages(
  illust: IllustBody,
  pages: PageBody[] | null,
  page: number | null,
  limit: number,
): { images: EmbedImage[]; selectedPage: number | null; gaps: boolean } {
  const cover = { url: illust.urls.regular, width: illust.width, height: illust.height };
  // 保存した一覧が古く、今の作品のページ数より長いことがあるので、ページ数で切る。
  const listed = (pages ?? []).slice(0, illust.pageCount);
  // 使える URL が 1 ページも無い一覧は、取れなかった一覧と同じく表紙だけにし、ページ指定も効かせない。
  const usable = listed.some((p) => toProxyPath(p.urls.regular) !== null);
  const sources: { url: string | null; width: number; height: number }[] = usable
    ? listed.map((p) => ({ url: p.urls.regular, width: p.width, height: p.height }))
    : [cover];
  // 一覧の 1 ページ目の URL が欠けていても、作品情報の表紙 (1 ページ目と同じ画像) で補う。
  if (toProxyPath(sources[0]?.url ?? null) === null) sources[0] = cover;
  // 使える一覧があれば、一覧が作品のページ数より短くてもページ数までの番号を受け、一覧に無いページは画像なしにする。
  const lastPage = usable ? illust.pageCount : sources.length;
  const selectedPage = page !== null && page >= 1 && page <= lastPage ? page : null;
  const selected =
    selectedPage !== null ? sources.slice(selectedPage - 1, selectedPage) : sources.slice(0, limit);
  const images: EmbedImage[] = [];
  for (const src of selected) {
    const path = toProxyPath(src.url);
    if (path !== null) images.push({ path, ...masterSize(src.width, src.height) });
  }
  // gaps は、選んだページのうち URL の欠けで出せなかったものがあるか。あれば出した画像は先頭から続いていない。
  return { images, selectedPage, gaps: images.length < selected.length };
}

// page は 1 始まりのページ番号 (URL の /artworks/:id/:page)。
export function buildEmbed(
  illust: IllustBody,
  pages: PageBody[] | null,
  page: number | null,
): Embed {
  const og = collectImages(illust, pages, page, MAX_IMAGES);
  const { images } = og;
  const galleryPick = collectImages(illust, pages, page, MAX_GALLERY_IMAGES);
  const gallery = galleryPick.images;

  return {
    id: illust.illustId,
    title: truncateBytes(illust.illustTitle, TITLE_MAX_BYTES),
    description: truncateBytes(bodyText(illust, og, true), DESCRIPTION_MAX_BYTES),
    url: `${PIXIV_ORIGIN}/artworks/${illust.illustId}`,
    author: { name: illust.userName, url: `${PIXIV_ORIGIN}/users/${illust.userId}` },
    publishedAt: illust.createDate,
    images,
    gallery,
    rating: restrictionLabel(illust),
    galleryText: truncateBytes(bodyText(illust, galleryPick, false), COMPONENT_TEXT_MAX_BYTES),
  };
}

// 補足、作品の説明文、タグの順に並べる。補足の「n 枚を表示」は、出す先 (OG かギャラリーか) の枚数で書き、
// 欠けたページを飛ばしていなければ「最初の」と添える。
function bodyText(
  illust: IllustBody,
  picked: { images: EmbedImage[]; selectedPage: number | null; gaps: boolean },
  withRating: boolean,
): string {
  const shown = picked.images.length;
  const selectedPage = picked.selectedPage;
  const notes: string[] = [];
  const rating = restrictionLabel(illust);
  if (withRating && rating !== null) notes.push(rating);
  if (illust.illustType === 2) notes.push("うごイラ (1 枚目の静止画)");
  if (illust.aiType === 2) notes.push("AI 生成作品");
  if (illust.pageCount > 1) {
    if (selectedPage !== null)
      notes.push(
        `全 ${illust.pageCount} 枚中 ${selectedPage} 枚目${shown === 0 ? " (画像を取得できなかった)" : ""}`,
      );
    else if (illust.pageCount > shown && shown > 0)
      notes.push(`全 ${illust.pageCount} 枚 (${picked.gaps ? "" : "最初の "}${shown} 枚を表示)`);
    else notes.push(`全 ${illust.pageCount} 枚`);
  }
  const tags = illust.tags.tags.map((t) => `#${t.tag}`).join(" ");
  return [notes.join(" · "), commentToText(illust.illustComment), tags]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

// 作品情報を取れなかったときの埋め込み。Discord は 2xx でないとプレビューを出さないので、理由と元の作品へのリンクを出す。
// 削除や非公開の作品、未ログインで取れない作品、pixiv に届かないときがここに来る。
export function buildUnavailableEmbed(id: string): Embed {
  return {
    id,
    title: `pixiv の作品 ${id}`,
    description: "作品情報を取得できなかった。削除・非公開か、ログインが要る作品の可能性がある。",
    url: `${PIXIV_ORIGIN}/artworks/${id}`,
    author: null,
    publishedAt: "",
    images: [],
    gallery: [],
    galleryText: "",
    rating: null,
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
  if (embed.author !== null) {
    const payload = componentEmbedPayload(embed, origin);
    if (payload !== null) {
      tags.push(`<script id="discord:component-embed" type="application/json">${payload}</script>`);
    }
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

const MARKDOWN_SYMBOL = /[\\*_~`|[\]()<>#-]/g;
// URL の中の対になった括弧 (Wikipedia の …/Example_(disambiguation) など) は URL に含め、対にならない括弧で URL を終える。
const URL_IN_TEXT = /https?:\/\/(?:[^\s<>()[\]]|\([^\s<>()[\]]*\))+/g;

function escapeSymbols(text: string): string {
  // 行頭の「1. 」は番号付きのリストになるので、点も打ち消す。
  return text.replace(MARKDOWN_SYMBOL, "\\$&").replace(/^(\s*\d+)\./gm, "$1\\.");
}

// Discord の markdown で意味を持つ記号を、バックスラッシュで打ち消す。作品名やタグの記号を書式として解釈させないため。
// 本文の URL は打ち消さない。バックスラッシュが入ると URL がそこで切れ、リンクにならなくなるため。
// URL の直後の括弧は打ち消す。
export function escapeMarkdown(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    out += escapeSymbols(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return out + escapeSymbols(text.slice(last));
}

// リンクのラベル ([...]) の中は URL も含めてすべて打ち消す。ラベルの中の URL はリンクにならなくてよく、] でラベルが閉じるのを防ぐ。
export function escapeLinkLabel(text: string): string {
  return escapeSymbols(text);
}

// <script> の中に置くので、要素を閉じうる < と、HTML として解釈されうる > と & を \u の形にする。
// JavaScript で改行とみなされる U+2028 と U+2029 も同じく逃がす。Discord はこの形の長さで 3000 バイトを数える。
function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function componentEmbed(
  embed: Embed,
  author: { name: string; url: string },
  origin: string,
  text: string,
) {
  const rating = embed.rating === null ? "" : ` · ${escapeLinkLabel(embed.rating)}`;
  const heading = `## [${escapeLinkLabel(embed.title)}](${embed.url})\n[${escapeLinkLabel(author.name)}](${author.url})${rating}`;
  const content = text === "" ? heading : `${heading}\n\n${escapeMarkdown(text)}`;
  const components: unknown[] = [{ type: 10, content }];
  if (embed.gallery.length > 0) {
    components.push({
      type: 12,
      items: embed.gallery.map((image) => ({ media: { url: `${origin}${image.path}` } })),
    });
  }
  return { component: { type: 17, accent_color: THEME_COLOR_INT, components } };
}

// 本文を 100 バイトずつ短くしながら 3000 バイトに収まる形を探す。本文を空にしても収まらなければ、Component Embed を出さず OG に任せる。
export function componentEmbedPayload(embed: Embed, origin: string): string | null {
  if (embed.author === null) return null;
  const encoder = new TextEncoder();
  const full = embed.galleryText;
  const candidates = [full];
  for (let budget = encoder.encode(full).length - 100; budget > 0; budget -= 100) {
    candidates.push(truncateBytes(full, budget));
  }
  candidates.push("");
  for (const text of candidates) {
    const json = scriptSafeJson(componentEmbed(embed, embed.author, origin, text));
    if (encoder.encode(json).length <= COMPONENT_EMBED_MAX_BYTES) return json;
  }
  return null;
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
