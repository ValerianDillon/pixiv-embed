// pixiv の ajax の応答の型と取得。型は 2026-12-09 に実測した JSON (test/fixtures/) から、使う項目だけを書いた。

export const PIXIV_ORIGIN = "https://www.pixiv.net";

// pixiv の画像 (i.pximg.net) は Referer に加えて User-Agent も見ており、curl の既定の UA には 403 を返した。
// ブラウザを装わず、名乗った UA で ajax と画像の両方が 200 になることを確かめている。
export const UPSTREAM_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (compatible; pixiv-embed/0.1; +https://github.com/ValerianDillon/pixiv-embed)",
  Referer: `${PIXIV_ORIGIN}/`,
} as const;

export type IllustType = 0 | 1 | 2; // 0 イラスト、1 漫画、2 うごイラ
export type XRestrict = 0 | 1 | 2; // 0 全年齢、1 R-18、2 R-18G

export interface IllustUrls {
  regular: string | null;
  original: string | null;
}

export interface IllustTag {
  tag: string;
}

export interface IllustBody {
  illustId: string;
  illustTitle: string;
  illustComment: string;
  illustType: IllustType;
  xRestrict: XRestrict;
  aiType: number; // 2 が AI 生成
  createDate: string;
  userId: string;
  userName: string;
  width: number;
  height: number;
  pageCount: number;
  urls: IllustUrls;
  tags: { tags: IllustTag[] };
}

export interface PageBody {
  urls: { regular: string | null; original: string | null };
  width: number;
  height: number;
}

interface AjaxResponse<T> {
  error: boolean;
  message: string;
  body: T;
}

export type FetchResult<T> = { ok: true; body: T } | { ok: false; status: number; message: string };

export function isIllustId(id: string): boolean {
  return /^[1-9][0-9]{0,11}$/.test(id);
}

async function fetchAjax<T>(path: string): Promise<FetchResult<T>> {
  const res = await fetch(`${PIXIV_ORIGIN}/ajax/${path}`, {
    headers: { ...UPSTREAM_HEADERS, Accept: "application/json" },
  });
  let json: AjaxResponse<T>;
  try {
    // Workers の res.json() は型引数を取るが bun は取らないので、unknown を経て型を付ける。
    const parsed: unknown = await res.json();
    json = parsed as AjaxResponse<T>;
  } catch {
    return { ok: false, status: res.status, message: "pixiv の応答が JSON でない" };
  }
  if (!res.ok || json.error) {
    return { ok: false, status: res.status, message: json.message || `HTTP ${res.status}` };
  }
  return { ok: true, body: json.body };
}

export function fetchIllust(id: string): Promise<FetchResult<IllustBody>> {
  return fetchAjax<IllustBody>(`illust/${id}`);
}

export function fetchPages(id: string): Promise<FetchResult<PageBody[]>> {
  return fetchAjax<PageBody[]>(`illust/${id}/pages`);
}
