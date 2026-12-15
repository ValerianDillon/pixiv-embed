// Discord の Gateway からメッセージを受け、pixiv の作品 URL に返信する。

import type {
  ButtonInteraction,
  GuildMember,
  Message,
  MessageReplyOptions,
  RateLimitData,
  REST,
  User,
} from "discord.js";
import {
  ActivityType,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  MessagePayload,
  Options,
  PermissionFlagsBits,
  RESTEvents,
  Routes,
} from "discord.js";

import type { ArtworkLoader } from "./artwork";
import { ChannelDedupe, UserRateLimit, WorkQueue } from "./limits";
import { DELETE_BUTTON_PREFIX } from "./render";
import type { ImageFetcher, ReplyPayload } from "./responder";
import { buildReply } from "./responder";
import { extractLinks } from "./urls";

// 制限の数は、持ち主のサーバでの利用 (数人が時々貼る) に余裕を持たせた値である。
// 同時に動かす作品の処理の数と、待たせる数。
const CONCURRENCY = 3;
const MAX_WAITING = 20;
// 1 人の利用者が 1 分に応えさせられる作品の数。
const USER_LIMIT = 10;
const USER_WINDOW_MS = 60 * 1000;
// 同じチャンネルで同じ作品に重ねて応えない時間。作品情報の保存と同じ長さにする。
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
// 期限を過ぎた重複と回数の記録を捨てる間隔。記録は期限の後、最長でこの時間だけ残る (docs/privacy.md)。
const SWEEP_INTERVAL_MS = 60 * 1000;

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
    return false;
  }
}

export function replyOptions(payload: ReplyPayload): MessageReplyOptions {
  return {
    components: payload.components,
    // 複製せずに、取った画像の領域をそのまま渡す。
    files: payload.files.map((f) => ({
      attachment: Buffer.from(f.data.buffer, f.data.byteOffset, f.data.byteLength),
      name: f.name,
    })),
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: NO_MENTIONS,
  };
}

