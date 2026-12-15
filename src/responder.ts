// 作品 1 件への返信の中身を作る。discord.js の型に依らないので、試験から直接呼べる。

import type { APIMessageTopLevelComponent } from "discord.js";

import type { Artwork, ArtworkLoader } from "./artwork";
import type { FetchedImage } from "./pximg";
import { fetchImage } from "./pximg";
import type { ReplyInput } from "./render";
import { buildReplyComponents, selectImages, showsFullContent } from "./render";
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
  // URL を貼った人の利用者 ID。
  posterId: string;
}

export interface ReplyPayload {
  components: APIMessageTopLevelComponent[];
  files: FetchedImage[];
}

// xRestrict は、その画像を出す作品の今の年齢区分である。取得そのものには使わない (src/imageCache.ts)。
export type ImageFetcher = (
  path: string,
  maxBytes: number,
  xRestrict: number,
) => Promise<FetchedImage | null>;

// 作品情報を取れなければ null を返し、返信しない。削除、非公開、全体公開でない作品、pixiv に届かないときがここに来る。
export async function buildReply(
  ref: ArtworkRef,
  loader: ArtworkLoader,
  ctx: ChannelContext,
  fetchImg: ImageFetcher = fetchImage,
): Promise<ReplyPayload | null> {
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
): Promise<ReplyPayload> {
  const selection = selectImages(artwork.illust, artwork.pages, ref.page);
  let imagesWithheld: ReplyInput["imagesWithheld"] = null;
  if (!showsFullContent(artwork.illust, adult)) imagesWithheld = "age";
  else if (!ctx.canAttach) imagesWithheld = "permission";

  const files: FetchedImage[] = [];
  if (imagesWithheld === null) {
    let total = 0;
    for (const path of selection.paths) {
      const remaining = MAX_TOTAL_IMAGE_BYTES - total;
      if (remaining <= 0) break;
      // 順に取る。並べて取ると、全体の上限で省く画像を決める前に、省く画像まで取ってしまうため。
      // eslint-disable-next-line no-await-in-loop
      const image = await fetchImg(
        path,
        Math.min(MAX_IMAGE_BYTES, remaining),
        artwork.illust.xRestrict,
      );
      if (image === null) continue;
      total += image.data.byteLength;
      files.push(image);
    }
  }
  const input: ReplyInput = {
    artwork,
    selection,
    attachedNames: files.map((f) => f.name),
    imagesWithheld,
    posterId: ctx.posterId,
  };
  return { components: buildReplyComponents(input, adult), files };
}
