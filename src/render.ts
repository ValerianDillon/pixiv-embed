// 作品情報から bot の返信 (Components V2 のメッセージ) を組み立てる純粋関数。
// 上限は Discord の文書による: 1 通の添付は 10 ファイルまで、Media Gallery も 10 枚まで、Text Display の文字は 1 通の全体で 4000 文字まで。

import type { APIMessageTopLevelComponent } from "discord.js";
import { ButtonStyle, ComponentType } from "discord.js";

import type { Artwork } from "./artwork";
import type { IllustBody, PageBody } from "./pixiv";
import { PIXIV_ORIGIN } from "./pixiv";
import { toPximgPath } from "./pximg";

export const MAX_IMAGES = 10;
export const TEXT_MAX_CHARS = 4000;
// 削除のボタンの custom_id。後ろに返信を出させた人 (URL を貼った人か、メニューのコマンドを使った人) の利用者 ID を付け、
// 押した人がその人かを確認する。複数の返信に分けた作品では、最後の返信のボタンにだけ、1 通目の返信の ID と作品 ID も
// 付け、押されたら 1 通目からそのボタンの返信までの、同じ作品の返信をまとめて消す。
export const DELETE_BUTTON_PREFIX = "pixiv-embed:delete:";

// 複数の返信に分けた作品の、まとめて消す範囲。
export interface ReplyGroup {
  firstId: string;
  artworkId: string;
}

export interface DeleteTarget {
  posterId: string;
  group: ReplyGroup | null;
}

const SNOWFLAKE = /^\d{1,20}$/;

// custom_id から、押せる人と消す範囲を読む。形が違えば null を返す。
export function parseDeleteId(customId: string): DeleteTarget | null {
  if (!customId.startsWith(DELETE_BUTTON_PREFIX)) return null;
  const [posterId = "", firstId, artworkId, ...rest] = customId
    .slice(DELETE_BUTTON_PREFIX.length)
    .split(":");
  if (!SNOWFLAKE.test(posterId) || rest.length > 0) return null;
  if (firstId === undefined && artworkId === undefined) return { posterId, group: null };
  if (firstId === undefined || artworkId === undefined) return null;
  if (!SNOWFLAKE.test(firstId) || !SNOWFLAKE.test(artworkId)) return null;
  return { posterId, group: { firstId, artworkId } };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) {
      return safeFromCodePoint(Number.parseInt(name.slice(2), 16), whole);
    }
    if (name.startsWith("#")) return safeFromCodePoint(Number.parseInt(name.slice(1), 10), whole);
    const key = name.toLowerCase();
    return Object.hasOwn(NAMED_ENTITIES, key) ? (NAMED_ENTITIES[key] ?? whole) : whole;
  });
}

function safeFromCodePoint(code: number, fallback: string): string {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
    ? String.fromCodePoint(code)
    : fallback;
}

// pixiv の作品説明 (illustComment) は HTML なので、改行を残して平文にする。
export function commentToText(html: string): string {
  const text = html.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "");
  return decodeEntities(text)
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// 文字数 (UTF-16 の長さ) で切り、切ったときは末尾に … を付ける。サロゲートペアは割らない。
// Discord の 4000 文字の数え方を確認していないので、コードポイントより多く数える UTF-16 の長さで収める。
export function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > maxChars - 1) break;
    out += ch;
  }
  return `${out}…`;
}

