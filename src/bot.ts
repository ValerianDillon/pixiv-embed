// Discord の Gateway からメッセージと、メッセージのメニューのコマンドを受け、pixiv の作品 URL に返信する。

import type {
  APIMessage,
  APIMessageTopLevelComponent,
  ButtonInteraction,
  GuildMember,
  GuildTextBasedChannel,
  Message,
  MessageApplicationCommandData,
  MessageContextMenuCommandInteraction,
  MessageReplyOptions,
  PermissionsBitField,
  RateLimitData,
  REST,
  User,
} from "discord.js";
import {
  ActivityType,
  ApplicationCommandType,
  ApplicationIntegrationType,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  InteractionContextType,
  MessageFlags,
  MessagePayload,
  Options,
  Partials,
  PermissionFlagsBits,
  RESTEvents,
  Routes,
} from "discord.js";

import type { ArtworkLoader } from "./artwork";
import { cachingFetcher } from "./imageCache";
import { UserRateLimit, WorkQueue } from "./limits";
import { fetchImage } from "./pximg";
import type { ReplyGroup } from "./render";
import { DELETE_BUTTON_PREFIX, deleteRow, parseDeleteId } from "./render";
import type { ImageFetcher, Reply, ReplyPayload } from "./responder";
import { buildReply } from "./responder";
import { tally } from "./stats";
import type { ArtworkRef, ExtractedLinks } from "./urls";
import { extractLinks, MAX_ARTWORKS_PER_MESSAGE } from "./urls";

// 制限の数は、持ち主のサーバでの利用 (数人が時々貼る) に余裕を持たせた値である。
// 同時に動かす作品の処理の数と、待たせる数。
const CONCURRENCY = 3;
const MAX_WAITING = 20;
// 1 人の利用者が 1 分に応えさせられる作品の数。
const USER_LIMIT = 10;
const USER_WINDOW_MS = 60 * 1000;
// 期限を過ぎた回数の記録を捨てる間隔。記録は期限の後、最長でこの時間だけ残る (docs/privacy.md)。
const SWEEP_INTERVAL_MS = 60 * 1000;
// 元のメッセージの埋め込みを消す要求を送ってから、後から付く埋め込みを見張る時間。この時間だけメッセージと作品の ID を持つ
// (docs/privacy.md)。
// 埋め込みが付くまでの時間の上限は Discord の文書に無いので、数秒で付く普通の場合に余裕を持たせた値である。
const EMBED_WATCH_MS = 30 * 1000;
// 1 回の返信の後に消し直す回数の上限。消す要求も更新の通知を起こすので、Discord が埋め込みを消さずに通知だけを返しても、
// 要求を繰り返さないため。
const MAX_RESUPPRESS = 3;

// メンションによる通知をすべて止め、返信先の人への通知も止める。
// pixiv の作品名や本文の @everyone や @here は、Markdown の打ち消しでは止まらないため。
const NO_MENTIONS = { parse: [], repliedUser: false } as const;

const THREAD_TYPES: ReadonlySet<unknown> = new Set([
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]);

// 年齢制限の読み取り (スレッドでは親のチャンネルを含めて) の締め切り。
const AGE_CHECK_TIMEOUT_MS = 5000;

function withDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const aborted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  return Promise.race([promise, aborted]);
}

// 年齢制限は、discord.js の cache ではなく、そのたびに Discord の API の応答そのものから読む。cache は Gateway の再接続の
// あいだの変更をまだ受け取っていないことがあり、チャンネルの種類を変えると object も置き換わる。
// client.channels.fetch は force でも応答を cache の object に重ねるので、応答に nsfw が無いと古い値が残る。
// nsfw が true でないとき、読めないとき (チャンネルが消された、API が失敗した、締め切りを過ぎた) は、年齢制限が無いものとして扱う。
// 締め切りは、Discord の 429 で読み取りが長く待たされ、作業の枠を埋めてほかのチャンネルへの返信まで止めるのを防ぐ。
// discord.js の REST は 429 の後の待ちを signal で打ち切らないので、待ちそのものを締め切りで見切る。
export async function fetchAgeRestricted(
  rest: Pick<REST, "get">,
  channelId: string,
  timeoutMs: number = AGE_CHECK_TIMEOUT_MS,
): Promise<boolean> {
  const signal = AbortSignal.timeout(timeoutMs);
  const get = (id: string) => withDeadline(rest.get(Routes.channel(id), { signal }), signal);
  try {
    const current = await get(channelId);
    if (typeof current !== "object" || current === null) return false;
    if (!("type" in current) || !THREAD_TYPES.has(current.type)) {
      return "nsfw" in current && current.nsfw === true;
    }
    // スレッドは親のチャンネルの年齢制限に従う。
    if (!("parent_id" in current) || typeof current.parent_id !== "string") return false;
    const parent = await get(current.parent_id);
    return (
      typeof parent === "object" && parent !== null && "nsfw" in parent && parent.nsfw === true
    );
  } catch {
    tally("ageCheck.failed");
    return false;
  }
}

