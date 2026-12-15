// pixiv の ajax の応答の型と取得。型は 2026-12-09 に実測した JSON (test/fixtures/) から、使う項目だけを書いた。

import { toPximgPath } from "./pximg";
import { tally } from "./stats";

export const PIXIV_ORIGIN = "https://www.pixiv.net";

// pixiv の画像 (i.pximg.net) は Referer に加えて User-Agent も見ており、curl の既定の UA には 403 を返した。
// ブラウザを装わず、名乗った UA で ajax と画像の両方が 200 になることを確認している。
export const UPSTREAM_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (compatible; pixiv-embed/0.1; +https://github.com/ValerianDillon/pixiv-embed)",
  Referer: `${PIXIV_ORIGIN}/`,
} as const;

// 作品情報かページの一覧の 1 回の取得 (アカウントの試し直しを含む) を待つ時間。
// 作品ごとの処理は同時に数件しか動かないので、pixiv が応答しないときに枠を握り続けないよう区切る。
export const AJAX_TIMEOUT_MS = 10_000;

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

// 画像の URL が無い応答 (urls や regular が無い、null、文字列でない) は、画像の無い応答として受け、ほかの項目を活かす。
// ログインしていない取得への応答で画像の URL がどう欠けるかを確認していないので、欠け方を問わない。
function regularUrl(urls: unknown): string | null {
  return isObject(urls) && isString(urls.regular) ? urls.regular : null;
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
    if (!isPositiveInt(page.width) || !isPositiveInt(page.height)) {
      return null;
    }
    pages.push({ urls: { regular }, width: page.width, height: page.height });
  }
  return pages;
}

// 応答のヘッダは、取得の失敗を見分けるのに要る決まった値だけをログに出し、ほかは「その他」とする。形で許すと、上流の
// 任意の文字列 (Cookie の値を含みうる) が形に合ったときに出てしまうため。Content-Type は charset などの引数を除いて比べる。
// cf-error-type は Cloudflare のエラーの番号 (1000 番台) だけを出す。
const HEADER_VALUES: Record<string, (value: string) => boolean> = {
  "Content-Type": (v) => ["application/json", "text/html", "text/plain"].includes(v),
  "cf-mitigated": (v) => v === "challenge",
  "cf-error-type": (v) => /^1\d{3}$/.test(v),
};

function headerForLog(res: Response, name: string): string {
  const value = res.headers.get(name);
  if (value === null) return "なし";
  const head = (name === "Content-Type" ? value.split(";")[0] : value)?.trim().toLowerCase() ?? "";
  return HEADER_VALUES[name]?.(head) === true ? head : "その他";
}

export interface Session {
  // PIXIV_COOKIES の中での順番 (1 始まり)。ログに値の代わりに書く。
  position: number;
  value: string;
}

// pixiv にログインしたアカウントの PHPSESSID の値。環境変数 PIXIV_COOKIES に、改行かカンマで区切って置く。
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
// 作品情報とページの一覧で数を分ける。1 つの数を両方で進めると、アカウントが 2 つのとき、作品情報はいつも同じアカウントから、ページの一覧はいつももう一方から始まる。
// プロセスの中だけの値で、再起動すると 0 に戻るが、偏りが減れば足りる。
const rotations = new Map<string, number>();

// 試す順。アカウントを順に試し、最後にログインせずに試す (null)。
// 最後の 1 回は、Cookie がすべて切れていても全年齢の作品を出すためにある。
export function sessionOrder(sessions: Session[], kind: string): (Session | null)[] {
  if (sessions.length === 0) return [null];
  const start = (rotations.get(kind) ?? 0) % sessions.length;
  rotations.set(kind, (start + 1) % sessions.length);
  return [...sessions.slice(start), ...sessions.slice(0, start), null];
}

