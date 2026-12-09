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
  xRestrict: number; // 0 全年齢、1 R-18、2 R-18G。ほかの値は制限ありとして扱う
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

// ヘッダの値をログに出すときは、英数字と一部の記号だけを 60 文字まで残す。上流の任意の文字列をそのまま出さないため。
function headerForLog(res: Response, name: string): string {
  const value = res.headers.get(name);
  return value === null ? "なし" : value.replaceAll(/[^\w./+;= -]/g, "").slice(0, 60);
}

// 失敗の理由を Workers Logs に出す。pixiv のエラーの本文や例外の文言は出さず、状態とヘッダだけを出す。
// 本番の Worker から取れないときに、pixiv の前段の Cloudflare が弾いたのか (cf-mitigated、HTML の 403)、作品が無いのかを見分けるため。
async function fetchAjax<T>(
  path: string,
  parse: (body: unknown) => T | null,
): Promise<FetchResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${PIXIV_ORIGIN}/ajax/${path}`, {
      headers: { ...UPSTREAM_HEADERS, Accept: "application/json" },
      signal: AbortSignal.timeout(AJAX_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "不明";
    console.warn(`pixiv の ${path} を取れない: 接続できない (${name})`);
    return { ok: false, message: "pixiv に接続できない" };
  }
  // cf-mitigated と cf-error-type は、Cloudflare が自分で応答を作ったときに付ける。pixiv が返した応答には無い。
  const detail = `HTTP ${res.status}、Content-Type: ${headerForLog(res, "Content-Type")}、cf-mitigated: ${headerForLog(res, "cf-mitigated")}、cf-error-type: ${headerForLog(res, "cf-error-type")}`;
  let text: string;
  try {
    text = await res.text();
  } catch {
    console.warn(`pixiv の ${path} を取れない: 応答の本文を読めない (${detail})`);
    return { ok: false, message: "pixiv の応答を読めない" };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    console.warn(`pixiv の ${path} を取れない: 応答が JSON でない (${detail})`);
    return { ok: false, message: "pixiv の応答が JSON でない" };
  }
  if (!isObject(json)) {
    console.warn(`pixiv の ${path} を取れない: 応答の形が違う (${detail})`);
    return { ok: false, message: "pixiv の応答の形が違う" };
  }
  if (!res.ok || json.error !== false) {
    // pixiv の前段の Cloudflare は、拒否を JSON で返すとき数値の error_code を付ける。pixiv 自身のエラーには無い。
    const code = isNumber(json.error_code) ? `、error_code: ${json.error_code}` : "";
    // pixiv 自身の応答は error を真偽値で持つ。持たなければ、pixiv の前段など別のところが作った応答である。
    const shape = typeof json.error === "boolean" ? "pixiv の形" : "pixiv の形でない";
    console.warn(`pixiv の ${path} を取れない: エラーの応答 (${detail}、${shape}${code})`);
    return { ok: false, message: `HTTP ${res.status}` };
  }
  const body = parse(json.body);
  if (body === null) {
    console.warn(`pixiv の ${path} を取れない: 作品情報の形が違う (${detail})`);
    return { ok: false, message: "pixiv の応答の形が違う" };
  }
  return { ok: true, body };
}

// 要求した作品と違う作品の情報を、その作品のものとして使ったりキャッシュしたりしないよう、ID を照合する。
export function parseIllustFor(id: string): (body: unknown) => IllustBody | null {
  return (body) => {
    const illust = parseIllust(body);
    return illust !== null && illust.illustId === id ? illust : null;
  };
}

export function fetchIllust(id: string): Promise<FetchResult<IllustBody>> {
  return fetchAjax(`illust/${id}`, parseIllustFor(id));
}

export function fetchPages(id: string): Promise<FetchResult<PageBody[]>> {
  return fetchAjax(`illust/${id}/pages`, parsePages);
}
