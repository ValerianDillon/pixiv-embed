// pixiv の ajax の応答の型と取得。型は 2026-12-09 に実測した JSON (test/fixtures/) から、使う項目だけを書いた。

import { toProxyPath } from "./proxy";

export const PIXIV_ORIGIN = "https://www.pixiv.net";

// pixiv の画像 (i.pximg.net) は Referer に加えて User-Agent も見ており、curl の既定の UA には 403 を返した。
// ブラウザを装わず、名乗った UA で ajax と画像の両方が 200 になることを確認している。
export const UPSTREAM_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (compatible; pixiv-embed/0.1; +https://github.com/ValerianDillon/pixiv-embed)",
  Referer: `${PIXIV_ORIGIN}/`,
} as const;

// Discord はプレビューの取得全体を 10 秒で打ち切る。作品情報とページの一覧を順に取っても収まるよう、1 回を 3 秒にする。
export const AJAX_TIMEOUT_MS = 3_000;

export interface IllustBody {
  illustId: string;
  illustTitle: string;
  illustComment: string;
  illustType: number; // 0 イラスト、1 漫画、2 うごイラ
  xRestrict: number; // 0 全年齢、1 R-18、2 R-18G
  // 公開範囲。全体公開の作品で 0 を実測した。0 以外 (マイピク限定や非公開と見ている) は、ログインしたアカウントにしか見えない。
  restrict: number;
  aiType: number; // 2 が AI 生成
  createDate: string;
  userId: string;
  userName: string;
  width: number;
  height: number;
  pageCount: number;
  urls: { regular: string | null };
  tags: { tags: { tag: string }[] };
}

export interface PageBody {
  urls: { regular: string | null };
  width: number;
  height: number;
}

// partial は、画像の URL が欠けたまま返した成功である。アカウントを入れ替えれば直りうるので、キャッシュに残さない。
export type FetchResult<T> =
  | { ok: true; body: T; partial?: boolean }
  | { ok: false; message: string };

export function isIllustId(id: string): boolean {
  return /^[1-9][0-9]{0,11}$/.test(id);
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveInt(value: unknown): value is number {
  return isNumber(value) && Number.isInteger(value) && value > 0;
}

function regularUrl(urls: unknown): string | null | undefined {
  if (!isObject(urls)) return undefined;
  const regular = urls.regular;
  if (regular === null || isString(regular)) return regular;
  return undefined;
}

// 埋め込みに使う項目を確認し、使う項目だけの値にする。足りない項目や型の違う項目があれば null。
// 確認した値だけを返すので、壊れた応答はキャッシュにも入らない。
export function parseIllust(body: unknown): IllustBody | null {
  if (!isObject(body)) return null;
  const regular = regularUrl(body.urls);
  const tags = isObject(body.tags) && Array.isArray(body.tags.tags) ? body.tags.tags : null;
  if (
    !isString(body.illustId) ||
    !isString(body.illustTitle) ||
    !isNumber(body.illustType) ||
    !isNumber(body.xRestrict) ||
    !isNumber(body.restrict) ||
    !isString(body.createDate) ||
    !isString(body.userId) ||
    !isString(body.userName) ||
    !isPositiveInt(body.width) ||
    !isPositiveInt(body.height) ||
    !isPositiveInt(body.pageCount) ||
    regular === undefined ||
    tags === null
  ) {
    return null;
  }
  return {
    illustId: body.illustId,
    illustTitle: body.illustTitle,
    illustComment: isString(body.illustComment) ? body.illustComment : "",
    illustType: body.illustType,
    xRestrict: body.xRestrict,
    restrict: body.restrict,
    aiType: isNumber(body.aiType) ? body.aiType : 0,
    createDate: body.createDate,
    userId: body.userId,
    userName: body.userName,
    width: body.width,
    height: body.height,
    pageCount: body.pageCount,
    urls: { regular },
    tags: {
      tags: tags.flatMap((t: unknown) => (isObject(t) && isString(t.tag) ? [{ tag: t.tag }] : [])),
    },
  };
}

// 1 ページでも形が違えば一覧全体を null にする。呼び出し側は 1 枚目だけで埋め込みを作る。
export function parsePages(body: unknown): PageBody[] | null {
  if (!Array.isArray(body) || body.length === 0) return null;
  const pages: PageBody[] = [];
  for (const page of body) {
    if (!isObject(page)) return null;
    const regular = regularUrl(page.urls);
    if (regular === undefined || !isPositiveInt(page.width) || !isPositiveInt(page.height)) {
      return null;
    }
    pages.push({ urls: { regular }, width: page.width, height: page.height });
  }
  return pages;
}

export interface Session {
  // PIXIV_COOKIES の中での順番 (1 始まり)。ログに値の代わりに書く。
  position: number;
  value: string;
}

// pixiv にログインしたアカウントの PHPSESSID の値。Worker の secret PIXIV_COOKIES に、改行かカンマで区切って置く。
// Cookie の header に入れるので、header を壊す文字を含む値は、区切りの間ごと捨てる (空白で分けると、壊れた値の切れ端を使ってしまう)。
// 捨てた項目も順番を数え、ログの番号が PIXIV_COOKIES の並びと合うようにする。
export function parseSessions(raw: string | undefined): Session[] {
  if (raw === undefined) return [];
  const sessions: Session[] = [];
  let position = 0;
  for (const entry of raw.split(/[\n,]/)) {
    const value = entry.trim();
    if (value === "") continue;
    position += 1;
    if (/^[A-Za-z0-9_-]+$/.test(value)) sessions.push({ position, value });
    else console.warn(`PIXIV_COOKIES の ${position} 番目は PHPSESSID の値の形でないので使わない`);
  }
  return sessions;
}

// 1 つのアカウントに取得を寄せないよう、要求ごとに最初に使うアカウントをずらす。
// isolate ごとの値で、isolate が作り直されると 0 に戻るが、偏りが減れば足りる。
let rotation = 0;

// 試す順。アカウントを順に試し、最後にログインせずに試す (null)。
// 最後の 1 回は、Cookie がすべて切れていても全年齢の作品を出すためにある。
export function sessionOrder(sessions: Session[]): (Session | null)[] {
  if (sessions.length === 0) return [null];
  const start = rotation % sessions.length;
  rotation = (rotation + 1) % sessions.length;
  return [...sessions.slice(start), ...sessions.slice(0, start), null];
}

async function fetchAjaxOnce<T>(
  path: string,
  parse: (body: unknown) => T | null,
  session: Session | null,
  signal: AbortSignal,
): Promise<FetchResult<T>> {
  const headers: Record<string, string> = { ...UPSTREAM_HEADERS, Accept: "application/json" };
  if (session !== null) headers.Cookie = `PHPSESSID=${session.value}`;
  let res: Response;
  try {
    // リダイレクトに従うと、行き先が pixiv の外でも Cookie を付けて送ってしまうので、従わずに失敗とする。
    res = await fetch(`${PIXIV_ORIGIN}/ajax/${path}`, { headers, signal, redirect: "manual" });
  } catch {
    return { ok: false, message: "pixiv に接続できない" };
  }
  // 結果の message はログに出すので、上流が返した文字列 (Cookie を含みうる) を入れず、状態だけを書く。
  if (!res.ok) return { ok: false, message: `HTTP ${res.status}` };
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { ok: false, message: "pixiv の応答が JSON でない" };
  }
  if (!isObject(json) || json.error !== false)
    return { ok: false, message: "pixiv がエラーを返した" };
  const body = parse(json.body);
  return body === null ? { ok: false, message: "pixiv の応答の形が違う" } : { ok: true, body };
}

