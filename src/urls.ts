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
  // 1 つのメッセージで応える数を超えて省いた作品の数 (同じ作品は 1 つと数える)。
  omitted: number;
}

// URL に使える ASCII の文字の並び。pixiv の作品 URL は ASCII だけなので、続く全角の句読点や、
// **URL** のような書式の記号 (* と |) を URL に含めない。末尾の句読点、閉じ括弧、_URL_ と ~~URL~~ の記号は後で除く。
const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()+,;=%]+/g;
const TRAILING_PUNCTUATION = /[.,:;!?'")\]_~]+$/;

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
// コードの中の || や < は書式にならないので、コードの範囲を空白で埋めてからスポイラーと <URL> を探す。
function hiddenRanges(content: string): [number, number][] {
  const ranges: [number, number][] = [];
  let masked = content;
  for (const pattern of [/```[\s\S]*?```/g, /``[^\n]+?``/g, /`[^`\n]+`/g]) {
    for (const match of masked.matchAll(pattern)) {
      const end = match.index + match[0].length;
      ranges.push([match.index, end]);
      masked = masked.slice(0, match.index) + " ".repeat(match[0].length) + masked.slice(end);
    }
  }
  for (const pattern of [/\|\|[\s\S]*?\|\|/g, /<https?:\/\/[^\s>]+>/g]) {
    for (const match of masked.matchAll(pattern)) {
      ranges.push([match.index, match.index + match[0].length]);
    }
  }
  return ranges;
}

// URL_PATTERN が拾わない URL (ドメインが ASCII でない https://例え.jp/ など) を見つけるための、URL の始まり。
const URL_START = /https?:\/\//g;
// Discord は https の無い招待リンクにも埋め込みを付ける。
const BARE_INVITE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\//i;

export function extractLinks(content: string): ExtractedLinks {
  const hidden = hiddenRanges(content);
  const artworks: ArtworkRef[] = [];
  const omitted = new Set<string>();
  // URL_PATTERN が拾わない URL にも Discord は埋め込みを付けうるので、ほかのリンクとして数える。
  const matched = new Set([...content.matchAll(URL_PATTERN)].map((m) => m.index));
  let hasOtherLinks =
    [...content.matchAll(URL_START)].some((m) => !matched.has(m.index)) ||
    BARE_INVITE.test(content);
  for (const match of content.matchAll(URL_PATTERN)) {
    const start = match.index;
    // 隠した URL も「ほかのリンク」に数える。||URL|| にも Discord はぼかした埋め込みを付けるので、元の埋め込みを消すと巻き込むため。
    if (hidden.some(([from, to]) => start >= from && start < to)) {
      hasOtherLinks = true;
      continue;
    }
    const ref = parseArtworkUrl(match[0].replace(TRAILING_PUNCTUATION, ""));
    if (ref === null) {
      hasOtherLinks = true;
      continue;
    }
    // 同じ作品の URL が並んでいたら、最初の 1 つだけに応える。ページの違う URL は、応えないリンクとして数える。
    const same = artworks.find((a) => a.id === ref.id);
    if (same !== undefined) {
      if (same.page !== ref.page) hasOtherLinks = true;
      continue;
    }
    if (artworks.length >= MAX_ARTWORKS_PER_MESSAGE) {
      hasOtherLinks = true;
      omitted.add(ref.id);
      continue;
    }
    artworks.push(ref);
  }
  return { artworks, hasOtherLinks, omitted: omitted.size };
}
