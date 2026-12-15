// 作品 1 件への返信の中身を作る。discord.js の型に依らないので、試験から直接呼べる。

import type { APIMessageTopLevelComponent } from "discord.js";

import type { Artwork, ArtworkLoader } from "./artwork";
import type { FetchedImage } from "./pximg";
import { fetchImage } from "./pximg";
import type { ReplyInput } from "./render";
import {
  buildContinuationComponents,
  buildReplyComponents,
  MAX_IMAGES,
  selectImages,
  showsFullContent,
} from "./render";
import type { ArtworkRef } from "./urls";

// 添付の上限は 1 ファイル 20 MiB (Discord の文書の Uploading Files)、メッセージを送る要求の全体で 25 MiB (Create Message) である。
// master1200 は 1 枚あたり数百 KB なので、上限より小さく置いて、超える画像は省く。
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 24 * 1024 * 1024;

export interface ChannelContext {
  // チャンネル (スレッドなら親のチャンネル) に今、年齢制限が付いているか。
  // 値ではなく関数で受け、画像を取り終えた後にもう一度読む。読めないときは false を返す。
  ageRestricted: () => Promise<boolean>;
  // bot がこのチャンネルでファイルを添付できるか。
  canAttach: boolean;
  // 返信を出させた人 (URL を貼った人か、メニューのコマンドを使った人) の利用者 ID。
  posterId: string;
}

export interface ReplyPayload {
  components: APIMessageTopLevelComponent[];
  files: FetchedImage[];
}

// 続きの 1 通。complete は、その続きに載せるはずの画像をすべて取れたか。
export interface ContinuationPart {
  payload: ReplyPayload;
  complete: boolean;
}

export interface Reply extends ReplyPayload {
  // 1 通目に載せるはずの画像をすべて取れたか。年齢制限や添付の権限で画像を出さないと決めた返信は true とする。
  complete: boolean;
  // 10 枚を超える分を 10 枚ずつ載せる続きの返信。順に呼び、null が返ったもの (画像を 1 枚も取れなかった、止めた) は送らない。
  // 呼んだときに画像を取るので、メモリに置く画像は 1 通分にとどまる。
  continuations: (() => Promise<ContinuationPart | null>)[];
}

// artwork は、その画像を出す返信に使う作品情報である。取得そのものには使わない (src/imageCache.ts)。
export type ImageFetcher = (
  path: string,
  maxBytes: number,
  artwork: Artwork,
) => Promise<FetchedImage | null>;

// 作品情報を取れなければ null を返し、返信しない。削除、非公開、全体公開でない作品、pixiv に届かないときがここに来る。
export async function buildReply(
  ref: ArtworkRef,
  loader: ArtworkLoader,
  ctx: ChannelContext,
  fetchImg: ImageFetcher = fetchImage,
): Promise<Reply | null> {
  const artwork = await loader.load(ref.id);
  if (artwork === null) return null;
  const adult = await ctx.ageRestricted();
  const reply = await compose(ref, artwork, ctx, adult, fetchImg);
  // 画像を取るあいだ (最大で数十秒) にチャンネルの年齢制限が外されたら、年齢制限の無いチャンネルとして組み直す。
  // この確認から Discord が受け付けるまで (discord.js の送信の順番待ちと 429 の後の送り直しを含む) に外された場合は防げない。
  // Discord の API には、チャンネルの状態を条件にした送信が無いため。
  if (adult && !showsFullContent(artwork.illust, false) && !(await ctx.ageRestricted())) {
    return compose(ref, artwork, ctx, false, fetchImg);
  }
  return reply;
}

async function compose(
  ref: ArtworkRef,
  artwork: Artwork,
  ctx: ChannelContext,
  adult: boolean,
  fetchImg: ImageFetcher,
): Promise<Reply> {
  // ページの数で区切らない。選ぶページは pixiv の一覧と作品のページ数を超えない (selectImages)。
  // 持ち主が、ページの多い作品はまれと見て、すべてのページを出すことを選んだ。
  const selection = selectImages(artwork.illust, artwork.pages, ref.page, Number.POSITIVE_INFINITY);
  let imagesWithheld: ReplyInput["imagesWithheld"] = null;
  if (!showsFullContent(artwork.illust, adult)) imagesWithheld = "age";
  else if (!ctx.canAttach) imagesWithheld = "permission";

  const batches: string[][] = [];
  for (let i = 0; i < selection.paths.length; i += MAX_IMAGES) {
    batches.push(selection.paths.slice(i, i + MAX_IMAGES));
  }
  const files =
    imagesWithheld === null ? await fetchBatch(batches[0] ?? [], artwork, fetchImg) : [];
  const input: ReplyInput = {
    artwork,
    selection: { ...selection, paths: batches[0] ?? [] },
    attachedNames: files.map((f) => f.name),
    imagesWithheld,
    posterId: ctx.posterId,
    continued: imagesWithheld === null && batches.length > 1,
  };
  const rest = imagesWithheld === null ? batches.slice(1) : [];
  // 続きは 1 通目と同じ作品情報から選んだ画像を載せる。作品情報を読み直さないのは、読み直した一覧で選び直すと、
  // ページの位置が 1 通目とずれ、欠けや重なりを見分けられなくなるため。年齢区分の古さは、1 通目と同じく作品情報の
  // 保存の期間 (10 分) と送るあいだの時間までである。
  // 年齢制限のある作品は、続きごとにチャンネルの年齢制限を読み直し、外されていたら、その続きと以後の続きを出さない。
  let stopped = false;
  const continuations = rest.map((paths) => async (): Promise<ContinuationPart | null> => {
    if (stopped) return null;
    const batch = await fetchBatch(paths, artwork, fetchImg);
    if (!showsFullContent(artwork.illust, false) && !(await ctx.ageRestricted())) {
      stopped = true;
      return null;
    }
    if (batch.length === 0) return null;
    return {
      payload: {
        components: buildContinuationComponents(
          artwork.illust,
          batch.map((f) => f.name),
          ctx.posterId,
        ),
        files: batch,
      },
      complete: batch.length === paths.length,
    };
  });
  // ページ番号の無い URL では、ページの一覧が作品のページ数より短いか取れずに表紙だけになったときも、出し切れなかったとする。
  const expected = selection.selectedPage === null ? artwork.illust.pageCount : 1;
  const complete =
    imagesWithheld !== null ||
    (!selection.gaps &&
      selection.paths.length === expected &&
      files.length === (batches[0]?.length ?? 0));
  return { components: buildReplyComponents(input, adult), files, complete, continuations };
}

// 1 通分の画像を取る。1 枚の上限と 1 通の合計の上限を超える画像は省く。
async function fetchBatch(
  paths: string[],
  artwork: Artwork,
  fetchImg: ImageFetcher,
): Promise<FetchedImage[]> {
  const files: FetchedImage[] = [];
  let total = 0;
  for (const path of paths) {
    const remaining = MAX_TOTAL_IMAGE_BYTES - total;
    if (remaining <= 0) break;
    // 順に取る。並べて取ると、全体の上限で省く画像を決める前に、省く画像まで取ってしまうため。
    // eslint-disable-next-line no-await-in-loop
    const image = await fetchImg(path, Math.min(MAX_IMAGE_BYTES, remaining), artwork);
    if (image === null) continue;
    total += image.data.byteLength;
    files.push(image);
  }
  return files;
}
