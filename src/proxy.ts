// i.pximg.net の画像の代理取得で許す path。
// 開いた中継にしないため、作品ページの埋め込みに使う img-master の master1200 (長辺 1200px の縮小版) だけを許す。
// img-original (原寸) やサムネイル (c/... の切り抜き) は埋め込みに要らないので許さない。

export const PXIMG_ORIGIN = "https://i.pximg.net";
export const PROXY_PREFIX = "/img/";

const ALLOWED_PATH =
  /^img-master\/img\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/([1-9]\d{0,11})(?:_p\d{1,4})?_master1200\.(?:jpg|png)$/;

// 代理取得で返してよい画像の形式。master1200 は jpg か png である。
export const ALLOWED_IMAGE_TYPES: readonly string[] = ["image/jpeg", "image/png"];

export function isAllowedPximgPath(path: string): boolean {
  return ALLOWED_PATH.test(path);
}

// 許す path から作品 ID を取り出す。許さない path は null。
export function illustIdFromPath(path: string): string | null {
  return ALLOWED_PATH.exec(path)?.[1] ?? null;
}

// pixiv の ajax が返した画像の URL を、このサービスの代理取得の path に変える。許さない URL は null。
export function toProxyPath(url: string | null): string | null {
  if (url === null || !url.startsWith(`${PXIMG_ORIGIN}/`)) return null;
  const path = url.slice(PXIMG_ORIGIN.length + 1);
  return isAllowedPximgPath(path) ? `${PROXY_PREFIX}${path}` : null;
}