// 失敗の理由をログに出す。pixiv のエラーの本文や例外の文言は出さず、状態とヘッダだけを出す。
// pixiv の前段の Cloudflare が弾いたのか (cf-mitigated、HTML の 403)、作品が無いのかを見分けるため。
// アカウントで取ったときは、値ではなく PIXIV_COOKIES での順番を書き、Cookie の入れ替えの目安にする。
async function fetchAjaxOnce<T>(
  path: string,
  parse: (body: unknown) => T | null,
  session: Session | null,
  signal: AbortSignal,
): Promise<FetchResult<T>> {
  const headers: Record<string, string> = { ...UPSTREAM_HEADERS, Accept: "application/json" };
  if (session !== null) headers.Cookie = `PHPSESSID=${session.value}`;
  let res: Response;
  const who = session === null ? "" : ` (アカウント ${session.position})`;
  try {
    // リダイレクトに従うと、行き先が pixiv の外でも Cookie を付けて送ってしまうので、従わずに失敗とする。
    res = await fetch(`${PIXIV_ORIGIN}/ajax/${path}`, { headers, signal, redirect: "manual" });
  } catch (error) {
    const name = error instanceof Error ? error.name : "不明";
    tally("pixiv.failed.connect");
    console.warn(`pixiv の ${path} を取れない${who}: 接続できない (${name})`);
    return { ok: false, message: "pixiv に接続できない" };
  }
  // 本文の形によらず、200 でない応答を HTTP の状態ごとに数える (失敗の理由ごとの数とは別)。
  if (res.status !== 200) tally(`pixiv.http${res.status}`);
  // cf-mitigated と cf-error-type は、Cloudflare が自分で応答を作ったときに付ける。pixiv が返した応答には無い。
  const detail = `HTTP ${res.status}、Content-Type: ${headerForLog(res, "Content-Type")}、cf-mitigated: ${headerForLog(res, "cf-mitigated")}、cf-error-type: ${headerForLog(res, "cf-error-type")}`;
  let text: string;
  try {
    text = await res.text();
  } catch {
    tally("pixiv.failed.read");
    console.warn(`pixiv の ${path} を取れない${who}: 応答の本文を読めない (${detail})`);
    return { ok: false, message: "pixiv の応答を読めない" };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    tally("pixiv.failed.notJson");
    console.warn(`pixiv の ${path} を取れない${who}: 応答が JSON でない (${detail})`);
    return { ok: false, message: "pixiv の応答が JSON でない" };
  }
  if (!isObject(json)) {
    tally("pixiv.failed.shape");
    console.warn(`pixiv の ${path} を取れない${who}: 応答の形が違う (${detail})`);
    return { ok: false, message: "pixiv の応答の形が違う" };
  }
  if (!res.ok || json.error !== false) {
    // pixiv の前段の Cloudflare は、拒否を JSON で返すとき数値の error_code を付ける。pixiv 自身のエラーには無い。
    const code = isNumber(json.error_code) ? `、error_code: ${json.error_code}` : "";
    // pixiv 自身の応答は error を真偽値で持つ。持たなければ、pixiv の前段など別のところが作った応答である。
    const shape = typeof json.error === "boolean" ? "pixiv の形" : "pixiv の形でない";
    tally("pixiv.failed.error");
    console.warn(`pixiv の ${path} を取れない${who}: エラーの応答 (${detail}、${shape}${code})`);
    // 結果の message は上流が返した文字列 (Cookie を含みうる) を入れず、状態だけを書く。
    return { ok: false, message: `HTTP ${res.status}` };
  }
  const body = parse(json.body);
  if (body === null) {
    tally("pixiv.failed.shape");
    console.warn(`pixiv の ${path} を取れない${who}: 作品情報の形が違う (${detail})`);
    return { ok: false, message: "pixiv の応答の形が違う" };
  }
  return { ok: true, body };
}

// 画像の URL が欠けたアカウントをログに残し、Cookie の入れ替えの目安にする。値ではなく PIXIV_COOKIES での順番を書く。
function warnSession(session: Session, path: string, reason: string): void {
  tally("pixiv.failed.session");
  console.warn(`pixiv のアカウント ${session.position} で ${path} を取れない: ${reason}`);
}

// sessions を順に試す。試し直しを含めた全体を AJAX_TIMEOUT_MS で打ち切る。
// ログインが切れたアカウントへの応答の形 (状態と本文) は確認していないので、失敗はどれも次のアカウントで試し直す。
// 削除された作品ではアカウントの数だけ余分に呼ぶが、まれなので、切れたアカウントを見分け損なうより安い。
// missing は、ログインしていれば取れたはずの画像の URL が欠けた数で、0 でなければ次のアカウントで試し直す。
// 最後まで欠けたままか締め切りに達したら、欠けの最も少ない成功に partial を付けて返す。
async function fetchAjax<T>(
  path: string,
  kind: string,
  parse: (body: unknown) => T | null,
  sessions: Session[],
  missing: (body: T) => number,
): Promise<FetchResult<T>> {
  const signal = AbortSignal.timeout(AJAX_TIMEOUT_MS);
  let fallback: { body: T; missing: number } | null = null;
  let last: FetchResult<T> = { ok: false, message: "pixiv から取得できない" };
  for (const session of sessionOrder(sessions, kind)) {
    if (signal.aborted) break;
    const result = await fetchAjaxOnce(path, parse, session, signal);
    if (result.ok) {
      const count = missing(result.body);
      if (count === 0) return result;
      if (session !== null) warnSession(session, path, "画像の URL が無い");
      if (fallback === null || count < fallback.missing)
        fallback = { body: result.body, missing: count };
    } else {
      // 失敗の理由は fetchAjaxOnce がログに出している。
      last = result;
    }
  }
  return fallback === null ? last : { ok: true, body: fallback.body, partial: true };
}

// 要求した作品と違う作品の情報を、その作品のものとして使ったりキャッシュしたりしないよう、ID を照合する。
export function parseIllustFor(id: string): (body: unknown) => IllustBody | null {
  return (body) => {
    const illust = parseIllust(body);
    return illust !== null && illust.illustId === id ? illust : null;
  };
}

// 画像の URL が無いか取得を許さない形なのは、年齢制限のある作品へのログインしていない取得への応答と見ている (未確認)。
function illustMissingImages(illust: IllustBody): number {
  return toPximgPath(illust.urls.regular, illust.illustId) === null ? 1 : 0;
}

// 1 ページでも使える URL が無いか、作品のページ数より一覧が短ければ、ページ指定やギャラリーで欠けるので、次のアカウントで試し直す。
// 作品のページ数を超えた分は表示に使わないので数えない (表示と同じく、ページ数で切る)。
function pagesMissingImages(pages: PageBody[], id: string, pageCount: number): number {
  const unusable = pages
    .slice(0, pageCount)
    .filter((page) => toPximgPath(page.urls.regular, id) === null).length;
  return unusable + Math.max(0, pageCount - pages.length);
}

export function fetchIllust(id: string, sessions: Session[]): Promise<FetchResult<IllustBody>> {
  return fetchAjax(`illust/${id}`, "illust", parseIllustFor(id), sessions, illustMissingImages);
}

export function fetchPages(
  id: string,
  pageCount: number,
  sessions: Session[],
): Promise<FetchResult<PageBody[]>> {
  return fetchAjax(`illust/${id}/pages`, "pages", parsePages, sessions, (pages) =>
    pagesMissingImages(pages, id, pageCount),
  );
}
