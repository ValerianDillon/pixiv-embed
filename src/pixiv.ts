// pixiv の ajax の応答の型と取得。型は 2026-12-09 に実測した JSON (test/fixtures/) から、使う項目だけを書いた。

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

export type FetchResult<T> = { ok: true; body: T } | { ok: false; message: string };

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

// pixiv にログインしたアカウントの PHPSESSID の値。Worker の secret PIXIV_COOKIES に、改行かカンマで区切って置く。
// Cookie の header に入れるので、header を壊す文字を含む値は、区切りの間ごと捨てる (空白で分けると、壊れた値の切れ端を使ってしまう)。
export function parseSessions(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(/[\n,]/)
    .map((value) => value.trim())
    .filter((value) => /^[A-Za-z0-9_-]+$/.test(value));
}

// 1 つのアカウントに取得を寄せないよう、要求ごとに最初に使うアカウントをずらす。
// isolate ごとの値で、isolate が作り直されると 0 に戻るが、偏りが減れば足りる。
let rotation = 0;

// 試す順を、sessions の添字で返す。アカウントを順に試し、最後にログインせずに試す (null)。
// 最後の 1 回は、Cookie がすべて切れていても全年齢の作品を出すためにある。
export function sessionOrder(count: number): (number | null)[] {
  if (count === 0) return [null];
  const start = rotation % count;
  rotation = (rotation + 1) % count;
  return [...Array.from({ length: count }, (_, i) => (start + i) % count), null];
}

type Attempt<T> = FetchResult<T> & { retry: boolean };

async function fetchAjaxOnce<T>(
  path: string,
  parse: (body: unknown) => T | null,
  session: string | null,
  signal: AbortSignal,
): Promise<Attempt<T>> {
  const headers: Record<string, string> = { ...UPSTREAM_HEADERS, Accept: "application/json" };
  if (session !== null) headers.Cookie = `PHPSESSID=${session}`;
  let res: Response;
  let json: unknown;
  try {
    res = await fetch(`${PIXIV_ORIGIN}/ajax/${path}`, { headers, signal });
    json = await res.json();
  } catch (error) {
    // Cookie の値を含めないよう、例外の中身は名前だけを出す。打ち切り (締め切り) の後は試し直さない。
    const name = error instanceof Error ? error.name : "Error";
    return { ok: false, message: `pixiv から取得できない: ${name}`, retry: !signal.aborted };
  }
  // ログインが切れたアカウントへの応答の形 (状態と本文) は確認していないので、失敗はどれも次のアカウントで試し直す。
  // 削除された作品ではアカウントの数だけ余分に呼ぶが、まれなので、切れたアカウントを見分け損なうより安い。
  if (!isObject(json)) return { ok: false, message: "pixiv の応答の形が違う", retry: true };
  if (!res.ok || json.error !== false) {
    const message = isString(json.message) && json.message !== "" ? json.message : "";
    return { ok: false, message: message || `HTTP ${res.status}`, retry: true };
  }
  const body = parse(json.body);
  return body === null
    ? { ok: false, message: "pixiv の応答の形が違う", retry: false }
    : { ok: true, body, retry: false };
}

// アカウントの失敗は Workers Logs に残し、Cookie の入れ替えの目安にする。値ではなく PIXIV_COOKIES での順番 (1 始まり) を書く。
function warnSession(index: number, path: string, reason: string): void {
  console.warn(`pixiv のアカウント ${index + 1} で ${path} を取れない: ${reason}`);
}

// sessions を順に試す。試し直しを含めた全体を AJAX_TIMEOUT_MS で打ち切る。
// incomplete は、ログインしていれば取れたはずの項目 (年齢制限のある作品の画像の URL) が欠けた成功で、次のアカウントで試し直す。
// 最後まで欠けたままなら、欠けた成功を返す。
async function fetchAjax<T>(
  path: string,
  parse: (body: unknown) => T | null,
  sessions: string[],
  incomplete: (body: T) => boolean,
): Promise<FetchResult<T>> {
  const signal = AbortSignal.timeout(AJAX_TIMEOUT_MS);
  let partial: FetchResult<T> | null = null;
  let last: FetchResult<T> = { ok: false, message: "pixiv から取得できない" };
  for (const index of sessionOrder(sessions.length)) {
    const session = index === null ? null : (sessions[index] ?? null);
    const { retry, ...result } = await fetchAjaxOnce(path, parse, session, signal);
    if (result.ok) {
      if (!incomplete(result.body)) return result;
      if (index !== null) warnSession(index, path, "年齢制限のある作品の画像の URL が無い");
      partial ??= result;
    } else {
      if (index !== null) warnSession(index, path, result.message);
      last = result;
      if (!retry) break;
    }
    if (signal.aborted) break;
  }
  return partial ?? last;
}

// 要求した作品と違う作品の情報を、その作品のものとして使ったりキャッシュしたりしないよう、ID を照合する。
export function parseIllustFor(id: string): (body: unknown) => IllustBody | null {
  return (body) => {
    const illust = parseIllust(body);
    return illust !== null && illust.illustId === id ? illust : null;
  };
}

// 年齢制限のある作品で画像の URL が無いのは、ログインしていない取得への応答と見ている (未確認)。
function illustMissingImage(illust: IllustBody): boolean {
  return illust.xRestrict !== 0 && illust.urls.regular === null;
}

function pagesMissingImages(pages: PageBody[]): boolean {
  return pages.every((page) => page.urls.regular === null);
}

export function fetchIllust(id: string, sessions: string[]): Promise<FetchResult<IllustBody>> {
  return fetchAjax(`illust/${id}`, parseIllustFor(id), sessions, illustMissingImage);
}

export function fetchPages(id: string, sessions: string[]): Promise<FetchResult<PageBody[]>> {
  return fetchAjax(`illust/${id}/pages`, parsePages, sessions, pagesMissingImages);
}