// 返信 1 件の送信 (送信の制限の待ちと送り直しを含む) の締め切り。画像を合わせて 8 MiB 近く送るのに足りる長さにする。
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
): Promise<void> {
  const payload = MessagePayload.create(message, options, {
    reply: { messageReference: message, failIfNotExists: message.client.options.failIfNotExists },
  });
  const { body, files } = await payload.resolveBody().resolveFiles();
  await message.client.rest.post(Routes.channelMessages(message.channelId), {
    body,
    files: files ?? undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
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

function errorName(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) return String(error.code);
  return error instanceof Error ? error.name : "不明";
}

// 削除のボタン。URL を貼った人と、チャンネルでメッセージの管理の権限を持つ人だけが押せる。
async function handleDelete(interaction: ButtonInteraction): Promise<void> {
  const posterId = interaction.customId.slice(DELETE_BUTTON_PREFIX.length);
  const allowed =
    interaction.user.id === posterId ||
    interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages) === true;
  if (!allowed) {
    await interaction.reply({
      content: "削除できるのは、URL を貼った人と、メッセージの管理の権限を持つ人だけである。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferUpdate();
  try {
    // interaction.message.delete() は、再起動の後に cache に無いスレッドでは API を呼ばずに失敗するので、API で直接消す。
    await interaction.client.rest.delete(
      Routes.channelMessage(interaction.message.channelId, interaction.message.id),
    );
  } catch (error) {
    // ロックしてアーカイブしたスレッドなど、bot が消せない場所では、押した人にそれを伝える。
    console.warn(`返信を削除できない (${errorName(error)})`);
    await interaction.followUp({
      content:
        "この返信を削除できなかった。ロックしたスレッドでは、メッセージの管理とスレッドの管理の権限を持つ人が、Discord の画面から削除できる。",
      flags: MessageFlags.Ephemeral,
    });
  }
}

export interface BotDeps {
  loader: ArtworkLoader;
  fetchImage?: ImageFetcher;
  // 利用者の一覧に出すバージョン (Release の tag)。無ければ何も出さない。
  version?: string;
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
  const dedupe = new ChannelDedupe(DEDUPE_WINDOW_MS);
  setInterval(() => {
    rate.sweep();
    dedupe.sweep();
  }, SWEEP_INTERVAL_MS).unref();

  async function handleMessage(message: Message): Promise<void> {
    // bot、webhook、システムのメッセージと DM には応えない。DM は年齢制限を付けられないため。
    if (message.author.bot || message.webhookId !== null || message.system || !message.inGuild())
      return;
    const links = extractLinks(message.content);
    if (links.artworks.length === 0) return;

    const channel = message.channel;
    const me = client.user;
    if (me === null) return;
    const perms = channel.permissionsFor(me);
    const send = channel.isThread()
      ? PermissionFlagsBits.SendMessagesInThreads
      : PermissionFlagsBits.SendMessages;
    // 送れないチャンネルでは何もしない。無効な要求の上限は IP ごとに数えられ、自宅の出口の IP をほかの bot と共有するので、失敗する送信を繰り返さない。
    // 返信には、元のメッセージの履歴を読む権限が要る。
    if (
      perms === null ||
      !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, send])
    )
      return;
    // ロックされたスレッドには、スレッドの管理の権限が無いと送れない。
    if (
      channel.isThread() &&
      channel.locked === true &&
      !perms.has(PermissionFlagsBits.ManageThreads)
    )
      return;
    const ctx = {
      ageRestricted: () => fetchAgeRestricted(client.rest, channel.id),
      canAttach: perms.has(PermissionFlagsBits.AttachFiles),
      posterId: message.author.id,
    };

    let answered = 0;
    for (const ref of links.artworks) {
      if (!dedupe.claim(channel.id, ref.id)) continue;
      if (!rate.take(message.author.id)) {
        dedupe.release(channel.id, ref.id);
        continue;
      }
      let sent = false;
      try {
        // 作品の順に返信が並ぶよう、1 つのメッセージの作品は順に処理する。
        // eslint-disable-next-line no-await-in-loop
        const accepted = await queue.run(async () => {
          const payload = await buildReply(ref, deps.loader, ctx, deps.fetchImage);
          if (payload === null) return;
          await postReply(message, replyOptions(payload));
          sent = true;
        });
        if (!accepted) console.warn(`作品 ${ref.id} に応えない: 待ち行列があふれた`);
      } catch (error) {
        // 1 作品の失敗で、同じメッセージの残りの作品を諦めない。
        console.warn(`作品 ${ref.id} に返信できない (${errorName(error)})`);
      } finally {
        if (sent) answered += 1;
        else dedupe.release(channel.id, ref.id);
      }
    }

    // pixiv 自身の埋め込みは 1 枚目を切り抜いて出し、bot の返信と重なる。
    // SUPPRESS_EMBEDS はメッセージのすべての埋め込みを消すので、リンクがすべて bot が応えた作品だったときだけ付ける。
    if (
      answered > 0 &&
      answered === links.artworks.length &&
      !links.hasOtherLinks &&
      perms.has(PermissionFlagsBits.ManageMessages)
    ) {
      try {
        await message.suppressEmbeds(true);
      } catch (error) {
        console.warn(`元のメッセージの埋め込みを消せない (${errorName(error)})`);
      }
    }
  }

  client.on(Events.MessageCreate, (message) => {
    handleMessage(message).catch((error: unknown) => {
      console.warn(`メッセージを処理できない (${errorName(error)})`);
    });
  });
  client.on(Events.InteractionCreate, (interaction) => {
    if (!interaction.isButton() || !interaction.customId.startsWith(DELETE_BUTTON_PREFIX)) return;
    handleDelete(interaction).catch((error: unknown) => {
      console.warn(`返信を削除できない (${errorName(error)})`);
    });
  });
  client.once(Events.ClientReady, (ready) => {
    console.log(`Discord に ${ready.user.tag} として接続した`);
  });
  return client;
}
