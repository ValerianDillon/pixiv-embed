// bot の全体を、Discord から届くデータと、bot が送る HTTP の要求だけで試すための偽の Discord。
// discord.js は本物を使い、Gateway の packet の代わりに同じ形のデータを渡して、REST の送信だけを置き換える。
// src/bot.ts の内部の関数に依らないので、中の構造を変えても試験を書き直さずに済む。

import type { Client, Message, RESTOptions } from "discord.js";
import {
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  Events,
  InteractionType,
  MessageType,
  PermissionFlagsBits as P,
} from "discord.js";

import type { Artwork } from "../src/artwork";
import type { BotDeps } from "../src/bot";
import { createClient, EMBED_COMMAND } from "../src/bot";

// ログに出ないことを確認する ID は、ログのほかの数 (HTTP の状態など) と一致しないように、実際の ID に近い桁数にする。
export const BOT = "500000000000000000";
export const POSTER = "600000000000000000";
export const OTHER = "700000000000000000";
const GUILD = "100";
export const CHANNEL = "200000000000000000";
export const THREAD = "300";
export const DM = "400";
// メニューと削除のボタンの試験で、作品の URL を貼った元のメッセージ。
export const ORIGINAL = "4000000000000000";
// bot が最初に送る返信の ID。続きは 1 ずつ増える。
export const FIRST_REPLY = "5000000000000001";

export const SEND = P.ViewChannel | P.ReadMessageHistory | P.SendMessages | P.SendMessagesInThreads;
export const ATTACH = P.AttachFiles;
export const MANAGE = P.ManageMessages;

export interface Sent {
  method: string;
  path: string;
  // JSON の本文。multipart では payload_json の中身。
  body: Record<string, unknown>;
  // 添付したファイルの名前。
  files: string[];
}

interface Answer {
  status: number;
  body?: unknown;
}

interface Options {
  // bot のロールの権限。
  permissions?: bigint;
  artworks?: Record<string, Artwork>;
  load?: BotDeps["loader"]["load"];
  fetchImage?: BotDeps["fetchImage"];
}

// discord.js が公開の API にしていない、受け取ったデータを取り込む入口。
interface Internals {
  user: unknown;
  actions: Record<
    "MessageCreate" | "MessageUpdate" | "InteractionCreate" | "GuildRoleUpdate" | "ThreadCreate",
    { handle: (data: unknown) => unknown }
  >;
}

function addTo(manager: unknown, data: object): unknown {
  // eslint-disable-next-line no-underscore-dangle
  return (manager as { _add: (data: object) => unknown })._add(data);
}

type MakeRequest = RESTOptions["makeRequest"];

// 本物の fetch と同じく、signal が中断したら失敗する。
function abortOf(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason as Error));
  });
}

const userOf = (id: string) => ({
  id,
  username: `user${id}`,
  discriminator: "0",
  avatar: null,
  bot: id === BOT,
});

const everyone = (permissions: bigint) => ({
  id: GUILD,
  name: "@everyone",
  position: 0,
  permissions: String(permissions),
});

export class FakeDiscord {
  readonly client: Client;
  readonly sent: Sent[] = [];
  // チャンネルの年齢制限。GET /channels/<id> の応答になる。
  nsfw = false;
  // チャンネルにあるメッセージ (古い順)。
  history: { id: string; author: { id: string } }[] = [];
  // 元のメッセージが消された。Discord の文書では、fail_if_not_exists を無効にしない返信はエラーになり、無効にした返信は
  // 普通のメッセージになる。
  originalDeleted = false;
  // 要求ごとに応答を差し替えるか、返すのを待たせる。undefined を返した要求には、成功の応答を返す。
  answer: (request: Sent) => Answer | undefined | Promise<undefined> = () => undefined;
  private nextId = Number(FIRST_REPLY);
  private pending = 0;
  private readonly internals: Internals;

  constructor(options: Options = {}) {
    this.client = createClient({
      loader: {
        load: this.tracked(options.load ?? (async (id) => options.artworks?.[id] ?? null)),
      },
      fetchImage: this.tracked(
        options.fetchImage ??
          (async (path) => ({
            name: path.slice(path.lastIndexOf("/") + 1),
            data: new Uint8Array(3),
          })),
      ),
    });
    this.client.rest.options.makeRequest = this.tracked((url, init) => this.request(url, init));
    this.client.rest.setToken("token");
    // discord.js は 1 秒に 50 件を超える要求を待たせる。待ちは settle から見えないので、届かない上限にする。
    this.client.rest.options.globalRequestsPerSecond = Number.POSITIVE_INFINITY;
    this.client.rest.globalRemaining = Number.POSITIVE_INFINITY;
    this.internals = this.client as unknown as Internals;
    this.internals.user = addTo(this.client.users, userOf(BOT));
    // users の cache は bot 自身だけを残すので、client.user を置いた後にもう一度入れる。
    addTo(this.client.users, userOf(BOT));
    addTo(this.client.guilds, {
      id: GUILD,
      name: "guild",
      owner_id: "1",
      roles: [everyone(options.permissions ?? SEND | ATTACH)],
      channels: [{ id: CHANNEL, type: ChannelType.GuildText, permission_overwrites: [] }],
      threads: [],
      members: [{ user: userOf(BOT), roles: [] }],
      emojis: [],
      stickers: [],
      features: [],
    });
  }