// 返信 1 通。deleteButton は削除のボタンの行で、付けない返信では null。
export function replyOptions(
  payload: ReplyPayload,
  deleteButton: APIMessageTopLevelComponent | null,
): MessageReplyOptions {
  return {
    components: deleteButton === null ? [payload.body] : [payload.body, deleteButton],
    // 複製せずに、取った画像の領域をそのまま渡す。
    files: payload.files.map((f) => ({
      attachment: Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength),
      name: f.name,
    })),
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: NO_MENTIONS,
  };
}

// 返信 1 件の送信 (送信の制限の待ちと送り直しを含む) の締め切り。1 枚あたり数百 KB の画像を 10 枚送るのに足りる長さにする。
const SEND_TIMEOUT_MS = 20_000;
// これより長く待たせる Discord の送信の制限は、待たずに失敗させる。
const MAX_RATE_LIMIT_WAIT_MS = 5000;

// 送信の制限の 1 回の待ちが長いときは、待たずに失敗させる。discord.js の REST は待つあいだ、送る画像を持ち続けるため。
// 待ち時間は retryAfter で見る。429 の応答の timeToReset は、まだ余裕のあるルートの制限の残り時間であることがある。
export function rejectLongRateLimit(data: RateLimitData): boolean {
  return data.retryAfter > MAX_RATE_LIMIT_WAIT_MS;
}

// 返信を送る。message.reply は signal を受け取らず、discord.js の REST は 429 の後の待ちと送り直しを回数の上限なく
// 続けるので、送信の制限を受けたチャンネルへの返信が作業の枠を持ち続け、ほかのチャンネルへの返信まで止める。
// そこで message.reply と同じ本文を作り、REST に締め切りの signal と一緒に渡す。締め切りの後の送り直しは、signal が
// 止めた fetch として送らずに失敗する。
// 返信が作業の枠を持つのは、REST の要求が終わるまでとする。締め切りで枠だけを空けると、REST が待ちのあいだ画像を
// 持ち続け、枠の数を超えて画像がメモリに残るため。締め切りの後も、その時点の待ち (チャンネルの制限の待ちに全体の制限の
// 待ちが続くときは、その両方) が終わるまでは枠を持つが、1 回の待ちは 5 秒以下に抑えている。
export async function postReply(
  message: Message,
  options: MessageReplyOptions,
  timeoutMs: number = SEND_TIMEOUT_MS,
): Promise<string> {
  const payload = MessagePayload.create(message, options, {
    reply: { messageReference: message, failIfNotExists: options.failIfNotExists },
  });
  const { body, files } = await payload.resolveBody().resolveFiles();
  // AbortSignal.timeout を使わず、送り終えたらタイマーを止める。AbortSignal.timeout では、送り終えた本文 (画像) が締め切り
  // まで GC で回収されず、続けて送るとメモリに積み上がった (2026-12-16 に、5 MB の返信を 60 通続けて送った直後の GC の後の
  // RSS が、AbortSignal.timeout で 387 MB、止めるタイマーで 79 MB と実測した。保持の経路は確認していない)。
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("送信の締め切りを過ぎた", "TimeoutError")),
    timeoutMs,
  );
  try {
    const created = (await message.client.rest.post(Routes.channelMessages(message.channelId), {
      body,
      files: files ?? undefined,
      signal: controller.signal,
    })) as { id: string };
    return created.id;
  } catch (error) {
    // discord.js は中断の理由を渡さない。送信中と、送信の制限の待ちの後の中断は AbortError、同じチャンネルへの前の送信を
    // 待つあいだの中断はただの Error になる。どちらも、ログで時間切れと分かるよう、締め切りのエラーに直す。
    throw controller.signal.aborted ? controller.signal.reason : error;
  } finally {
    clearTimeout(timer);
    // 送るたびに GC を走らせる。続けて送ると、送り終えた画像の回収が追いつかずにメモリが積み上がる
    // (2026-12-16 に、1 通 24 MB の返信を 60 通続けて送り、最大 RSS が GC を走らせないと 1.36 GB になると実測した)。
    Bun.gc(true);
  }
}

// Discord の API が 401 を返すと、discord.js は REST のトークンを消し、以後の要求をすべて送らずに失敗させる。
// Gateway は接続したままで client.isReady() も true のままなので、/health では分からない。401 を受けたら handler を呼び、
// 呼び出し側が終了して、動かしている環境に起動し直させる。
export function onUnauthorized(client: Client, handler: () => void): void {
  client.rest.on(RESTEvents.Response, (request, response) => {
    // 応答は複製して渡されるので、読まない本文を捨てる。
    if (response.body instanceof ReadableStream) void response.body.cancel();
    // トークンを付けない要求 (interaction への応答) の 401 では、discord.js はトークンを消さない。
    if (response.status === 401 && request.data.auth === true) handler();
  });
}