const MARKDOWN_SYMBOL = /[\\*_~`|[\]()<>#-]/g;
// URL の中の対になった括弧 (Wikipedia の …/Example_(disambiguation) など) は URL に含め、対にならない括弧で URL を終える。
const URL_IN_TEXT = /https?:\/\/(?:[^\s<>()[\]]|\([^\s<>()[\]]*\))+/g;

function escapeSymbols(text: string): string {
  // 行頭の「1. 」は番号付きのリストになるので、点も打ち消す。
  return text.replace(MARKDOWN_SYMBOL, "\\$&").replace(/^(\s*\d+)\./gm, "$1\\.");
}

// Discord の markdown で意味を持つ記号を、バックスラッシュで打ち消す。作品名やタグの記号を書式として解釈させないため。
// 本文の URL は打ち消さない。バックスラッシュが入ると URL がそこで切れ、リンクにならなくなるため。
// URL の直後の括弧は打ち消す。
export function escapeMarkdown(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    out += escapeSymbols(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return out + escapeSymbols(text.slice(last));
}

// リンクのラベル ([...]) の中は URL も含めてすべて打ち消す。ラベルの中の URL はリンクにならなくてよく、] でラベルが閉じるのを防ぐ。
export function escapeLinkLabel(text: string): string {
  return escapeSymbols(text);
}

export function restrictionLabel(illust: IllustBody): string | null {
  if (illust.xRestrict === 0) return null;
  if (illust.xRestrict === 1) return "R-18";
  if (illust.xRestrict === 2) return "R-18G";
  return "年齢制限あり";
}

export interface ImageSelection {
  // 取りに行く画像の path (toPximgPath の値)。並びは作品のページの順。
  paths: string[];
  // ページ指定が効いたときの 1 始まりのページ番号。
  selectedPage: number | null;
  // 選んだページのうち、URL の欠けで取りに行けないものがあるか。あれば paths は先頭から続いていない。
  gaps: boolean;
}

// pages は複数ページの作品の一覧で、1 枚の作品か取得に失敗したときは null。
// 作品のページ数を超える page や、使える pages がなくて選べない page は、指定がないものとして扱う。
export function selectImages(
  illust: IllustBody,
  pages: PageBody[] | null,
  page: number | null,
  limit: number = MAX_IMAGES,
): ImageSelection {
  const cover = { url: illust.urls.regular };
  // 保存した一覧が古く、今の作品のページ数より長いことがあるので、ページ数で切る。
  const listed = (pages ?? []).slice(0, illust.pageCount);
  // 使える URL が 1 ページも無い一覧は、取れなかった一覧と同じく表紙だけにし、ページ指定も効かせない。
  const usable = listed.some((p) => toPximgPath(p.urls.regular, illust.illustId) !== null);
  const sources: { url: string | null }[] = usable
    ? listed.map((p) => ({ url: p.urls.regular }))
    : [cover];
  // 一覧の 1 ページ目の URL が欠けていても、作品情報の表紙 (1 ページ目と同じ画像) で補う。
  if (toPximgPath(sources[0]?.url ?? null, illust.illustId) === null) sources[0] = cover;
  // 使える一覧があれば、一覧が作品のページ数より短くてもページ数までの番号を受け、一覧に無いページは画像なしにする。
  const lastPage = usable ? illust.pageCount : sources.length;
  const selectedPage = page !== null && page >= 1 && page <= lastPage ? page : null;
  // 一覧に無いページを指定されたときも、そのページを URL の無い 1 枚として数え、欠けとして扱う。
  const selected =
    selectedPage !== null ? [sources[selectedPage - 1] ?? { url: null }] : sources.slice(0, limit);
  const paths: string[] = [];
  for (const src of selected) {
    const path = toPximgPath(src.url, illust.illustId);
    if (path !== null) paths.push(path);
  }
  return { paths, selectedPage, gaps: paths.length < selected.length };
}

// 画像を出すかの判断。年齢制限のある作品の画像と説明文とタグは、年齢制限の付いたチャンネルでだけ出す。
// Discord のコミュニティガイドラインは、性的に露骨な内容の投稿を年齢制限の付いたチャンネルに限っている。
// bot が投稿するので、その投稿の責任は bot と持ち主のアカウントにかかる。
// 年齢制限の無いチャンネルでも作品名、作者、リンクは出し、作品があることは隠さない。
export function showsFullContent(illust: IllustBody, ageRestrictedChannel: boolean): boolean {
  return illust.xRestrict === 0 || ageRestrictedChannel;
}

export interface ReplyInput {
  artwork: Artwork;
  selection: ImageSelection;
  // 添付する画像のファイル名。selection.paths のうち取れたものだけで、並びは paths と同じ。
  attachedNames: string[];
  // 画像を出さなかった理由。null なら、selection の画像を出そうとした。
  imagesWithheld: "age" | "permission" | null;
  // 返信を出させた人の利用者 ID。削除のボタンに入れる。
  posterId: string;
  // 1 通に入らない分を続きの返信で出すか。取れなかった続きは送らないので、通数は書かない。
  continued: boolean;
}

function notesLine(input: ReplyInput): string {
  const { illust } = input.artwork;
  const { selection, attachedNames, imagesWithheld } = input;
  const notes: string[] = [];
  const rating = restrictionLabel(illust);
  if (rating !== null) notes.push(rating);
  if (illust.illustType === 2) notes.push("うごイラ (1 枚目の静止画)");
  if (illust.aiType === 2) notes.push("AI 生成作品");
  const shown = attachedNames.length;
  if (illust.pageCount > 1) {
    if (imagesWithheld !== null) notes.push(`全 ${illust.pageCount} 枚`);
    else if (selection.selectedPage !== null)
      notes.push(
        `全 ${illust.pageCount} 枚中 ${selection.selectedPage} 枚目${shown === 0 ? " (画像を取得できなかった)" : ""}`,
      );
    else if (input.continued) notes.push(`全 ${illust.pageCount} 枚 (続きは別の返信で表示)`);
    else if (illust.pageCount > shown && shown > 0) {
      const contiguous = !selection.gaps && shown === selection.paths.length;
      notes.push(`全 ${illust.pageCount} 枚 (${contiguous ? "最初の " : ""}${shown} 枚を表示)`);
    } else notes.push(`全 ${illust.pageCount} 枚`);
  }
  if (imagesWithheld === "age")
    notes.push("画像、説明文、タグは年齢制限のあるチャンネルでのみ表示する");
  else if (imagesWithheld === "permission") notes.push("このチャンネルではファイルを添付できない");
  else if (shown === 0 && selection.selectedPage === null) notes.push("画像を取得できなかった");
  // 補足はこのモジュールが作る固定の文言と数だけなので、打ち消さない。
  return notes.join(" · ");
}

// 並び (サイト名、作者名、作品名) と文字の大きさは、Discord が pixiv の URL に付ける埋め込みに合わせる。
// 作者名をリンクにしないのは、markdown のリンクは青で表示され、埋め込みの通常の文字色の太字の作者名に合わせられないため。
function heading(illust: IllustBody): string {
  const url = `${PIXIV_ORIGIN}/artworks/${illust.illustId}`;
  return `-# pixiv\n**${escapeSymbols(illust.userName)}**\n### [${escapeLinkLabel(illust.illustTitle)}](${url})`;
}