  // 終わるまで、処理が残っているものとして settle に数えさせる。
  private tracked<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
    return async (...args: A): Promise<R> => {
      this.pending += 1;
      try {
        return await fn(...args);
      } finally {
        this.pending -= 1;
      }
    };
  }

  private async request(...[url, init]: Parameters<MakeRequest>): ReturnType<MakeRequest> {
    // 中断の後の要求は送らない。discord.js は、中断で失敗した要求を 3 回まで送り直す。
    init.signal?.throwIfAborted();
    const form = init.body instanceof FormData ? init.body : null;
    const text = form === null ? init.body : form.get("payload_json");
    const request: Sent = {
      method: init.method ?? "GET",
      path: decodeURIComponent(url.replace(/^https:\/\/discord\.com\/api\/v\d+/, "")),
      body: typeof text === "string" ? (JSON.parse(text) as Record<string, unknown>) : {},
      files: [...(form?.values() ?? [])].flatMap((v) => (v instanceof File ? [v.name] : [])),
    };
    this.sent.push(request);
    const { status, body } =
      (await Promise.race([this.answer(request), abortOf(init.signal)])) ?? this.success(request);
    // 本文の無い 204 に Content-Type を付けると、discord.js が JSON として読もうとして失敗する。
    const response =
      status === 204 ? new Response(null, { status }) : Response.json(body, { status });
    return response as unknown as Awaited<ReturnType<MakeRequest>>;
  }

  private success({ method, path, body }: Sent): Answer {
    if (method === "DELETE" || path.includes("/callback")) return { status: 204 };
    if (method === "GET") {
      const [, query] = path.split("/messages?");
      if (query !== undefined) return { status: 200, body: this.messagesAfter(query) };
      return path === `/channels/${THREAD}`
        ? { status: 200, body: { type: ChannelType.PublicThread, parent_id: CHANNEL } }
        : { status: 200, body: { type: ChannelType.GuildText, nsfw: this.nsfw } };
    }
    const reference = body.message_reference as { fail_if_not_exists?: boolean } | undefined;
    if (this.originalDeleted && reference !== undefined && reference.fail_if_not_exists !== false)
      return { status: 400, body: { code: 50035, message: "Invalid Form Body" } };
    const id = String(this.nextId);
    if (method === "POST") this.nextId += 1;
    return { status: 200, body: message(id, "", BOT) };
  }

  // 本物と同じく、after より後の古いものから limit 件を、新しい順に返す。
  private messagesAfter(query: string): object[] {
    const params = new URLSearchParams(query);
    const after = BigInt(params.get("after") ?? 0);
    const later = this.history.filter(({ id }) => BigInt(id) > after);
    return later.slice(0, Number(params.get("limit"))).toReversed();
  }

  // 取得も送信もすぐに返る偽物なので、残っている処理が無く、イベントループが続けて 20 回まわるあいだ何も送らなければ、
  // 終わったとみなす。
  async settle(): Promise<void> {
    for (let quiet = 0; quiet < 20;) {
      const before = this.sent.length;
      await new Promise(setImmediate);
      quiet = this.pending === 0 && this.sent.length === before ? quiet + 1 : 0;
    }
  }

  // 処理が終わらないうちに確認する試験のために、condition が成り立つまで待つ。
  static async until(condition: () => boolean): Promise<void> {
    const deadline = performance.now() + 2000;
    while (!condition()) {
      if (performance.now() > deadline) throw new Error("条件が成り立たない");
      await new Promise(setImmediate);
    }
  }

  // 利用者のメッセージを届ける。処理が終わるのは待たない。
  post(content: string, extra: object = {}): void {
    this.internals.actions.MessageCreate.handle(message(ORIGINAL, content, POSTER, extra));
  }

  // 元のメッセージが更新された通知を届ける。discord.js の MESSAGE_UPDATE の handler と同じく、更新前と更新後が揃ったときだけ
  // イベントを出す。
  update(content: string, extra: object = {}): void {
    const { old, updated } = this.internals.actions.MessageUpdate.handle(
      message(ORIGINAL, content, POSTER, extra),
    ) as { old?: Message<true>; updated?: Message<true> };
    if (old && updated) this.client.emit(Events.MessageUpdate, old, updated);
  }

  // OTHER が、content のメッセージでメニューのコマンドを使う。permissions は Discord が interaction に付ける bot の権限。
  command(content: string, permissions: bigint = SEND | ATTACH, extra: object = {}): void {
    this.interact(OTHER, 0n, {
      type: InteractionType.ApplicationCommand,
      app_permissions: String(permissions),
      data: {
        id: "1",
        name: EMBED_COMMAND.name,
        type: ApplicationCommandType.Message,
        target_id: ORIGINAL,
        resolved: { messages: { [ORIGINAL]: message(ORIGINAL, content, POSTER, extra) } },
      },
    });
  }

  // user が、返信 (reply) の削除のボタンを押す。permissions は押した人の権限。
  press(
    customId: string,
    user = POSTER,
    permissions = 0n,
    reply: { channel_id: string } = botReply(FIRST_REPLY),
  ): void {
    this.interact(user, permissions, {
      type: InteractionType.MessageComponent,
      app_permissions: String(SEND | ATTACH),
      data: { custom_id: customId, component_type: ComponentType.Button },
      message: reply,
      channel: {
        id: reply.channel_id,
        type: reply.channel_id === THREAD ? ChannelType.PublicThread : ChannelType.GuildText,
      },
    });
  }

  private interact(user: string, permissions: bigint, data: object): void {
    this.internals.actions.InteractionCreate.handle({
      id: "800",
      application_id: "900",
      token: "interaction-token",
      version: 1,
      guild_id: GUILD,
      channel: { id: CHANNEL, type: ChannelType.GuildText },
      member: { user: userOf(user), roles: [], permissions: String(permissions) },
      entitlements: [],
      authorizing_integration_owners: {},
      ...data,
    });
  }

  // bot のロールの権限が変わった通知を届ける。
  setPermissions(permissions: bigint): void {
    this.internals.actions.GuildRoleUpdate.handle({ guild_id: GUILD, role: everyone(permissions) });
  }

  // DM のチャンネルを、bot が知っている状態にする。
  addDm(): void {
    addTo(this.client.channels, {
      id: DM,
      type: ChannelType.DM,
      recipients: [userOf(POSTER)],
    });
  }

  addThread(locked: boolean): void {
    this.internals.actions.ThreadCreate.handle({
      id: THREAD,
      guild_id: GUILD,
      parent_id: CHANNEL,
      type: ChannelType.PublicThread,
      thread_metadata: { locked, archived: false },
    });
  }

  // 送った要求の「<method> <path>」。
  requests(): string[] {
    return this.sent.map((s) => `${s.method} ${s.path}`);
  }

  // チャンネルに投稿した返信。
  replies(channel = CHANNEL): Sent[] {
    return this.sent.filter(
      (s) => s.method === "POST" && s.path === `/channels/${channel}/messages`,
    );
  }

  // 削除したメッセージの ID。
  deleted(channel = CHANNEL): string[] {
    const prefix = `/channels/${channel}/messages/`;
    return this.sent.flatMap((s) =>
      s.method === "DELETE" && s.path.startsWith(prefix) ? [s.path.slice(prefix.length)] : [],
    );
  }

  // メニューのコマンドを使った人にだけ見える、結果の通知。
  notices(): unknown[] {
    return this.sent.flatMap((s) =>
      s.method === "PATCH" && s.path.endsWith("/messages/@original") ? [s.body.content] : [],
    );
  }

  // 元のメッセージの埋め込みを消したか。
  suppressed(): boolean {
    return this.suppressions() > 0;
  }

  // 元のメッセージの埋め込みを消す要求の数。
  suppressions(): number {
    const request = `PATCH /channels/${CHANNEL}/messages/${ORIGINAL}`;
    return this.requests().filter((r) => r === request).length;
  }
}

function message(id: string, content: string, author: string, extra: object = {}) {
  return {
    id,
    channel_id: CHANNEL,
    guild_id: GUILD,
    author: userOf(author),
    content,
    timestamp: new Date(0).toISOString(),
    attachments: [],
    embeds: [],
    mentions: [],
    mention_roles: [],
    type: MessageType.Default,
    ...extra,
  };
}

// bot が元のメッセージに返した返信。originalId が null なら、元のメッセージへの参照を持たない。
export function botReply(id: string, originalId: string | null = ORIGINAL) {
  return message(id, "", BOT, {
    type: MessageType.Reply,
    ...(originalId !== null && {
      message_reference: { message_id: originalId, channel_id: CHANNEL, guild_id: GUILD },
    }),
  });
}

// 返信の本文の文字。
export function textOf(reply: Sent | undefined): string {
  return JSON.stringify(reply?.body.components ?? []);
}

// 返信の最後の行にある削除のボタンの custom_id。ボタンが無ければ null。
export function buttonOf(reply: Sent | undefined): string | null {
  const rows = (reply?.body.components ?? []) as { components: { custom_id?: string }[] }[];
  return rows.at(-1)?.components[0]?.custom_id ?? null;
}