// ログに出すエラーの種類。Discord の API のエラーは、エラーコードで表す。
function errorName(error: unknown): string {
  // 中断と締め切りのエラー (DOMException) の code は、名前ごとに決まった古い番号 (TimeoutError は 23) で、読んでも分からない。
  if (error instanceof DOMException) return error.name;
  if (typeof error === "object" && error !== null && "code" in error) return String(error.code);
  return error instanceof Error ? error.name : "不明";
}

// Discord が権限の不足で送信を拒否したときのエラーコード (Missing Access、Missing Permissions)。
const DENIED_CODES = new Set(["50001", "50013"]);

// 続きを送り終える前に止めた作品に、削除のボタンを付けた短い返信を送る。失敗しても作品の返信は送れているので、記録だけする。
// 元のメッセージが消されていても送る。消されたために続きを止めたときに、送った返信を消す手段が無くなるため。このとき Discord は、
// 返信ではない普通のメッセージとして送るので、deleteButton は元のメッセージの ID を持つものにする。
async function postTail(
  message: Message,
  body: APIMessageTopLevelComponent,
  deleteButton: APIMessageTopLevelComponent,
): Promise<void> {
  try {
    await postReply(message, {
      ...replyOptions({ body, files: [] }, deleteButton),
      failIfNotExists: false,
    });
    tally("tail.sent");
  } catch (error) {
    tally("tail.failed");
    console.warn(`削除のボタンの返信を送れない (${errorName(error)})`);
  }
}

// 複数の返信に分けた作品の返信を探すときに読む、チャンネルのメッセージの数の上限 (100 件ずつ読む)。
// 1 作品の返信は最大で 20 通ほど (200 ページ) で、そのあいだに書かれたメッセージを含めても足りる量にする。
const GROUP_SCAN_PAGES = 5;

interface GroupQuery {
  channelId: string;
  group: ReplyGroup;
  // 押されたボタンの返信。範囲の終わりで、最後に消す。
  lastId: string;
  botId: string;
  // 作品の返信が返信している、元のメッセージ。
  originalId: string;
}

export interface FoundGroup {
  // 見つけた返信の ID (古い順)。
  ids: string[];
  // 押された返信まで読めたか。押された返信が読んだ中に無かったとき (読む回数の上限で止まった、履歴を読む権限が無く
  // Discord が空の一覧を返した) は false。
  complete: boolean;
}