function bodyText(illust: IllustBody): string {
  const tags = illust.tags.tags.map((t) => `#${t.tag}`).join(" ");
  return [commentToText(illust.illustComment), tags].filter((part) => part.length > 0).join("\n\n");
}

// 本文 (説明文とタグ) は、見出しと補足を除いた残りの文字数に収まるよう、打ち消す前の文字で切り詰める。
// 打ち消した後に切ると、記号の前のバックスラッシュだけが残って、末尾の … を打ち消すことがあるため。
export function replyText(input: ReplyInput, ageRestrictedChannel: boolean): string {
  const { illust } = input.artwork;
  const head = [heading(illust), notesLine(input)].filter((part) => part.length > 0).join("\n");
  if (!showsFullContent(illust, ageRestrictedChannel)) return head;
  const body = bodyText(illust);
  if (body === "") return head;
  let budget = TEXT_MAX_CHARS - head.length - 2;
  while (budget > 0) {
    const text = `${head}\n\n${escapeMarkdown(truncateChars(body, budget))}`;
    if (text.length <= TEXT_MAX_CHARS) return text;
    budget -= 100;
  }
  return head;
}

export function buildReplyComponents(
  input: ReplyInput,
  ageRestrictedChannel: boolean,
): APIMessageTopLevelComponent[] {
  const container: APIMessageTopLevelComponent = {
    type: ComponentType.Container,
    components: [
      { type: ComponentType.TextDisplay, content: replyText(input, ageRestrictedChannel) },
    ],
  };
  if (input.attachedNames.length > 0) {
    container.components.push({
      type: ComponentType.MediaGallery,
      items: input.attachedNames.map((name) => ({ media: { url: `attachment://${name}` } })),
    });
  }
  return [container, deleteRow(input.posterId)];
}

export function deleteRow(
  posterId: string,
  group: ReplyGroup | null = null,
): APIMessageTopLevelComponent {
  const suffix = group === null ? "" : `:${group.firstId}:${group.artworkId}`;
  return {
    type: ComponentType.ActionRow,
    components: [
      {
        type: ComponentType.Button,
        style: ButtonStyle.Secondary,
        label: "削除",
        custom_id: `${DELETE_BUTTON_PREFIX}${posterId}${suffix}`,
      },
    ],
  };
}

// 返信の最後のコンポーネント (削除のボタンの行) を row に置き換える。null なら外す。
// 複数の返信に分けた作品では、ボタンを最後の返信にだけ付けるため。
export function withDeleteRow(
  components: APIMessageTopLevelComponent[],
  row: APIMessageTopLevelComponent | null,
): APIMessageTopLevelComponent[] {
  const body = components.slice(0, -1);
  return row === null ? body : [...body, row];
}

// 続きを送り終える前に止めた作品の、最後に送る短い返信。削除のボタンを、送った返信の最後に置くために送る。
export function buildTailComponents(
  illust: IllustBody,
  posterId: string,
  group: ReplyGroup,
): APIMessageTopLevelComponent[] {
  const url = `${PIXIV_ORIGIN}/artworks/${illust.illustId}`;
  return [
    {
      type: ComponentType.Container,
      components: [
        {
          type: ComponentType.TextDisplay,
          content: `-# [${escapeLinkLabel(illust.illustTitle)}](${url}) のページを、すべては出せなかった`,
        },
      ],
    },
    deleteRow(posterId, group),
  ];
}

// 1 通に入らない分を載せる続きの返信。作品名だけを書き、作品の本文は 1 通目に任せる。
export function buildContinuationComponents(
  illust: IllustBody,
  attachedNames: string[],
  posterId: string,
): APIMessageTopLevelComponent[] {
  const url = `${PIXIV_ORIGIN}/artworks/${illust.illustId}`;
  return [
    {
      type: ComponentType.Container,
      components: [
        {
          type: ComponentType.TextDisplay,
          content: `-# [${escapeLinkLabel(illust.illustTitle)}](${url}) の続き`,
        },
        {
          type: ComponentType.MediaGallery,
          items: attachedNames.map((name) => ({ media: { url: `attachment://${name}` } })),
        },
      ],
    },
    deleteRow(posterId),
  ];
}