// アカウントの失敗は Workers Logs に残し、Cookie の入れ替えの目安にする。値ではなく PIXIV_COOKIES での順番を書く。
function warnSession(session: Session, path: string, reason: string): void {
  console.warn(`pixiv のアカウント ${session.position} で ${path} を取れない: ${reason}`);
}

// sessions を順に試す。試し直しを含めた全体を AJAX_TIMEOUT_MS で打ち切る。
// ログインが切れたアカウントへの応答の形 (状態と本文) は確認していないので、失敗はどれも次のアカウントで試し直す。
// 削除された作品ではアカウントの数だけ余分に呼ぶが、まれなので、切れたアカウントを見分け損なうより安い。
// incomplete は、ログインしていれば取れたはずの画像の URL が欠けた成功で、これも次のアカウントで試し直す。
// 最後まで欠けたままか締め切りに達したら、欠けた成功に partial を付けて返す。
async function fetchAjax<T>(
  path: string,
  parse: (body: unknown) => T | null,
  sessions: Session[],
  incomplete: (body: T) => boolean,
): Promise<FetchResult<T>> {
  const signal = AbortSignal.timeout(AJAX_TIMEOUT_MS);
  let fallback: T | null = null;
  let last: FetchResult<T> = { ok: false, message: "pixiv から取得できない" };
  for (const session of sessionOrder(sessions)) {
    if (signal.aborted) break;
    const result = await fetchAjaxOnce(path, parse, session, signal);
    if (result.ok && !incomplete(result.body)) return result;
    if (result.ok) {
      if (session !== null) warnSession(session, path, "画像の URL が無い");
      fallback ??= result.body;
    } else {
      if (session !== null) warnSession(session, path, result.message);
      last = result;
    }
  }
  return fallback === null ? last : { ok: true, body: fallback, partial: true };
}

// 要求した作品と違う作品の情報を、その作品のものとして使ったりキャッシュしたりしないよう、ID を照合する。
export function parseIllustFor(id: string): (body: unknown) => IllustBody | null {
  return (body) => {
    const illust = parseIllust(body);
    return illust !== null && illust.illustId === id ? illust : null;
  };
}

// 画像の URL が無いか代理取得に使えない形なのは、年齢制限のある作品へのログインしていない取得への応答と見ている (未確認)。
function illustMissingImage(illust: IllustBody): boolean {
  return toProxyPath(illust.urls.regular) === null;
}

// 1 ページでも使える URL が無ければ、ページ指定やギャラリーで欠けるので、次のアカウントで試し直す。
function pagesMissingImages(pages: PageBody[]): boolean {
  return pages.some((page) => toProxyPath(page.urls.regular) === null);
}

export function fetchIllust(id: string, sessions: Session[]): Promise<FetchResult<IllustBody>> {
  return fetchAjax(`illust/${id}`, parseIllustFor(id), sessions, illustMissingImage);
}

export function fetchPages(id: string, sessions: Session[]): Promise<FetchResult<PageBody[]>> {
  return fetchAjax(`illust/${id}/pages`, parsePages, sessions, pagesMissingImages);
}