// 1 通目から押された返信までの、bot が同じ元のメッセージに返した返信の ID を探す。
// メッセージは送り手と返信先を見るためだけに読み、保存しない。
export async function collectGroup(rest: Pick<REST, "get">, q: GroupQuery): Promise<FoundGroup> {
  const last = BigInt(q.lastId);
  const ids: string[] = [];
  let after = (BigInt(q.group.firstId) - 1n).toString();
  for (let page = 0; page < GROUP_SCAN_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const batch = (await rest.get(Routes.channelMessages(q.channelId), {
      query: new URLSearchParams({ after, limit: "100" }),
    })) as APIMessage[];
    const sorted = batch.toSorted((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    for (const m of sorted) {
      if (BigInt(m.id) > last) return { ids, complete: false };
      if (m.author.id === q.botId && m.message_reference?.message_id === q.originalId)
        ids.push(m.id);
      if (m.id === q.lastId) return { ids, complete: true };
    }
    const newest = sorted.at(-1);
    if (newest === undefined || batch.length < 100) return { ids, complete: false };
    after = newest.id;
  }
  return { ids, complete: false };
}

// 削除のボタン。返信を出させた人 (URL を貼った人か、メニューのコマンドを使った人) と、チャンネルでメッセージの管理の
// 権限を持つ人だけが押せる。複数の返信に分けた作品では、同じ作品の返信をまとめて消す。
async function handleDelete(interaction: ButtonInteraction): Promise<void> {
  const target = parseDeleteId(interaction.customId);
  if (target === null) return;
  const { posterId } = target;
  const allowed =
    interaction.user.id === posterId ||
    interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages) === true;
  if (!allowed) {
    tally("delete.denied");
    await interaction.reply({
      content: "削除できるのは、この返信を出させた人と、メッセージの管理の権限を持つ人だけである。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferUpdate();
  const { channelId, id: pressedId } = interaction.message;
  const originalId = target.group?.originalId ?? interaction.message.reference?.messageId;
  let others: string[] = [];
  // 押された返信は、ほかの返信をすべて見つけて消せたときだけ消す。作品の返信で削除のボタンを持つのは押された返信だけ
  // なので、残りを消せないまま消すと、利用者が残りを消す手段が無くなる。
  // 元のメッセージの ID が、ボタンにも、押された返信の返信先にも無いときは、まとめて消す範囲を決められないので、探せなかったとする。
  let found = target.group === null;
  if (target.group !== null && originalId !== undefined) {
    try {
      const group = await collectGroup(interaction.client.rest, {
        channelId,
        group: target.group,
        lastId: pressedId,
        botId: interaction.client.user.id,
        originalId,
      });
      others = group.ids.filter((id) => id !== pressedId);
      found = group.complete;
    } catch (error) {
      found = false;
      tally("delete.groupFailed");
      console.warn(`同じ作品の返信を探せない (${errorName(error)})`);
    }
  }
  let failed = found ? 0 : 1;
  for (const id of others) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await interaction.client.rest.delete(Routes.channelMessage(channelId, id));
    } catch (error) {
      failed += 1;
      console.warn(`返信を削除できない (${errorName(error)})`);
    }
  }
  try {
    // 押された返信は最後に消す。途中で失敗したときに、ボタンを残してもう一度押せるようにするため。
    if (failed > 0) throw new Error("ほかの返信を消せなかった");
    // interaction.message.delete() は、再起動の後に cache に無いスレッドでは API を呼ばずに失敗するので、API で直接消す。
    await interaction.client.rest.delete(Routes.channelMessage(channelId, pressedId));
    tally("delete.done");
  } catch (error) {
    tally("delete.failed");
    // ロックしてアーカイブしたスレッドなど、bot が消せない場所では、押した人にそれを伝える。
    console.warn(`返信を削除できない (${errorName(error)})`);
    await interaction.followUp({
      content: found
        ? "この返信を削除できなかった。ロックしたスレッドでは、メッセージの管理とスレッドの管理の権限を持つ人が、Discord の画面から削除できる。"
        : "この作品のほかの返信をすべては見つけられなかったので、この返信は残した。メッセージの管理の権限を持つ人が、Discord の画面から削除できる。",
      flags: MessageFlags.Ephemeral,
    });
  }
}

// メッセージを右クリックしたときの「アプリ」のメニューに出すコマンド。bot が自動で応えなかったメッセージ
// (送信の制限で省いた、bot が入る前に貼られた、bot のメッセージ) にも、利用者が返信を出させられる。
// サーバの中だけで使える。DM では年齢制限を確認できないため。
export const EMBED_COMMAND: MessageApplicationCommandData = {
  type: ApplicationCommandType.Message,
  name: "pixiv の埋め込みを出す",
  contexts: [InteractionContextType.Guild],
  integrationTypes: [ApplicationIntegrationType.GuildInstall],
};

export interface AnswerOutcome {
  // メッセージの中の、応える作品の数。
  found: number;
  // 返信を送った作品の数。
  answered: number;
  // 1 人が 1 分に応えさせられる数を超えて、応えなかった作品の数。
  limited: number;
  // 1 つのメッセージで応える数を超えて、found に入れなかった作品の数。
  omitted: number;
  // 1 通目は送ったが、出すはずの画像を出し切れなかった作品の数 (answered に含む)。
  incomplete: number;
}

// コマンドを使った人にだけ見える、結果の通知。
// メッセージのすべての作品に返信したときは null を返し、何も伝えない。返信そのものが結果を示すため。
export function describeOutcome(outcome: AnswerOutcome): string | null {
  if (outcome.answered === outcome.found && outcome.omitted === 0 && outcome.incomplete === 0)
    return null;
  const total = outcome.found + outcome.omitted;
  const lines = [`${total} 件の作品のうち、${outcome.answered} 件に返信した。`];
  if (outcome.omitted > 0)
    lines.push(
      `1 つのメッセージで応えるのは最初の ${MAX_ARTWORKS_PER_MESSAGE} 作品までなので、${outcome.omitted} 件を省いた。`,
    );
  if (outcome.limited > 0)
    lines.push(
      `1 人が 1 分に出せる作品は ${USER_LIMIT} 件までなので、${outcome.limited} 件を省いた。`,
    );
  if (outcome.incomplete > 0)
    lines.push(`${outcome.incomplete} 件の作品は、すべてのページを出せなかった。`);
  if (outcome.found - outcome.answered - outcome.limited > 0)
    lines.push("残りは、作品を取れなかったか、混み合っていたか、返信を送れなかった。");
  return lines.join("\n");
}

// bot がこのチャンネルで返信を送れるか。送れないチャンネルでは送信を試みない。無効な要求の上限は IP ごとに数えられ、
// 同じ出口の IP を使う別のクライアントがありうるので、失敗する送信を繰り返さない。返信には、元のメッセージの履歴を読む権限が要る。
function canReply(channel: GuildTextBasedChannel, perms: Readonly<PermissionsBitField>): boolean {
  const send = channel.isThread()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages;
  if (!perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, send]))
    return false;
  // ロックされたスレッドには、スレッドの管理の権限が無いと送れない。
  return !(
    channel.isThread() &&
    channel.locked === true &&
    !perms.has(PermissionFlagsBits.ManageThreads)
  );
}

