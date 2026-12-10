// メッセージの本文から pixiv の作品 URL を取り出す。

import { isIllustId } from "./pixiv";

// 1 つのメッセージで応える作品の数。同じメッセージに多くの URL を並べて、取得と送信を一度に大量に起こさせないため。
export const MAX_ARTWORKS_PER_MESSAGE = 3;

export interface ArtworkRef {
  id: string;
  // 1 始まりのページ番号 (/artworks/<id>/<page>)。指定が無ければ null。
  page: number | null;
}

export interface ExtractedLinks {
  artworks: ArtworkRef[];
  // 本文の URL のうち、応える作品のものでないものがあるか。元のメッセージの埋め込みを消してよいかの判断に使う。
  hasOtherLinks: boolean;
}

// Discord がリンクとして扱う URL。末尾の句読点は Discord と同じく URL に含めない。
const URL_PATTERN = /https?:\/\/[^\s<>"]+[^\s<>".,:;!?'"\])}]/g;

const PIXIV_HOSTS = new Set(["www.pixiv.net", "pixiv.net"]);
const ARTWORK_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2,4})?\/)?artworks\/(\d+)(?:\/(\d+))?\/?$/;

function parseArtworkUrl(raw: string): ArtworkRef | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!PIXIV_HOSTS.has(url.hostname)) return null;
  const match = ARTWORK_PATH.exec(url.pathname);
  if (match !== null) {
    const id = match[1] ?? "";
    if (!isIllustId(id)) return null;
    const pageText = match[2];
    const page = pageText === undefined ? null : Number(pageText);
    return { id, page: page !== null && page >= 1 && page <= 9999 ? page : null };
  }
  // 旧形式の URL (member_illust.php?mode=medium&illust_id=<id>)。
  if (url.pathname === "/member_illust.php") {
    const id = url.searchParams.get("illust_id");
    if (id !== null && isIllustId(id)) return { id, page: null };
  }
  return null;
}

// <URL> と ||URL|| は、貼った人が埋め込みを出さない、または中身を隠すと決めた URL なので応えない。
// インラインのコードとコードブロックの中の URL も、リンクにならないので応えない。
function hiddenRanges(content: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const pattern of [
    /```[\s\S]*?```/g,
    /`[^`\n]+`/g,
    /\|\|[\s\S]*?\|\|/g,
    /<https?:\/\/[^\s>]+>/g,
  ]) {
    for (const match of content.matchAll(pattern)) {
      ranges.push([match.index, match.index + match[0].length]);
    }
  }
  return ranges;
}

export function extractLinks(content: string): ExtractedLinks {
  const hidden = hiddenRanges(content);
  const artworks: ArtworkRef[] = [];
  let hasOtherLinks = false;
  for (const match of content.matchAll(URL_PATTERN)) {
    const start = match.index;
    // 隠した URL も「ほかのリンク」に数える。||URL|| にも Discord はぼかした埋め込みを付けるので、元の埋め込みを消すと巻き込むため。
    if (hidden.some(([from, to]) => start >= from && start < to)) {
      hasOtherLinks = true;
      continue;
    }
    const ref = parseArtworkUrl(match[0]);
    if (ref === null) {
      hasOtherLinks = true;
      continue;
    }
    // 同じ作品の URL が並んでいたら、最初の 1 つだけに応える。
    if (artworks.some((a) => a.id === ref.id)) continue;
    if (artworks.length >= MAX_ARTWORKS_PER_MESSAGE) {
      hasOtherLinks = true;
      continue;
    }
    artworks.push(ref);
  }
  return { artworks, hasOtherLinks };
}
