// i.pximg.net の画像の取得。
// pixiv の ajax が返した URL をそのまま取りに行かず、作品ページに使う img-master の master1200 (長辺 1200px の縮小版) だけを取る。
// 応答の URL を検めずに取ると、壊れた応答や想定外の応答で、原寸の大きな画像や pixiv の外を取りに行きうるため。

import { UPSTREAM_HEADERS } from "./pixiv";
import { tally } from "./stats";

export const PXIMG_ORIGIN = "https://i.pximg.net";

// ログインしたユーザーだけに公開された作品の画像は、ファイル名の作品 ID の後ろに「-」と 32 桁の 16 進が付く
// (2026-12-16 に 1 作品で確認した。ログインせずに 200 で取れた)。
const ALLOWED_PATH =
  /^img-master\/img\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/[1-9]\d{0,11}(?:-[0-9a-f]{32})?(?:_p\d{1,4})?_master1200\.(?:jpg|png)$/;

// 添付してよい画像の形式。master1200 は jpg か png である。
const ALLOWED_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png"]);

// 1 枚の取得を待つ時間。作品ごとの処理は同時に数件しか動かないので、遅い画像が枠を握り続けないよう区切る。
const IMAGE_TIMEOUT_MS = 10_000;
// 添付の上限は 1 ファイル 20 MiB (Discord の文書の Uploading Files) である。
// master1200 は 1 枚あたり数百 KB なので、上限より小さく置いて、超える画像は省く。
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export function isAllowedPximgPath(path: string): boolean {
  return ALLOWED_PATH.test(path);
}

// pixiv の ajax が返した画像の URL を、取得してよい path に変える。許さない URL は null。
// ファイル名の作品 ID が illustId と違う URL も許さない。年齢区分は返信する作品のものを使うので、
// 別の作品の画像が混ざると、その作品の年齢区分を確認せずに出すことになるため。
export function toPximgPath(url: string | null, illustId: string): string | null {
  if (url === null || !url.startsWith(`${PXIMG_ORIGIN}/`)) return null;
  const path = url.slice(PXIMG_ORIGIN.length + 1);
  if (!isAllowedPximgPath(path)) return null;
  const fileName = path.slice(path.lastIndexOf("/") + 1);
  return /^\d+/.exec(fileName)?.[0] === illustId ? path : null;
}

export interface FetchedImage {
  // 添付のファイル名。Media Gallery から attachment://<name> で指す。
  name: string;
  data: Uint8Array;
}

// path は toPximgPath が返したもの。取れなければ null を返し、呼び出し側はその画像を省く。
// maxBytes を超える画像は、本文を最後まで読まずに捨てる。
export async function fetchImage(
  path: string,
  maxBytes: number = MAX_IMAGE_BYTES,
): Promise<FetchedImage | null> {
  if (!isAllowedPximgPath(path)) return null;
  let res: Response;
  try {
    // リダイレクトに従うと許していない host や path に届きうるので、従わずに失敗とする。
    res = await fetch(`${PXIMG_ORIGIN}/${path}`, {
      headers: UPSTREAM_HEADERS,
      redirect: "manual",
      signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "不明";
    tally("image.failed.connect");
    console.warn(`pixiv の画像 ${logPath(path)} を取れない: 接続できない (${name})`);
    return null;
  }
  const contentType = (res.headers.get("Content-Type") ?? "").split(";")[0]?.trim() ?? "";
  // 応答のヘッダの値はログに出さず、固定の理由で分ける。
  const fail = async (name: string, reason: string): Promise<null> => {
    tally(`image.failed.${name}`);
    console.warn(`pixiv の画像 ${logPath(path)} を取れない: ${reason}`);
    await cancelBody(res);
    return null;
  };
  if (res.status !== 200) return fail(`http${res.status}`, `HTTP ${res.status}`);
  if (!ALLOWED_IMAGE_TYPES.has(contentType)) return fail("type", "画像の形式でない");
  if (res.body === null) return fail("noBody", "本文が無い");
  const declared = Number(res.headers.get("Content-Length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    tally("image.tooLarge");
    console.warn(`pixiv の画像 ${logPath(path)} を取らない: 上限の ${maxBytes} バイトを超える`);
    await cancelBody(res);
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      // ループを抜けると、ReadableStream の非同期の iterator が本文を取り消すので、残りは読まない。
      if (size > maxBytes) {
        tally("image.tooLarge");
        console.warn(`pixiv の画像 ${logPath(path)} を取らない: 上限の ${maxBytes} バイトを超える`);
        return null;
      }
      chunks.push(chunk);
    }
  } catch {
    tally("image.failed.read");
    console.warn(`pixiv の画像 ${logPath(path)} を取れない: 本文を読めない`);
    return null;
  }
  if (size === 0) {
    tally("image.failed.empty");
    console.warn(`pixiv の画像 ${logPath(path)} を取れない: 本文が空`);
    return null;
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  tally("image.fetched");
  return { name: path.slice(path.lastIndexOf("/") + 1).replace(SECRET_SUFFIX, ""), data };
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // 本文が既に壊れていても、画像を省くことに変わりはない。
  }
}

// ログインしたユーザーだけに公開された作品の画像のファイル名に付く 16 進 32 桁。画像の URL のうち推測できない部分で、
// URL が分かればログインせずに pixiv から画像を取れるので、ログにも、Discord に添付するファイル名にも出さない。
const SECRET_SUFFIX = /-[0-9a-f]{32}(?=_)/;

// ログに出す path。作品 ID、日時、ページは残し、どの画像かを分かるようにする。
export function logPath(path: string): string {
  return path.replace(SECRET_SUFFIX, "-<伏せた>");
}