// 1 つのメッセージに応えるあいだの、bot の権限。
interface LivePermissions {
  couldAttachAtStart: boolean;
  canAttach: () => boolean;
  canSend: (withFiles: boolean) => boolean;
  canSuppressEmbeds: () => boolean;
}

// 送るたびに、権限を discord.js の cache から求め直す。
// 作品を順に処理し、ページの多い作品は続きを送るのに時間がかかるので、処理の始めの権限は古くなりうる。
// 送れなくなったチャンネルに送信を試みないため。
// 添付と埋め込みの抑制は、処理の始めの権限 (initial) と今の権限の両方にあるときだけ使う。メニューでは、Discord が
// interaction で伝えた権限のほうが cache より新しいことがある。処理のあいだに与えられたこの 2 つの権限は、次に応えるときから使う。
function trackPermissions(
  message: Message<true>,
  initial: Readonly<PermissionsBitField>,
): LivePermissions {
  // チャンネルが cache から消えると message.channel は null になる。
  const live = (): Readonly<PermissionsBitField> | null => {
    const me = message.client.user as User | null;
    const channel = message.channel as GuildTextBasedChannel | null;
    return me === null || channel === null ? null : channel.permissionsFor(me);
  };
  const couldAttachAtStart = initial.has(PermissionFlagsBits.AttachFiles);
  const canAttach = (): boolean =>
    couldAttachAtStart && live()?.has(PermissionFlagsBits.AttachFiles) === true;
  return {
    couldAttachAtStart,
    canAttach,
    canSend: (withFiles) => {
      const perms = live();
      return perms !== null && canReply(message.channel, perms) && (!withFiles || canAttach());
    },
    // チャンネルを見る権限が無ければ、Discord はほかの権限も無いものとして扱う。
    canSuppressEmbeds: () =>
      initial.has(PermissionFlagsBits.ManageMessages) &&
      live()?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageMessages]) === true,
  };
}

// 1 作品への返信の結果。partial は、1 通目は送ったが、出すはずの画像を出し切れなかったもの。画像を出さないと決めた返信は、処理のあいだに添付の権限を外された場合を除いて complete とする。
type Delivery = "none" | "partial" | "complete";

