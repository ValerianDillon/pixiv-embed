import { describe, expect, test } from "bun:test";

import type {
  APIMessageTopLevelComponent,
  Client,
  RateLimitData,
  REST,
  RESTOptions,
} from "discord.js";
import {
  ActivityType,
  ApplicationCommandType,
  ApplicationIntegrationType,
  ComponentType,
  Events,
  InteractionContextType,
  Message,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";

import {
  collectGroup,
  createClient,
  describeOutcome,
  EMBED_COMMAND,
  fetchAgeRestricted,
  onUnauthorized,
  postReply,
  rejectLongRateLimit,
  replyOptions,
} from "../src/bot";

// Discord の API の応答を path ごとに返し、求められた path を記録する偽物。
function restOf(responses: Record<string, unknown>) {
  const calls: string[] = [];
  const rest: Pick<REST, "get"> = {
    get: async (route) => {
      calls.push(route);
      if (!(route in responses)) throw new Error("Unknown Channel");
      return responses[route];
    },
  };
  return { rest, calls };
}

describe("fetchAgeRestricted", () => {
  test("Discord の API の応答の nsfw が true のときだけ、年齢制限があるとする", async () => {
    const { rest, calls } = restOf({
      "/channels/c1": { type: 0, nsfw: true },
      "/channels/c2": { type: 0, nsfw: false },
      // 応答に nsfw が無いときは、以前の値を使わず、年齢制限が無いものとする。
      "/channels/c3": { type: 0 },
    });
    expect(await fetchAgeRestricted(rest, "c1")).toBe(true);
    expect(await fetchAgeRestricted(rest, "c2")).toBe(false);
    expect(await fetchAgeRestricted(rest, "c3")).toBe(false);
    expect(calls).toEqual(["/channels/c1", "/channels/c2", "/channels/c3"]);
  });

  test("スレッドでは、自身の nsfw ではなく親のチャンネルの nsfw を使う", async () => {
    const { rest, calls } = restOf({
      "/channels/t1": { type: 11, nsfw: false, parent_id: "p1" },
      "/channels/p1": { type: 0, nsfw: true },
      "/channels/t2": { type: 12, nsfw: true, parent_id: "p2" },
      "/channels/p2": { type: 0, nsfw: false },
      "/channels/t3": { type: 10, parent_id: "p1" },
    });
    expect(await fetchAgeRestricted(rest, "t1")).toBe(true);
    expect(await fetchAgeRestricted(rest, "t2")).toBe(false);
    expect(await fetchAgeRestricted(rest, "t3")).toBe(true);
    expect(calls).toEqual([
      "/channels/t1",
      "/channels/p1",
      "/channels/t2",
      "/channels/p2",
      "/channels/t3",
      "/channels/p1",
    ]);
  });

  test("nsfw は真偽値の true だけを年齢制限ありとする", async () => {
    const { rest } = restOf({
      "/channels/c1": { type: 0, nsfw: "true" },
      "/channels/c2": { type: 0, nsfw: 1 },
    });
    expect(await fetchAgeRestricted(rest, "c1")).toBe(false);
    expect(await fetchAgeRestricted(rest, "c2")).toBe(false);
  });

  test("スレッドの親のチャンネルの読み取りにも、同じ締め切りと signal を使う", async () => {
    const signals: unknown[] = [];
    const rest: Pick<REST, "get"> = {
      get: (route, options) => {
        signals.push(options?.signal);
        return route === "/channels/t1"
          ? Promise.resolve({ type: 11, parent_id: "p1" })
          : new Promise(() => {});
      },
    };
    const started = performance.now();
    expect(await fetchAgeRestricted(rest, "t1", 50)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBe(signals[0]);
  });

  test("締め切りまでに読めなければ、待ちを打ち切って年齢制限が無いものとして扱う", async () => {
    const rest: Pick<REST, "get"> = { get: () => new Promise(() => {}) };
    const started = performance.now();
    expect(await fetchAgeRestricted(rest, "c1", 20)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("チャンネルを読めないときは年齢制限が無いものとして扱う", async () => {
    const { rest } = restOf({ "/channels/t1": { type: 11, parent_id: "gone" } });
    expect(await fetchAgeRestricted(rest, "missing")).toBe(false);
    expect(await fetchAgeRestricted(rest, "t1")).toBe(false);
  });
});

// bot と同じ設定の client の、Discord の API を偽物に替える。偽物は送った要求の本文を記録し、どの要求にも status の
// 応答を返す。本物の fetch と同じく、止められた signal の要求は送らずに失敗させる。
function clientOf(status: number, headers: Record<string, string> = {}) {
  const bodies: unknown[] = [];
  const client = createClient({ loader: { load: async () => null } });
  client.rest.options.makeRequest = async (_url, init) => {
    if (init.signal?.aborted === true) throw new DOMException("aborted", "AbortError");
    bodies.push(typeof init.body === "string" ? JSON.parse(init.body) : init.body);
    return new Response(JSON.stringify({ id: "99", retry_after: 1, global: false }), {
      status,
      headers: { "Content-Type": "application/json", ...headers },
    }) as unknown as Awaited<ReturnType<RESTOptions["makeRequest"]>>;
  };
  client.rest.setToken("token");
  return { client, bodies };
}

function messageOf(client: Client): Message {
  // @ts-expect-error discord.js は Message の constructor を公開の API にしていない
  return new Message(client, {
    id: "11",
    channel_id: "22",
    author: { id: "33", username: "poster", discriminator: "0" },
    content: "https://www.pixiv.net/artworks/1",
    timestamp: new Date(0).toISOString(),
    attachments: [],
    embeds: [],
    mentions: [],
    mention_roles: [],
    type: 0,
  });
}

describe("postReply", () => {
  test("元のメッセージへの返信として、メンションの通知を止め、nonce を付けて送る", async () => {
    const { client, bodies } = clientOf(200);
    // 作った返信の ID を返す。まとめて消すボタンが 1 通目の返信を指すのに使う。
    expect(await postReply(messageOf(client), replyOptions({ components: [], files: [] }))).toBe(
      "99",
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      allowed_mentions: { parse: [], replied_user: false },
      message_reference: { message_id: "11" },
      flags: MessageFlags.IsComponentsV2,
      enforce_nonce: true,
    });
    expect(bodies[0]).toHaveProperty("nonce");
  });

  test("コンポーネントと画像を multipart で送り、画像は Media Gallery から指せる名前で添付する", async () => {
    const { client, bodies } = clientOf(200);
    const components: APIMessageTopLevelComponent[] = [
      { type: ComponentType.TextDisplay, content: "作品" },
      { type: ComponentType.MediaGallery, items: [{ media: { url: "attachment://1_p0.jpg" } }] },
    ];
    await postReply(
      messageOf(client),
      replyOptions({
        components,
        files: [{ name: "1_p0.jpg", data: new Uint8Array([1, 2, 3]) }],
      }),
    );
    const form = bodies[0];
    if (!(form instanceof FormData)) throw new Error("multipart で送っていない");
    const json = form.get("payload_json");
    if (typeof json !== "string") throw new Error("本文を送っていない");
    expect(JSON.parse(json)).toMatchObject({
      components: [
        { type: ComponentType.TextDisplay, content: "作品" },
        // Components V2 では、コンポーネントから指されない添付は表示されない。
        { type: ComponentType.MediaGallery, items: [{ media: { url: "attachment://1_p0.jpg" } }] },
      ],
      attachments: [{ id: "0" }],
    });
    const file = form.get("files[0]");
    if (!(file instanceof Blob)) throw new Error("画像を添付していない");
    expect(file.name).toBe("1_p0.jpg");
    expect([...(await file.bytes())]).toEqual([1, 2, 3]);
  });

  test("Discord の API が 401 を返したら知らせる", async () => {
    const { client } = clientOf(401);
    let unauthorized = 0;
    onUnauthorized(client, () => {
      unauthorized += 1;
    });
    const error = await postReply(
      messageOf(client),
      replyOptions({ components: [], files: [] }),
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 401 });
    expect(unauthorized).toBe(1);
    // トークンを付けない要求の 401 では、discord.js はトークンを消さないので知らせない。
    await client.rest.post("/interactions/1/token/callback", { auth: false }).catch(() => {});
    expect(unauthorized).toBe(1);
  });

  test("短い送信の制限による待ちと送り直しが続いても、締め切りで見切り、その後は送り直さない", async () => {
    const { client, bodies } = clientOf(429, { "Retry-After": "0.01" });
    const started = performance.now();
    const error = await postReply(
      messageOf(client),
      replyOptions({ components: [], files: [] }),
      200,
    ).catch((caught: unknown) => caught);
    // 締め切りの後、待ちの 1 回分で終わる。
    expect(performance.now() - started).toBeLessThan(1000);
    expect(error).toMatchObject({ name: "AbortError" });
    // 締め切りの前に送り直しを重ねても、締め切りは延びない。
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    const sent = bodies.length;
    // discord.js は Retry-After に 50 ms を足して待つので、送り直しの間隔は約 60 ms である。その 3 回分を待つ。
    await Bun.sleep(200);
    expect(bodies).toHaveLength(sent);
  });

  test("5 秒を超えて待たせる送信の制限は、待たずに失敗させる", async () => {
    const { client, bodies } = clientOf(429, { "Retry-After": "65" });
    const started = performance.now();
    const error = await postReply(
      messageOf(client),
      replyOptions({ components: [], files: [] }),
    ).catch((caught: unknown) => caught);
    expect(performance.now() - started).toBeLessThan(500);
    expect(error).toMatchObject({ name: expect.stringContaining("RateLimitError") });
    expect(bodies).toHaveLength(1);
  });
});

// 送信の制限の情報のうち、判定に使う待ち時間だけを持つ値。
const rateLimit = (retryAfter: number, timeToReset = retryAfter) =>
  ({ retryAfter, timeToReset }) as RateLimitData;

describe("rejectLongRateLimit", () => {
  test("1 回の待ちが 5 秒を超える送信の制限だけを、待たずに失敗させる", () => {
    expect(rejectLongRateLimit(rateLimit(5000))).toBe(false);
    expect(rejectLongRateLimit(rateLimit(5001))).toBe(true);
    // 429 の応答の timeToReset は、まだ余裕のあるルートの残り時間であることがあるので見ない。
    expect(rejectLongRateLimit(rateLimit(1000, 64_570))).toBe(false);
  });
});

describe("createClient", () => {
  test("バージョンを渡すと、ClientOptions の presence に Watching の activity として置く", () => {
    const client = createClient({ loader: { load: async () => null }, version: "v1.2.3" });
    expect(client.options.presence?.activities).toEqual([
      { name: "v1.2.3", type: ActivityType.Watching },
    ]);
  });

  test("バージョンが無いか空なら、activity を置かない", () => {
    for (const version of [undefined, ""]) {
      const client = createClient({ loader: { load: async () => null }, version });
      expect(client.options.presence?.activities ?? []).toEqual([]);
    }
  });
});

// メッセージのメニューのコマンドの偽物。応答を記録する。
function commandOf(content: string, channel: unknown, extra: bigint[] = [], system = false) {
  const replies: unknown[] = [];
  const interaction = {
    commandName: EMBED_COMMAND.name,
    isMessageContextMenuCommand: () => true,
    isButton: () => false,
    deferReply: async (options: unknown) => {
      replies.push({ defer: options });
    },
    editReply: async (options: unknown) => {
      replies.push({ edit: options });
    },
    targetMessage: { content, inGuild: () => true, system },
    channel,
    appPermissions: new PermissionsBitField([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
      ...extra,
    ]),
    user: { id: "1" },
  };
  return { interaction, replies };
}

async function run(interaction: unknown): Promise<void> {
  const client = createClient({ loader: { load: async () => null } });
  client.emit(Events.InteractionCreate, interaction as never);
  // 応答の 2 回の await を待つ。
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe("メニューのコマンド", () => {
  test("サーバの中だけで使える、メッセージのメニューのコマンドとして定める", () => {
    expect(EMBED_COMMAND).toEqual({
      type: ApplicationCommandType.Message,
      name: "pixiv の埋め込みを出す",
      contexts: [InteractionContextType.Guild],
      integrationTypes: [ApplicationIntegrationType.GuildInstall],
    });
  });

  test("接続したら、コマンドの一覧をこの 1 件で置き換える", async () => {
    const client = createClient({ loader: { load: async () => null } });
    const registered: unknown[] = [];
    client.emit(Events.ClientReady, {
      user: { tag: "bot#0000" },
      application: {
        commands: {
          set: async (commands: unknown) => {
            registered.push(commands);
            return [];
          },
        },
      },
    } as never);
    await Promise.resolve();
    expect(registered).toEqual([[EMBED_COMMAND]]);
  });

  const textChannel = { isTextBased: () => true, isDMBased: () => false, isThread: () => false };

  test("作品の URL が無いメッセージには、使った人にだけそう伝える", async () => {
    const { interaction, replies } = commandOf("こんにちは", textChannel, [
      PermissionFlagsBits.SendMessages,
    ]);
    await run(interaction);
    expect(replies).toEqual([
      { defer: { flags: MessageFlags.Ephemeral } },
      {
        edit: {
          content: "このメッセージには、応えられる pixiv の作品の URL が無い。",
          allowedMentions: { parse: [], repliedUser: false },
        },
      },
    ]);
  });

  test("cache に無いチャンネルでは、URL の有無を見ずに送れないと伝える", async () => {
    const { interaction, replies } = commandOf("こんにちは", null);
    await run(interaction);
    expect(replies.at(-1)).toEqual({
      edit: {
        content: "bot がこのチャンネルに返信を送れない。",
        allowedMentions: { parse: [], repliedUser: false },
      },
    });
  });

  test("システムのメッセージには、返信を試みずに返信できないと伝える", async () => {
    const { interaction, replies } = commandOf(
      "https://www.pixiv.net/artworks/900000001",
      textChannel,
      [PermissionFlagsBits.SendMessages],
      true,
    );
    await run(interaction);
    expect(replies.at(-1)).toEqual({
      edit: {
        content: "このメッセージには返信できない。",
        allowedMentions: { parse: [], repliedUser: false },
      },
    });
  });

  test("bot が送れないチャンネルでは、返信を試みずに使った人にだけそう伝える", async () => {
    // 偽物の権限には送信の権限が無い。
    const { interaction, replies } = commandOf(
      "https://www.pixiv.net/artworks/900000001",
      textChannel,
    );
    await run(interaction);
    expect(replies.at(-1)).toEqual({
      edit: {
        content: "bot がこのチャンネルに返信を送れない。",
        allowedMentions: { parse: [], repliedUser: false },
      },
    });
  });
});

describe("describeOutcome", () => {
  test("すべての作品に返信したら、何も知らせない", () => {
    expect(
      describeOutcome({ found: 2, answered: 2, limited: 0, omitted: 0, incomplete: 0 }),
    ).toBeNull();
  });

  test("1 つのメッセージで応える数を超えた作品があれば、すべてに返信しても省いた数を伝える", () => {
    expect(describeOutcome({ found: 3, answered: 3, limited: 0, omitted: 2, incomplete: 0 })).toBe(
      "5 件の作品のうち、3 件に返信した。\n1 つのメッセージで応えるのは最初の 3 作品までなので、2 件を省いた。",
    );
  });

  test("続きの返信を出し切れなかった作品があれば、すべてに返信してもその数を伝える", () => {
    expect(describeOutcome({ found: 2, answered: 2, limited: 0, omitted: 0, incomplete: 1 })).toBe(
      "2 件の作品のうち、2 件に返信した。\n1 件の作品は、すべてのページを出せなかった。",
    );
  });

  test("返信しなかった作品があれば、回数の制限とそれ以外の理由を分けて伝える", () => {
    expect(describeOutcome({ found: 3, answered: 1, limited: 1, omitted: 0, incomplete: 0 })).toBe(
      "3 件の作品のうち、1 件に返信した。\n1 人が 1 分に出せる作品は 10 件までなので、1 件を省いた。\n残りは、作品を取れなかったか、混み合っていたか、返信を送れなかった。",
    );
    expect(describeOutcome({ found: 2, answered: 0, limited: 2, omitted: 0, incomplete: 0 })).toBe(
      "2 件の作品のうち、0 件に返信した。\n1 人が 1 分に出せる作品は 10 件までなので、2 件を省いた。",
    );
  });
});

// 読んだ after ごとに、Discord と同じく新しい順でメッセージを返す偽物。1 回に 100 件を求めることも確かめる。
function restWith(pages: Record<string, unknown[]>) {
  const afters: string[] = [];
  const rest: Pick<REST, "get"> = {
    get: async (route, options) => {
      expect(route).toBe("/channels/c1/messages");
      expect(options?.query?.get("limit")).toBe("100");
      const after = options?.query?.get("after") ?? "";
      afters.push(after);
      return pages[after] ?? [];
    },
  };
  return { rest, afters };
}

describe("collectGroup", () => {
  const BOT = "500";
  const ORIGINAL = "1000";
  const reply = (id: string, over: Partial<Record<string, unknown>> = {}) => ({
    id,
    author: { id: BOT },
    message_reference: { message_id: ORIGINAL },
    ...over,
  });
  const query = { channelId: "c1", group: { firstId: "2001" }, botId: BOT, originalId: ORIGINAL };

  test("1 通目から押された返信までの、bot が同じ元のメッセージに返した返信を古い順に返す", async () => {
    const { rest, afters } = restWith({
      "2000": [
        reply("2009"),
        reply("2008"),
        // 別の元のメッセージへの返信と、ほかの人のメッセージは除く。
        reply("2006", { message_reference: { message_id: "1001" } }),
        reply("2005", { author: { id: "600" } }),
        reply("2003"),
        reply("2001"),
      ],
    });
    expect(await collectGroup(rest, { ...query, lastId: "2008" })).toEqual({
      ids: ["2001", "2003", "2008"],
      complete: true,
    });
    expect(afters).toEqual(["2000"]);
  });

  test("100 件ずつ読み進め、押された返信より後は数えない", async () => {
    const first = Array.from({ length: 100 }, (_, i) =>
      reply(String(2100 - i), i % 2 === 0 ? {} : { author: { id: "600" } }),
    );
    const { rest, afters } = restWith({
      "2000": first,
      "2100": [reply("2102"), reply("2101")],
    });
    const { ids, complete } = await collectGroup(rest, { ...query, lastId: "2101" });
    expect(ids.at(0)).toBe("2002");
    expect(ids.at(-1)).toBe("2101");
    expect(ids).toHaveLength(51);
    expect(complete).toBe(true);
    expect(afters).toEqual(["2000", "2100"]);
  });

  test("押された返信まで 5 回で届かなければ、読み切れなかったとする", async () => {
    const pages: Record<string, unknown[]> = {};
    for (let p = 0; p < 7; p += 1) {
      const base = 2000 + p * 100;
      pages[String(base)] = Array.from({ length: 100 }, (_, i) => reply(String(base + 100 - i)));
    }
    const { rest, afters } = restWith(pages);
    const { ids, complete } = await collectGroup(rest, { ...query, lastId: "9999" });
    expect(ids).toHaveLength(500);
    expect(complete).toBe(false);
    expect(afters).toHaveLength(5);
    // 5 回目で押された返信に届けば、読み切れたとする。
    expect((await collectGroup(rest, { ...query, lastId: "2500" })).complete).toBe(true);
  });

  test("押された返信が読んだ中に無ければ、読み切れなかったとする", async () => {
    // 履歴を読む権限が無いと、Discord は空の一覧を返す。
    const empty = restWith({});
    expect(await collectGroup(empty.rest, { ...query, lastId: "2008" })).toEqual({
      ids: [],
      complete: false,
    });
    // 押された返信が消えていて、その先のメッセージに飛んだとき。
    const skipped = restWith({ "2000": [reply("2009"), reply("2003")] });
    expect(await collectGroup(skipped.rest, { ...query, lastId: "2008" })).toEqual({
      ids: ["2003"],
      complete: false,
    });
  });
});