// 1 通目に続く返信を順に送り、最後の 1 通に、1 通目からまとめて消すボタンを付ける。続きの画像をすべて出せたら true を返す。
// 1 通目と同じ作業の枠の中で呼ぶ。枠を空けると、続きの画像を抱えた送信が枠の数を超えて積み上がるため。
async function sendContinuations(
  message: Message<true>,
  ref: ArtworkRef,
  reply: Reply,
  requesterId: string,
  firstId: string,
  permissions: LivePermissions,
): Promise<boolean> {
  let complete = true;
  let buttonPlaced = false;
  // 送信の権限が無いと Discord が拒否したら、短い返信も送らない (送れないチャンネルには送信を試みない)。
  let denied = false;
  try {
    // 権限は、画像を取る前 (取っても送れないなら取らない) と、取った後の送る直前の両方で確認する。
    while (reply.hasMoreContinuations()) {
      if (!permissions.canSend(true)) {
        complete = false;
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      const step = await reply.nextContinuation();
      if (step.done) break;
      const { part } = step;
      if (part === null) {
        complete = false;
        continue;
      }
      if (!part.complete) complete = false;
      if (!permissions.canSend(true)) {
        complete = false;
        break;
      }
      const last = !reply.hasMoreContinuations();
      // eslint-disable-next-line no-await-in-loop
      await postReply(
        message,
        replyOptions(part.payload, last ? deleteRow(requesterId, { firstId }) : null),
      );
      tally("continuation.sent");
      buttonPlaced = last;
    }
  } catch (error) {
    // 続きの送信に失敗したら、残りの続きを送らない。
    complete = false;
    denied = DENIED_CODES.has(errorName(error));
    tally("continuation.failed");
    console.warn(`作品 ${ref.id} に続きの返信を送れない (${errorName(error)})`);
  }
  // 続きを送り終える前に止めたときは、削除のボタンを付けた短い返信を最後に送る。送れなければ (送信の権限が無い
  // チャンネルには送信を試みない)、送った返信はメッセージの管理の権限を持つ人が Discord の画面から消す。
  if (!buttonPlaced) {
    if (!denied && permissions.canSend(false)) {
      await postTail(
        message,
        reply.tail,
        deleteRow(requesterId, { firstId, originalId: message.id }),
      );
    } else tally("tail.skipped");
  }
  return complete;
}

export interface BotDeps {
  loader: ArtworkLoader;
  fetchImage?: ImageFetcher;
  // 利用者の一覧に出すバージョン (Release の tag)。無ければ何も出さない。
  version?: string;
}

// 埋め込みの見張りで、応えた作品かを比べる値。ページの違う URL は、extractLinks と同じく別のリンクとして扱う。
function refKey(ref: ArtworkRef): string {
  return `${ref.id}/${ref.page}`;
}

export function createClient(deps: BotDeps): Client {
  const client = new Client({
    // 接続のあとに ClientUser#setActivity で設定すると、接続し直して新しいセッションを始めたときの IDENTIFY に載らず、表示が消える。
    // ClientOptions に置くと、discord.js が新しいセッションを始めるたびに IDENTIFY に載せる。
    ...(deps.version
      ? { presence: { activities: [{ name: deps.version, type: ActivityType.Watching }] } }
      : {}),
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    // 受け取ったメッセージと、その送り手の利用者とメンバーを discord.js に保持させない。保持するのは、権限を求めるのに要る
    // サーバ、チャンネル、ロールと、bot 自身である。既定ではメッセージを
    // チャンネルごとに 200 件、送り手を上限なく保持し、pixiv の URL の無いメッセージのものも残る。
    // MessageCreate は保持しなくても届く。bot 自身のメンバーは、チャンネルの権限を求めるのに要るので残す。
    // メッセージを保持しないので、これが無いと discord.js は MessageUpdate を出さない。
    partials: [Partials.Message],
    // 送り直した要求を Discord が同じ返信と見分けられるよう、返信ごとに nonce を付けて、重複を受け付けないようにさせる。
    enforceNonce: true,
    rest: { rejectOnRateLimit: rejectLongRateLimit },
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0,
      // 接続する前は client.user が null なので、比べずに保持しない。
      UserManager: {
        maxSize: 0,
        keepOverLimit: (user: User) => user.id === (user.client.user as User | null)?.id,
      },
      GuildMemberManager: {
        maxSize: 0,
        keepOverLimit: (member: GuildMember) =>
          member.id === (member.client.user as User | null)?.id,
      },
      // サーバに入ったときに届く、通話の参加者、スレッドの参加者、イベントの作成者なども、bot は使わないので保持しない。
      VoiceStateManager: 0,
      ThreadMemberManager: 0,
      GuildScheduledEventManager: 0,
      PresenceManager: 0,
    }),
  });
  const queue = new WorkQueue(CONCURRENCY, MAX_WAITING);
  const rate = new UserRateLimit(USER_LIMIT, USER_WINDOW_MS);
  // 返信している元のメッセージの ID。1 つのメッセージには同時に 1 つの処理だけが返信する。削除のボタンは、1 通目から
  // 最後の返信までの、同じ元のメッセージへの bot の返信をまとめて消すので、別の処理 (別の利用者がメニューで出させた
  // 返信) が間に入ると、その返信も消してしまうため。
  const answering = new Set<string>();
  // 埋め込みを消した元のメッセージの ID ごとの、bot が応えた作品とページと、消し直せる残りの回数。メッセージそのものは持たない。
  const watched = new Map<
    string,
    { answered: ReadonlySet<string>; left: number; timer: NodeJS.Timeout }
  >();
  setInterval(() => rate.sweep(), SWEEP_INTERVAL_MS).unref();
  const fetchImg = deps.fetchImage ?? cachingFetcher(fetchImage);

  // 同じメッセージにほかの処理が返信していなければ answer を呼ぶ。返信しているなら null を返す。
  async function answerAlone(
    message: Message<true>,
    links: ExtractedLinks,
    requesterId: string,
    perms: Readonly<PermissionsBitField>,
  ): Promise<AnswerOutcome | null> {
    if (answering.has(message.id)) {
      tally("message.busy");
      return null;
    }
    answering.add(message.id);
    try {
      return await answer(message, links, requesterId, perms);
    } finally {
      answering.delete(message.id);
    }
  }

  // 1 作品に返信する。失敗しても投げない。同じメッセージの残りの作品を諦めないため。
  async function answerArtwork(
    message: Message<true>,
    ref: ArtworkRef,
    requesterId: string,
    permissions: LivePermissions,
  ): Promise<Delivery> {
    try {
      // 添付の権限も作品ごとに読み直す。前の作品の続きを送るあいだに外されうるため。
      const canAttach = permissions.canAttach();
      const reply = await buildReply(
        ref,
        deps.loader,
        { ageRestricted: () => fetchAgeRestricted(client.rest, message.channelId), canAttach },
        fetchImg,
      );
      if (reply === null) {
        tally("artwork.unavailable");
        return "none";
      }
      if (!permissions.canSend(reply.files.length > 0)) {
        tally("artwork.permissionLost");
        console.warn(`作品 ${ref.id} に返信しない: 送信の権限が無くなった`);
        return "none";
      }
      // 削除のボタンは、作品の返信の最後の 1 通にだけ付ける。続きがあれば 1 通目には付けず、最後の続き (止めたときは
      // 最後に送る短い返信) に、1 通目からまとめて消すボタンを付ける。
      const continued = reply.hasMoreContinuations();
      // 1 通目の画像は、送った後に参照を残さない。続きを送るあいだも持ち続けないため。
      const firstId = await postReply(
        message,
        replyOptions(
          { body: reply.body, files: reply.files.splice(0) },
          continued ? null : deleteRow(requesterId),
        ),
      );
      tally("reply.sent");
      const allSent =
        !continued ||
        (await sendContinuations(message, ref, reply, requesterId, firstId, permissions));
      // 処理の始めには添付できたのに外された作品は、画像を出さないと決めた返信でも出し切れなかったとする。
      const attachLost = permissions.couldAttachAtStart && !canAttach;
      return allSent && reply.complete && !attachLost ? "complete" : "partial";
    } catch (error) {
      tally("reply.failed");
      console.warn(`作品 ${ref.id} に返信できない (${errorName(error)})`);
      return "none";
    }
  }

  // メッセージの作品に返信する。requesterId は、回数を数え、返信の削除のボタンを押せる人である。
  // perms は処理の始めの bot の権限で、メニューでは Discord が interaction に付けた権限である。
  async function answer(
    message: Message<true>,
    links: ExtractedLinks,
    requesterId: string,
    perms: Readonly<PermissionsBitField>,
  ): Promise<AnswerOutcome> {
    const outcome: AnswerOutcome = {
      found: links.artworks.length,
      answered: 0,
      limited: 0,
      omitted: links.omitted,
      incomplete: 0,
    };
    const permissions = trackPermissions(message, perms);
    for (const ref of links.artworks) {
      if (!rate.take(requesterId)) {
        outcome.limited += 1;
        tally("artwork.limited");
        continue;
      }
      // 作業の中で代入するので、型を初めの値に狭めない。
      let delivery = "none" as Delivery;
      // 作品の順に返信が並ぶよう、1 つのメッセージの作品は順に処理する。
      // eslint-disable-next-line no-await-in-loop
      const accepted = await queue.run(async () => {
        delivery = await answerArtwork(message, ref, requesterId, permissions);
      });
      if (!accepted) {
        tally("artwork.queueFull");
        console.warn(`作品 ${ref.id} に応えない: 待ち行列があふれた`);
      }
      if (delivery !== "none") outcome.answered += 1;
      if (delivery === "partial") {
        outcome.incomplete += 1;
        tally("artwork.incomplete");
      }
    }

    // pixiv 自身の埋め込みは 1 枚目を切り抜いて出し、bot の返信と重なる。
    // SUPPRESS_EMBEDS はメッセージのすべての埋め込みを消すので、リンクがすべて bot が応えた作品だったときだけ付ける。
    // bot と webhook のメッセージ (メニューのコマンドでだけ応える) は、本文のリンクと関係の無い埋め込みを自分で付けうるので消さない。
    if (
      !message.author.bot &&
      message.webhookId === null &&
      outcome.answered > 0 &&
      outcome.answered === outcome.found &&
      outcome.incomplete === 0 &&
      !links.hasOtherLinks &&
      permissions.canSuppressEmbeds()
    ) {
      // 要求の応答より先に埋め込みの付いた通知が届きうるので、要求の前から見張る。
      watchEmbeds(message.id, links.artworks);
      try {
        await message.suppressEmbeds(true);
        tally("embed.suppressed");
      } catch (error) {
        unwatchEmbeds(message.id);
        tally("embed.suppressFailed");
        console.warn(`元のメッセージの埋め込みを消せない (${errorName(error)})`);
      }
    }
    return outcome;
  }

  function unwatchEmbeds(id: string): void {
    clearTimeout(watched.get(id)?.timer);
    watched.delete(id);
  }

  function watchEmbeds(id: string, artworks: readonly ArtworkRef[]): void {
    unwatchEmbeds(id);
    const timer = setTimeout(() => watched.delete(id), EMBED_WATCH_MS);
    timer.unref();
    watched.set(id, {
      answered: new Set(artworks.map(refKey)),
      left: MAX_RESUPPRESS,
      timer,
    });
  }

  // Discord は URL の埋め込みをメッセージの後から作る。作り終える前に SUPPRESS_EMBEDS を付けると、要求が成功しても、
  // 後から埋め込みが付くことがある (https://github.com/discord/discord-api-docs/issues/4442)。付いたら消し直す。
  // フラグの有無は見ない。同じ Issue で、フラグの付いたメッセージにも埋め込みが残ると報告されているため。
  async function handleUpdate(message: Message): Promise<void> {
    const watch = watched.get(message.id);
    if (watch === undefined || message.embeds.length === 0 || !message.inGuild()) return;
    // 投稿した人が本文を書き換えて、bot が応えていないリンクを足していたら、その埋め込みは消さない。
    const links = extractLinks(message.content);
    if (links.hasOtherLinks || links.artworks.some((a) => !watch.answered.has(refKey(a)))) return;
    const me = client.user;
    const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageMessages];
    if (me === null || message.channel.permissionsFor(me)?.has(needed) !== true) return;
    watch.left -= 1;
    if (watch.left === 0) unwatchEmbeds(message.id);
    try {
      await message.suppressEmbeds(true);
      tally("embed.resuppressed");
    } catch (error) {
      // 要求を待つあいだに、メニューのコマンドの返信が新しい見張りを始めていたら、それは続ける。
      if (watched.get(message.id) === watch) unwatchEmbeds(message.id);
      tally("embed.suppressFailed");
      console.warn(`元のメッセージに後から付いた埋め込みを消せない (${errorName(error)})`);
    }
  }

  async function handleMessage(message: Message): Promise<void> {
    // bot、webhook、システムのメッセージと DM には応えない。DM は年齢制限を付けられないため。
    if (message.author.bot || message.webhookId !== null || message.system || !message.inGuild())
      return;
    const links = extractLinks(message.content);
    if (links.artworks.length === 0) return;
    const me = client.user;
    if (me === null) return;
    tally("message.received");
    const perms = message.channel.permissionsFor(me);
    if (perms === null || !canReply(message.channel, perms)) {
      tally("message.cannotReply");
      return;
    }
    tally("artwork.omitted", links.omitted);
    await answerAlone(message, links, message.author.id, perms);
  }

  // メニューのコマンド。自動の返信と違い、bot と webhook のメッセージにも応える。使った人が選んだメッセージだからである。
  // 返信できなかった理由は使った人にだけ見える応答で伝え、作品への返信は自動の返信と同じく、元のメッセージへの返信として送る。
  async function handleEmbedCommand(
    interaction: MessageContextMenuCommandInteraction,
  ): Promise<void> {
    // 応答は 3 秒以内に要るので、作品を取る前に「考え中」を返す。
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    tally("menu.used");
    const message = interaction.targetMessage;
    const links = extractLinks(message.content);
    let text: string | null;
    // チャンネルを先に見る。チャンネルが discord.js の cache に無いと、その種類 (スレッドか、ロックされているか) を
    // 確認できず、送れるかを決められないので、URL の有無より先に送れないと伝える。
    if (
      interaction.channel === null ||
      !interaction.channel.isTextBased() ||
      interaction.channel.isDMBased() ||
      !message.inGuild() ||
      !canReply(interaction.channel, interaction.appPermissions)
    ) {
      text = "bot がこのチャンネルに返信を送れない。";
    } else if (message.system) {
      // システムのメッセージ (参加の通知など) には、Discord が返信を受け付けない。
      text = "このメッセージには返信できない。";
    } else if (links.artworks.length === 0) {
      text = "このメッセージには、応えられる pixiv の作品の URL が無い。";
    } else {
      tally("artwork.omitted", links.omitted);
      const outcome = await answerAlone(
        message,
        links,
        interaction.user.id,
        interaction.appPermissions,
      );
      text =
        outcome === null
          ? "このメッセージには今ほかの返信を出しているので、終わってから使う。"
          : describeOutcome(outcome);
    }
    // コマンドには 3 秒以内に応答が要るので「考え中」は返したが、知らせることが無ければ、それを消して何も残さない。
    if (text === null) await interaction.deleteReply();
    else await interaction.editReply({ content: text, allowedMentions: NO_MENTIONS });
  }

  client.on(Events.MessageCreate, (message) => {
    handleMessage(message).catch((error: unknown) => {
      console.warn(`メッセージを処理できない (${errorName(error)})`);
    });
  });
  client.on(Events.MessageUpdate, (_old, message) => {
    handleUpdate(message).catch((error: unknown) => {
      console.warn(`メッセージの更新を処理できない (${errorName(error)})`);
    });
  });
  client.on(Events.InteractionCreate, (interaction) => {
    if (
      interaction.isMessageContextMenuCommand() &&
      interaction.commandName === EMBED_COMMAND.name
    ) {
      handleEmbedCommand(interaction).catch((error: unknown) => {
        console.warn(`メニューのコマンドに応えられない (${errorName(error)})`);
      });
      return;
    }
    if (!interaction.isButton() || !interaction.customId.startsWith(DELETE_BUTTON_PREFIX)) return;
    handleDelete(interaction).catch((error: unknown) => {
      console.warn(`返信を削除できない (${errorName(error)})`);
    });
  });
  client.once(Events.ClientReady, (ready) => {
    console.log(`Discord に ${ready.user.tag} として接続した`);
    // 起動のたびに 1 回、bot のコマンドの一覧をこの 1 件で置き換える。一覧は Discord の側に残るので、コードから消したコマンドも消える。
    // 失敗しても試し直さない。前の起動で登録した一覧が Discord に残り、次の起動でまた置き換える。
    ready.application.commands.set([EMBED_COMMAND]).catch((error: unknown) => {
      console.warn(`メニューのコマンドを登録できない (${errorName(error)})`);
    });
  });
  return client;
}
