// メッセージ、メニューのコマンド、削除のボタンを受けてから、Discord に何を送るか (送らないか) の試験。

import type { Mock } from "bun:test";
import { afterAll, beforeAll, describe, expect, jest, spyOn, test } from "bun:test";

import {
  InteractionResponseType,
  MessageFlags,
  MessageType,
  PermissionFlagsBits,
} from "discord.js";

import type { Artwork } from "../src/artwork";
import { status } from "../src/stats";
import type { Sent } from "./discord";
import {
  ATTACH,
  BOT,
  botReply,
  buttonOf,
  CHANNEL,
  DM,
  FakeDiscord,
  FIRST_REPLY,
  MANAGE,
  ORIGINAL,
  OTHER,
  POSTER,
  SEND,
  textOf,
  THREAD,
} from "./discord";
import { artworkOf, fixtures, warningsOf } from "./helpers";

const { many, manyPages, tall, tallPages, ugoira } = fixtures;

const url = (id: string) => `https://www.pixiv.net/artworks/${id}`;
const ONE = url("900000001");
const TWO_PAGES = url("900000003");
const MANY = url("900000002");

const artworks: Record<string, Artwork> = {
  "900000001": { illust: ugoira, pages: null },
  "900000003": { illust: tall, pages: tallPages },
  // 14 ページなので、10 枚と 4 枚の 2 通に分かれる。
  "900000002": { illust: many, pages: manyPages },
};
const adultArtworks = Object.fromEntries(
  Object.entries(artworks).map(([id, a]) => [id, { ...a, illust: { ...a.illust, xRestrict: 1 } }]),
);
const single = `pixiv-embed:delete:${POSTER}`;
const grouped = `${single}:${FIRST_REPLY}`;
// 続きを止めたときの短い返信のボタン。返信先を読めなくても消せるよう、元のメッセージの ID も持つ。
const groupedTail = `${grouped}:${ORIGINAL}`;

const image = (path: string) => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  data: new Uint8Array(3),
});
// 権限の不足で Discord が送信を拒否した応答。
const denied = { status: 403, body: { code: 50013, message: "Missing Permissions" } };
const rejected = { status: 400, body: { code: 50035, message: "Invalid Form Body" } };

// postReply は送るたびに GC を走らせる。ここではメモリを見ないので、1 回に約 10 ms かかる GC を止める。
let gc: Mock<typeof Bun.gc>;
beforeAll(() => {
  gc = spyOn(Bun, "gc").mockImplementation(() => {});
});
afterAll(() => {
  gc.mockRestore();
});

describe("メッセージへの返信", () => {
  test("作品の画像を付けて元のメッセージに返信し、投稿者が押せる削除のボタンを付ける", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.post(TWO_PAGES);
    await discord.settle();
    const [reply, ...rest] = discord.replies();
    expect(rest).toEqual([]);
    expect(reply?.files).toEqual(["900000003_p0_master1200.jpg", "900000003_p1_master1200.jpg"]);
    expect(reply?.body).toMatchObject({ message_reference: { message_id: ORIGINAL } });
    expect(buttonOf(reply)).toBe(single);
  });

  test.each([
    ["bot のメッセージ", { author: { id: OTHER, username: "b", discriminator: "0", bot: true } }],
    ["webhook のメッセージ", { webhook_id: "1" }],
    ["システムのメッセージ", { type: MessageType.UserJoin }],
    ["DM", { guild_id: undefined, channel_id: DM }],
  ])("%s には応えない", async (_name, extra) => {
    const discord = new FakeDiscord({ artworks });
    discord.addDm();
    const lines = await warningsOf(async () => {
      discord.post(ONE, extra);
      await discord.settle();
    });
    expect(discord.requests()).toEqual([]);
    // 途中で失敗して応えなかったのではない。
    expect(lines).toEqual([]);
  });

  test("送信の権限が無いチャンネルでは、作品も取らず、何も送らない", async () => {
    const loaded: string[] = [];
    const load = async (id: string) => {
      loaded.push(id);
      return artworks[id] ?? null;
    };
    const { SendMessages, ReadMessageHistory, ViewChannel } = PermissionFlagsBits;
    for (const missing of [SendMessages, ReadMessageHistory, ViewChannel]) {
      const discord = new FakeDiscord({ permissions: (SEND | ATTACH) & ~missing, load });
      discord.post(ONE);
      await discord.settle();
      expect(discord.requests()).toEqual([]);
    }
    expect(loaded).toEqual([]);
  });

  const { SendMessages, SendMessagesInThreads, ManageThreads } = PermissionFlagsBits;
  test.each([
    ["スレッドで送信できる", false, SEND & ~SendMessages, 1],
    ["チャンネルでだけ送信できる", false, SEND & ~SendMessagesInThreads, 0],
    ["スレッドがロックされている", true, SEND, 0],
    ["ロックされたスレッドを管理できる", true, SEND | ManageThreads, 1],
  ])("スレッドへの返信: %s", async (_name, locked, permissions, replies) => {
    const discord = new FakeDiscord({ permissions: permissions | ATTACH, artworks });
    discord.addThread(locked);
    discord.post(ONE, { channel_id: THREAD });
    await discord.settle();
    expect(discord.replies(THREAD)).toHaveLength(replies);
    if (replies === 0) expect(discord.requests()).toEqual([]);
  });

  test("添付の権限が無いチャンネルでは、画像を取らずに、画像の無い返信をする", async () => {
    const paths: string[] = [];
    const discord = new FakeDiscord({
      permissions: SEND,
      artworks,
      fetchImage: async (path) => {
        paths.push(path);
        return image(path);
      },
    });
    discord.post(MANY);
    await discord.settle();
    expect(paths).toEqual([]);
    expect(discord.replies().map((r) => r.files)).toEqual([[]]);
    expect(textOf(discord.replies()[0])).toContain("このチャンネルではファイルを添付できない");
  });

  test("1 作品の失敗で残りの作品を諦めず、作品の順に返信する", async () => {
    const discord = new FakeDiscord({
      load: async (id) => {
        // 前の作品ほど遅く取れても、順は変わらない。
        if (id === "900000001") await Bun.sleep(5);
        return artworks[id] ?? null;
      },
    });
    let posts = 0;
    discord.answer = ({ method }) => {
      if (method !== "POST") return undefined;
      posts += 1;
      return posts === 1 ? rejected : undefined;
    };
    const lines = await warningsOf(async () => {
      discord.post(`${ONE} ${url("1")} ${TWO_PAGES}`);
      await discord.settle();
    });
    expect(discord.replies().map((r) => r.files.length)).toEqual([1, 2]);
    expect(lines).toEqual(["作品 900000001 に返信できない (50035)"]);
  });

  test("応答の無い送信と、その順番を待つ送信は 20 秒で諦め、締め切りを過ぎたとログに出す", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.answer = ({ method }) => (method === "POST" ? new Promise(() => {}) : undefined);
    const realSetTimeout = globalThis.setTimeout;
    // 20 秒のタイマーだけを、待たずに手で動かす。
    const deadlines: (() => void)[] = [];
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (ms !== 20_000) return realSetTimeout(fn, ms);
      deadlines.push(fn);
      return undefined;
    }) as typeof setTimeout);
    try {
      const lines = await warningsOf(async () => {
        discord.post(ONE);
        discord.post(ONE, { id: "4000000000000001" });
        await FakeDiscord.until(() => deadlines.length === 2 && discord.replies().length === 1);
        // 同じチャンネルへの 2 件目は、1 件目の応答を待つあいだに締め切りを過ぎる。
        deadlines[1]?.();
        deadlines[0]?.();
        await discord.settle();
      });
      expect(discord.replies()).toHaveLength(1);
      expect(lines).toEqual(Array(2).fill("作品 900000001 に返信できない (TimeoutError)"));
    } finally {
      timer.mockRestore();
    }
  });

  test("ページ番号の付いた URL には、そのページだけを付けて返信する", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.post(`${MANY}/5`);
    await discord.settle();
    expect(discord.replies().map((r) => r.files)).toEqual([["900000002_p4_master1200.jpg"]]);
  });

  test("画像を取るあいだに送信か添付の権限が外されたら、送信を試みない", async () => {
    for (const left of [ATTACH, SEND]) {
      const discord = new FakeDiscord({
        artworks,
        fetchImage: async (path) => {
          discord.setPermissions(left);
          return image(path);
        },
      });
      const lines = await warningsOf(async () => {
        discord.post(ONE);
        await discord.settle();
      });
      expect(discord.replies()).toEqual([]);
      expect(lines).toEqual(["作品 900000001 に返信しない: 送信の権限が無くなった"]);
    }
  });

  test("応えるのは、メッセージをまたいで 1 人 1 分に 10 作品までにし、メニューでは使った人の回数に数える", async () => {
    const discord = new FakeDiscord({ artworks });
    for (let i = 0; i < 6; i += 1) {
      discord.post(`${ONE} ${TWO_PAGES}`, { id: String(3000 + i) });
      await discord.settle();
    }
    expect(discord.replies()).toHaveLength(10);
    // 投稿者が上限に達していても、別の人はその人の回数でメニューから出せる。
    for (let i = 0; i < 6; i += 1) {
      discord.command(`${ONE} ${TWO_PAGES}`);
      await discord.settle();
    }
    expect(discord.replies()).toHaveLength(20);
    expect(discord.notices()).toEqual([
      "2 件の作品のうち、0 件に返信した。\n1 人が 1 分に出せる作品は 10 件までなので、2 件を省いた。",
    ]);
  });

  test("応えた作品は、1 分が過ぎたら回数から外す", async () => {
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const discord = new FakeDiscord({ artworks });
      const postAt = async (elapsed: number) => {
        now += elapsed;
        discord.post(`${ONE} ${TWO_PAGES}`);
        await discord.settle();
        return discord.replies().length;
      };
      for (let i = 0; i < 5; i += 1) await postAt(0);
      expect(await postAt(59_999)).toBe(10);
      expect(await postAt(1)).toBe(12);
    } finally {
      clock.mockRestore();
    }
  });

  test("画像を持つ送信が積み上がらないよう、続きを送り終えるまで、次の作品の処理を始めない", async () => {
    let loads = 0;
    const discord = new FakeDiscord({
      load: async () => {
        loads += 1;
        return { illust: many, pages: manyPages };
      },
    });
    // 返信 1 通ごとに、送信の応答を待たせる。
    const gates = Array.from({ length: 8 }, () => Promise.withResolvers<undefined>());
    discord.answer = ({ method }) =>
      method === "POST" ? gates[discord.replies().length - 1]?.promise : undefined;
    for (let i = 1; i <= 4; i += 1) {
      const author = { id: String(1000 + i), username: "u", discriminator: "0" };
      discord.post(MANY, { id: String(3000 + i), author });
    }
    const loadsAt: number[] = [];
    for (const [i, gate] of gates.entries()) {
      await FakeDiscord.until(() => discord.replies().length > i);
      await Bun.sleep(5);
      loadsAt.push(loads);
      gate.resolve(undefined);
    }
    // discord.js は 1 つのチャンネルに 1 通ずつ送る。3 作品の 1 通目の後の 4 通目が、最初の作品の続きである。
    // それを送り終えてから 4 作品目を始める。
    expect(loadsAt).toEqual([3, 3, 3, 3, 4, 4, 4, 4]);
  });

  test("多くの人が一度に貼っても、同時に処理するのは 3 作品、待たせるのは 20 作品までにする", async () => {
    const gate = Promise.withResolvers<null>();
    const loaded: string[] = [];
    const discord = new FakeDiscord({
      load: (id) => {
        loaded.push(id);
        return gate.promise;
      },
    });
    const lines = await warningsOf(async () => {
      // 1 つのメッセージの作品は順に処理するので、別の利用者の別のメッセージを 24 通届ける。
      for (let i = 1; i <= 24; i += 1) {
        const author = { id: String(1000 + i), username: "u", discriminator: "0" };
        discord.post(url(String(i)), { id: String(3000 + i), author });
      }
      // 4 つ目が続けて取られないことも見るために、3 つ目が取られた後もイベントループをまわす。
      await FakeDiscord.until(() => loaded.length >= 3);
      await Bun.sleep(5);
      expect(loaded).toEqual(["1", "2", "3"]);
      gate.resolve(null);
      await discord.settle();
    });
    expect(loaded).toHaveLength(23);
    expect(lines).toEqual(["作品 24 に応えない: 待ち行列があふれた"]);
  });

  test("メッセージの本文、利用者とチャンネルの ID をログに出さず、メッセージと送り手を保持しない", async () => {
    const discord = new FakeDiscord({ permissions: SEND | ATTACH | MANAGE, artworks });
    let posts = 0;
    const spies = (["log", "info", "debug", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {}),
    );
    // 成功する経路、埋め込みを消す要求が失敗する経路、続きと短い返信の送信が失敗する経路、チャンネルへの要求がすべて失敗する経路、
    // interaction への応答も失敗する経路を通す。
    for (const fails of [
      () => false,
      ({ method, path }: Sent) => method === "PATCH" && path.startsWith("/channels/"),
      ({ method }: Sent) => method === "POST" && (posts += 1) > 1,
      ({ path }: Sent) => path.startsWith("/channels/") && path.includes("/messages"),
      () => true,
    ]) {
      discord.answer = (request) => (fails(request) ? rejected : undefined);
      discord.post(`ひみつの本文 ${MANY}`);
      await discord.settle();
      discord.press(single);
      await discord.settle();
      discord.press(grouped);
      await discord.settle();
      discord.command(`ひみつの本文 ${MANY}`);
      await discord.settle();
    }
    const lines = spies.flatMap((spy) =>
      spy.mock.calls.map((args) => args.map((a) => Bun.inspect(a)).join(" ")),
    );
    for (const spy of spies) spy.mockRestore();
    for (const reached of [
      "に返信できない",
      "続きの返信を送れない",
      "削除のボタンの返信を送れない",
      "同じ作品の返信を探せない",
      "返信を削除できない",
      "埋め込みを消せない",
      "メニューのコマンドに応えられない",
    ])
      expect(lines.join("\n")).toContain(reached);
    for (const secret of ["ひみつ", POSTER, OTHER, CHANNEL, ORIGINAL, "interaction-token"])
      expect(lines.join("\n")).not.toContain(secret);
    expect([...discord.client.users.cache.keys()]).toEqual([BOT]);
    const channel = discord.client.channels.cache.get(CHANNEL);
    expect(channel?.isTextBased() === true && channel.messages.cache.size).toBe(0);
    expect(discord.client.guilds.cache.first()?.members.cache.map((m) => m.id)).toEqual([BOT]);
  });
});

describe("年齢制限のある作品", () => {
  test("年齢制限の無いチャンネルでは画像を取らず、説明文とタグの無い返信をし、出し切れたものとして扱う", async () => {
    const paths: string[] = [];
    const discord = new FakeDiscord({
      permissions: SEND | ATTACH | MANAGE,
      artworks: adultArtworks,
      fetchImage: async (path) => {
        paths.push(path);
        return image(path);
      },
    });
    discord.post(MANY);
    await discord.settle();
    expect(paths).toEqual([]);
    expect(discord.replies().map((r) => r.files)).toEqual([[]]);
    const text = textOf(discord.replies()[0]);
    expect(text).toContain("見本の表紙&裏表紙");
    expect(text).not.toContain(many.illustComment.slice(0, 10));
    expect(many.tags.tags.filter(({ tag }) => text.includes(`#${tag}`))).toEqual([]);
    expect(discord.suppressed()).toBe(true);
  });

  test("スレッドでは親のチャンネルの年齢制限に従い、画像を取った後にも読み直す", async () => {
    let before: string[] = [];
    const discord: FakeDiscord = new FakeDiscord({
      artworks: adultArtworks,
      fetchImage: async (path) => {
        before = discord.requests();
        return image(path);
      },
    });
    discord.nsfw = true;
    discord.addThread(false);
    discord.post(ONE, { channel_id: THREAD });
    await discord.settle();
    expect(discord.replies(THREAD).map((r) => r.files.length)).toEqual([1]);
    const reads = [`GET /channels/${THREAD}`, `GET /channels/${CHANNEL}`];
    expect(before).toEqual(reads);
    expect(discord.requests().slice(0, 4)).toEqual([...reads, ...reads]);
  });

  test("続きを送る前に年齢制限が外されたら、続きの画像を送らず、まとめて消すボタンの返信で終える", async () => {
    const discord = new FakeDiscord({
      permissions: SEND | ATTACH | MANAGE,
      artworks: adultArtworks,
    });
    discord.nsfw = true;
    discord.answer = ({ method }) => {
      // 1 通目を送ったところで、チャンネルの年齢制限を外す。
      if (method === "POST") discord.nsfw = false;
      return undefined;
    };
    discord.post(MANY);
    await discord.settle();
    expect(discord.suppressed()).toBe(false);
    expect(discord.replies().map((r) => r.files.length)).toEqual([10, 0]);
    expect(buttonOf(discord.replies()[1])).toBe(groupedTail);
  });
});

describe("続きの返信", () => {
  // 25 ページの作品は、10 枚、10 枚、5 枚の 3 通に分かれる。
  test("最後の 1 通にだけ、1 通目からまとめて消す削除のボタンを付ける", async () => {
    const discord = new FakeDiscord({ load: async () => artworkOf(25) });
    discord.post(MANY);
    await discord.settle();
    expect(discord.replies().map((r) => [r.files.length, buttonOf(r)])).toEqual([
      [10, null],
      [10, null],
      [5, grouped],
    ]);
  });

  test("2 つ目以降の作品では、その作品の 1 通目からまとめて消す", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.post(`${ONE} ${MANY}`);
    await discord.settle();
    expect(discord.replies().map(buttonOf)).toEqual([single, null, `${single}:5000000000000002`]);
  });

  test("続き 1 通分の画像がどれも取れなければ、その 1 通を飛ばして次の続きを出す", async () => {
    const discord = new FakeDiscord({
      load: async () => artworkOf(25),
      fetchImage: async (path) => (/_p1\d_/.test(path) ? null : image(path)),
    });
    discord.post(MANY);
    await discord.settle();
    expect(discord.replies().map((r) => [r.files.length, buttonOf(r)])).toEqual([
      [10, null],
      [5, grouped],
    ]);
  });

  test("1 通目、続き、止めたときの短い返信のどれも、元のメッセージへの返信にし、通知を止める", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.answer = () => (discord.replies().length === 2 ? rejected : undefined);
    await warningsOf(async () => {
      discord.post(MANY);
      await discord.settle();
    });
    expect(discord.replies()).toHaveLength(3);
    for (const reply of discord.replies())
      expect(reply.body).toMatchObject({
        message_reference: { message_id: ORIGINAL },
        allowed_mentions: { parse: [], replied_user: false },
        flags: MessageFlags.IsComponentsV2,
      });
  });

  test("添付の権限が外されたら、続きの画像を取らずに止め、まとめて消すボタンの返信で終える", async () => {
    let fetched = 0;
    const discord = new FakeDiscord({
      permissions: SEND | ATTACH | MANAGE,
      artworks,
      fetchImage: async (path) => {
        fetched += 1;
        return image(path);
      },
    });
    discord.answer = ({ method }) => {
      if (method === "POST") discord.setPermissions(SEND | MANAGE);
      return undefined;
    };
    discord.post(MANY);
    await discord.settle();
    expect(fetched).toBe(10);
    expect(discord.suppressed()).toBe(false);
    expect(discord.replies().map((r) => [r.files.length, buttonOf(r)])).toEqual([
      [10, null],
      [0, groupedTail],
    ]);
    expect(textOf(discord.replies()[1])).toContain("すべては出せなかった");
  });

  test("続きの画像を取るあいだに添付の権限が外されたら、その続きを送らない", async () => {
    let fetched = 0;
    const discord = new FakeDiscord({
      permissions: SEND | ATTACH | MANAGE,
      artworks,
      fetchImage: async (path) => {
        fetched += 1;
        if (fetched === 14) discord.setPermissions(SEND | MANAGE);
        return image(path);
      },
    });
    discord.post(MANY);
    await discord.settle();
    expect(discord.replies().map((r) => r.files.length)).toEqual([10, 0]);
    expect(discord.suppressed()).toBe(false);
  });

  test("送信の権限が外されたら、短い返信も送らない", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.answer = ({ method }) => {
      if (method === "POST") discord.setPermissions(0n);
      return undefined;
    };
    discord.post(MANY);
    await discord.settle();
    expect(discord.replies()).toHaveLength(1);
  });

  test("続きを送るあいだに元のメッセージが消されても、送った返信をまとめて消せるボタンを残す", async () => {
    const discord = new FakeDiscord({ load: async () => artworkOf(25) });
    discord.answer = () => {
      // 2 通目を送った後に消される。
      if (discord.replies().length === 3) discord.originalDeleted = true;
      return undefined;
    };
    const lines = await warningsOf(async () => {
      discord.post(MANY);
      await discord.settle();
    });
    expect(lines).toEqual(["作品 900000002 に続きの返信を送れない (50035)"]);
    const button = buttonOf(discord.replies()[3]);
    expect(discord.replies().map(buttonOf)).toEqual([null, null, grouped, groupedTail]);

    // ボタンの返信は、元のメッセージへの参照の無い普通のメッセージになっている。
    const tail = botReply("5000000000000004", null);
    discord.history = [
      botReply(FIRST_REPLY),
      botReply("5000000000000002"),
      // ほかのメッセージへの返信。
      botReply("5000000000000003", "4001"),
      tail,
    ];
    discord.press(button ?? "", POSTER, 0n, tail);
    await discord.settle();
    expect(discord.deleted()).toEqual([FIRST_REPLY, "5000000000000002", tail.id]);
    expect(followUps(discord)).toEqual([]);
  });

  test("続きの送信を、権限の不足で Discord が拒否したら終え、ほかの失敗ならボタンの返信を送る", async () => {
    for (const [answer, sizes] of [
      [denied, [10, 4]],
      [{ status: 403, body: { code: 50001, message: "Missing Access" } }, [10, 4]],
      [rejected, [10, 4, 0]],
    ] as const) {
      const discord = new FakeDiscord({ artworks });
      discord.answer = () => (discord.replies().length === 2 ? answer : undefined);
      const lines = await warningsOf(async () => {
        discord.post(MANY);
        await discord.settle();
      });
      expect(discord.replies().map((r): number => r.files.length)).toEqual([...sizes]);
      expect(lines).toEqual([`作品 900000002 に続きの返信を送れない (${answer.body.code})`]);
    }
  });
});

// 「考え中」の応答を消す要求。
const DELETE_THINKING = "DELETE /webhooks/900/interaction-token/messages/@original";

describe("元のメッセージの埋め込み", () => {
  const permissions = SEND | ATTACH | MANAGE;

  test("すべてのリンクの作品を出し切ったら消す", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    discord.post(`${ONE} ${MANY}`);
    await discord.settle();
    expect(discord.suppressed()).toBe(true);
    expect(discord.sent.at(-1)?.body.flags).toBe(MessageFlags.SuppressEmbeds);
  });

  test.each([
    ["ほかのリンクがある", `${ONE} https://example.com/`, permissions, artworks],
    ["応えられない作品がある", `${ONE} ${url("1")}`, permissions, artworks],
    ["メッセージの管理の権限が無い", ONE, SEND | ATTACH, artworks],
    [
      "出し切れなかったページがある",
      MANY,
      permissions,
      { "900000002": { illust: many, pages: manyPages.slice(0, 12) } },
    ],
  ])("%s ときは消さない", async (_name, content, bits, loaded) => {
    const discord = new FakeDiscord({ permissions: bits, artworks: loaded });
    discord.post(content);
    await discord.settle();
    expect(discord.replies().length).toBeGreaterThanOrEqual(1);
    expect(discord.suppressed()).toBe(false);
  });

  test("続きの画像が一部しか取れなければ消さない", async () => {
    const discord = new FakeDiscord({
      permissions,
      artworks,
      fetchImage: async (path) => (path.includes("_p11_") ? null : image(path)),
    });
    discord.post(MANY);
    await discord.settle();
    expect(discord.replies().map((r) => r.files.length)).toEqual([10, 3]);
    expect(discord.suppressed()).toBe(false);
  });

  test("途中で添付の権限が外され、画像の無い返信をした作品があれば消さない", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    discord.answer = ({ method }) => {
      if (method === "POST") discord.setPermissions(SEND | MANAGE);
      return undefined;
    };
    discord.post(`${ONE} ${TWO_PAGES}`);
    await discord.settle();
    expect(discord.replies().map((r) => r.files.length)).toEqual([1, 0]);
    expect(discord.suppressed()).toBe(false);
  });

  test("処理のあいだにメッセージの管理かチャンネルを見る権限が外されたら消さない", async () => {
    for (const left of [SEND | ATTACH, permissions & ~PermissionFlagsBits.ViewChannel]) {
      const discord = new FakeDiscord({ permissions, artworks });
      discord.answer = ({ method }) => {
        if (method === "POST") discord.setPermissions(left);
        return undefined;
      };
      discord.post(ONE);
      await discord.settle();
      expect(discord.replies()).toHaveLength(1);
      expect(discord.suppressed()).toBe(false);
    }
  });

  test("初めから添付の権限が無いチャンネルでは、画像の無い返信でも出し切れたものとして消す", async () => {
    const discord = new FakeDiscord({ permissions: SEND | MANAGE, artworks });
    discord.post(MANY);
    await discord.settle();
    expect(discord.suppressed()).toBe(true);
  });

  const embeds = [{ type: "link", url: ONE }];

  test("消した後に付いた埋め込みを、3 回まで消し直す", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    discord.post(ONE);
    await discord.settle();
    discord.update(ONE);
    await discord.settle();
    expect(discord.suppressions()).toBe(1);
    for (const total of [2, 3, 4, 4]) {
      discord.update(ONE, { embeds, flags: MessageFlags.SuppressEmbeds });
      await discord.settle();
      expect(discord.suppressions()).toBe(total);
    }
    expect(discord.sent.at(-1)?.body.flags).toBe(MessageFlags.SuppressEmbeds);
  });

  test("消す要求の応答を待つあいだに付いた埋め込みも消し直す", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    let updated = false;
    discord.answer = ({ method }) => {
      if (method === "PATCH" && !updated) {
        updated = true;
        discord.update(ONE, { embeds });
      }
      return undefined;
    };
    discord.post(ONE);
    await discord.settle();
    expect(discord.suppressions()).toBe(2);
  });

  test("30 秒を過ぎて付いた埋め込みは消し直さない", async () => {
    for (const [elapsed, total] of [
      [29_999, 2],
      [30_000, 1],
    ] as const) {
      const discord = new FakeDiscord({ permissions, artworks });
      jest.useFakeTimers();
      try {
        discord.post(ONE);
        await discord.settle();
        jest.advanceTimersByTime(elapsed);
        discord.update(ONE, { embeds });
        await discord.settle();
      } finally {
        jest.useRealTimers();
      }
      expect(discord.suppressions()).toBe(total);
    }
  });

  test("埋め込みを消していないメッセージと、メッセージの管理の権限が外されたチャンネルでは、付いた埋め込みを消さない", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    discord.post(`${ONE} https://example.com/`);
    await discord.settle();
    // 更新後の本文のリンクでは止まらないよう、bot が応えた作品だけに書き換える。
    discord.update(ONE, { embeds });
    await discord.settle();
    expect(discord.suppressed()).toBe(false);

    const revoked = new FakeDiscord({ permissions, artworks });
    revoked.post(ONE);
    await revoked.settle();
    revoked.setPermissions(SEND | ATTACH);
    revoked.update(ONE, { embeds });
    await revoked.settle();
    expect(revoked.suppressions()).toBe(1);
  });

  test("投稿した人がほかのリンクを足すか別の作品に替えたら、付いた埋め込みを消さない", async () => {
    for (const [posted, edited] of [
      [ONE, `${ONE} https://example.com/`],
      [ONE, TWO_PAGES],
      [`${TWO_PAGES}/1`, `${TWO_PAGES}/2`],
    ] as const) {
      const discord = new FakeDiscord({ permissions, artworks });
      discord.post(posted);
      await discord.settle();
      discord.update(edited, { embeds });
      await discord.settle();
      expect(discord.suppressions()).toBe(1);
    }
  });

  test("前の消し直しが失敗しても、メニューの返信で始めた見張りは続ける", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    discord.post(ONE);
    await discord.settle();
    const held = Promise.withResolvers<undefined>();
    let waiting = false;
    discord.answer = ({ method, path }) => {
      if (method !== "PATCH" || !path.endsWith(ORIGINAL) || waiting) return undefined;
      waiting = true;
      return held.promise;
    };
    const lines = await warningsOf(async () => {
      discord.update(ONE, { embeds });
      await FakeDiscord.until(() => waiting);
      discord.command(ONE, permissions);
      await FakeDiscord.until(() => discord.replies().length === 2);
      // 返信の応答を受けて、新しい見張りが始まるまで待つ。その消す要求は、前の要求が終わるまで discord.js が送らない。
      for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
      held.reject(new Error("切断"));
      await discord.settle();
    });
    expect(lines).toEqual(["元のメッセージに後から付いた埋め込みを消せない (Error)"]);
    const before = discord.suppressions();
    discord.update(ONE, { embeds });
    await discord.settle();
    expect(discord.suppressions()).toBe(before + 1);
  });

  test("消し直しを Discord が拒否したら、ログに出して見張りをやめる", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    discord.post(ONE);
    await discord.settle();
    discord.answer = ({ method }) => (method === "PATCH" ? denied : undefined);
    const lines = await warningsOf(async () => {
      for (let i = 0; i < 2; i += 1) {
        discord.update(ONE, { embeds });
        await discord.settle();
      }
    });
    expect(discord.suppressions()).toBe(2);
    expect(lines).toEqual(["元のメッセージに後から付いた埋め込みを消せない (50013)"]);
  });

  test("Discord が拒否しても、メニューのコマンドの応答を終える", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    discord.answer = ({ path }) =>
      path === `/channels/${CHANNEL}/messages/${ORIGINAL}` ? denied : undefined;
    const lines = await warningsOf(async () => {
      discord.command(ONE, permissions);
      await discord.settle();
    });
    expect(discord.suppressed()).toBe(true);
    expect(lines).toEqual(["元のメッセージの埋め込みを消せない (50013)"]);
    expect(discord.requests().at(-1)).toBe(DELETE_THINKING);
  });
});

describe("メニューのコマンドの返信", () => {
  test("使った人が押せるボタンの付いた返信を出し、出し切れたら「考え中」の応答を消す", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.command(ONE);
    await discord.settle();
    expect(discord.replies().map(buttonOf)).toEqual([`pixiv-embed:delete:${OTHER}`]);
    expect(discord.notices()).toEqual([]);
    expect(discord.requests().at(-1)).toBe(DELETE_THINKING);
  });

  test("作品を取り始める前に、使った人にだけ見える「考え中」を返す", async () => {
    let before: unknown[] = [];
    const discord: FakeDiscord = new FakeDiscord({
      load: async () => {
        before = discord.sent.map((s) => s.body);
        return null;
      },
    });
    discord.command(ONE);
    await discord.settle();
    expect(before).toMatchObject([
      {
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: { flags: MessageFlags.Ephemeral },
      },
    ]);
  });

  test.each([
    [
      "作品の URL が無い",
      "こんにちは",
      SEND,
      {},
      "このメッセージには、応えられる pixiv の作品の URL が無い。",
    ],
    ["bot が送れないチャンネル", ONE, ATTACH, {}, "bot がこのチャンネルに返信を送れない。"],
    [
      "システムのメッセージ",
      ONE,
      SEND,
      { type: MessageType.ChannelPinnedMessage },
      "このメッセージには返信できない。",
    ],
  ])(
    "返信できなければ、使った人にだけ理由を伝える: %s",
    async (_name, content, permissions, extra, notice) => {
      const discord = new FakeDiscord({ artworks });
      discord.command(content, permissions, extra);
      await discord.settle();
      expect(discord.replies()).toEqual([]);
      expect(discord.notices()).toEqual([notice]);
      expect(discord.sent.at(-1)?.body.allowed_mentions).toMatchObject({ parse: [] });
    },
  );

  test("bot の知らないチャンネルでは、返信を試みずに、送れないと伝える", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.client.channels.cache.delete(CHANNEL);
    discord.command("こんにちは");
    await discord.settle();
    expect(discord.replies()).toEqual([]);
    expect(discord.notices()).toEqual(["bot がこのチャンネルに返信を送れない。"]);
  });

  test("bot と webhook のメッセージにも応え、その埋め込みは消さない", async () => {
    const permissions = SEND | ATTACH | MANAGE;
    for (const extra of [
      { author: { id: "800", username: "b", discriminator: "0", bot: true } },
      { webhook_id: "1" },
    ]) {
      const discord = new FakeDiscord({ permissions, artworks });
      discord.command(ONE, permissions, extra);
      await discord.settle();
      expect(discord.replies()).toHaveLength(1);
      expect(discord.suppressed()).toBe(false);
    }
  });

  test("Discord が伝えた権限に添付が無ければ、cache の権限にあっても画像を付けない", async () => {
    const discord = new FakeDiscord({ permissions: SEND | ATTACH, artworks });
    discord.command(ONE, SEND);
    await discord.settle();
    expect(discord.replies().map((r) => r.files)).toEqual([[]]);
    expect(discord.notices()).toEqual([]);
  });

  test("Discord が伝えた権限にメッセージの管理が無ければ、cache の権限にあっても埋め込みを消さない", async () => {
    for (const [permissions, suppressed] of [
      [SEND | ATTACH, false],
      [SEND | ATTACH | MANAGE, true],
    ] as const) {
      const discord = new FakeDiscord({ permissions: SEND | ATTACH | MANAGE, artworks });
      discord.command(ONE, permissions);
      await discord.settle();
      expect(discord.suppressed()).toBe(suppressed);
    }
  });

  test("続きを出し切れなかったら、その数を使った人にだけ伝える", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.answer = ({ method }) =>
      method === "POST" && discord.replies().length === 2 ? denied : undefined;
    await warningsOf(async () => {
      discord.command(`${MANY} ${ONE}`);
      await discord.settle();
    });
    expect(discord.notices()).toEqual([
      "2 件の作品のうち、2 件に返信した。\n1 件の作品は、すべてのページを出せなかった。",
    ]);
  });

  test("1 つのメッセージの上限を超えて省いた作品の数を、使った人にだけ伝える", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.command(`${ONE} ${TWO_PAGES} ${MANY} ${url("4")} ${url("5")}`);
    await discord.settle();
    expect(discord.replies()).toHaveLength(4);
    expect(discord.notices()).toEqual([expect.stringContaining("2 件")]);
  });

  test("年齢制限のある作品は、年齢制限の無いチャンネルでは画像を付けない", async () => {
    const discord = new FakeDiscord({ artworks: adultArtworks });
    discord.command(MANY);
    await discord.settle();
    expect(discord.replies().map((r) => r.files)).toEqual([[]]);
  });

  test("続きの途中で止めたときの短い返信にも、使った人が押せるボタンを付ける", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.answer = () => (discord.replies().length === 2 ? rejected : undefined);
    await warningsOf(async () => {
      discord.command(MANY);
      await discord.settle();
    });
    expect(buttonOf(discord.replies()[2])).toBe(
      `pixiv-embed:delete:${OTHER}:${FIRST_REPLY}:${ORIGINAL}`,
    );
  });

  test("同じメッセージに返信している途中なら、返信を重ねずに、終わってから使うよう伝える", async () => {
    const gate = Promise.withResolvers<Artwork>();
    const discord = new FakeDiscord({ load: () => gate.promise });
    discord.post(ONE);
    discord.command(ONE);
    await FakeDiscord.until(() => discord.notices().length > 0);
    expect(discord.notices()).toEqual([
      "このメッセージには今ほかの返信を出しているので、終わってから使う。",
    ]);
    gate.resolve({ illust: ugoira, pages: null });
    await discord.settle();
    expect(discord.replies()).toHaveLength(1);
    // 終わった後は、同じメッセージにまた使える。
    discord.command(ONE);
    await discord.settle();
    expect(discord.replies()).toHaveLength(2);
  });
});

// 押した人にだけ見える、続けて送った通知。
const followUps = (discord: FakeDiscord) =>
  discord.sent.flatMap((s) =>
    s.method === "POST" && s.path.startsWith("/webhooks/") ? [s.body] : [],
  );

describe("削除のボタン", () => {
  const LAST = "5000000000000005";
  const REFUSED =
    "削除できるのは、この返信を出させた人と、メッセージの管理の権限を持つ人だけである。";
  test("返信を出させた人と、メッセージの管理の権限を持つ人が消せる", async () => {
    for (const [user, permissions] of [
      [POSTER, 0n],
      [OTHER, MANAGE],
    ] as const) {
      const discord = new FakeDiscord();
      discord.press(single, user, permissions);
      await discord.settle();
      expect(discord.deleted()).toEqual([FIRST_REPLY]);
      expect(followUps(discord)).toEqual([]);
    }
  });

  test("再起動の後のように、bot が知らないスレッドの返信も消せる", async () => {
    const discord = new FakeDiscord();
    discord.press(single, POSTER, 0n, { ...botReply(FIRST_REPLY), channel_id: THREAD });
    await discord.settle();
    expect(discord.deleted(THREAD)).toEqual([FIRST_REPLY]);
  });

  test.each([
    ["1 通の返信", single],
    ["まとめて消す返信", grouped],
  ])("ほかの人が押しても消さず、押した人にだけ理由を伝える: %s", async (_name, button) => {
    const discord = new FakeDiscord();
    discord.press(button, OTHER, SEND | ATTACH);
    await discord.settle();
    expect(discord.requests()).toHaveLength(1);
    expect(discord.sent[0]?.body).toMatchObject({
      data: { content: REFUSED, flags: MessageFlags.Ephemeral },
    });
  });

  test("形の違う custom_id のボタンでは何もしない", async () => {
    const discord = new FakeDiscord();
    discord.press("pixiv-embed:delete:abc");
    discord.press("other:delete:600");
    await discord.settle();
    expect(discord.requests()).toEqual([]);
  });

  test("分けた作品は、同じ元のメッセージへの返信だけをまとめて消し、押された返信を最後に消す", async () => {
    const discord = new FakeDiscord();
    discord.history = [
      // 同じ元のメッセージの、前の作品への返信。
      botReply("5000000000000000"),
      botReply(FIRST_REPLY),
      botReply("5000000000000002", "4001"),
      // 利用者が同じ元のメッセージに返信したもの。
      { ...botReply("5000000000000003"), author: { id: OTHER } },
      botReply(LAST),
      botReply("5000000000000006"),
    ];
    discord.press(grouped, POSTER, 0n, botReply(LAST));
    await discord.settle();
    // 応答には 3 秒の期限があるので、返信を探す前に返す。
    expect(discord.sent[0]?.body.type).toBe(InteractionResponseType.DeferredMessageUpdate);
    expect(discord.deleted()).toEqual([FIRST_REPLY, LAST]);
    expect(followUps(discord)).toEqual([]);
  });

  test("ほかの返信をすべては見つけられなければ、見つけた分だけを消し、ボタンの返信を残して伝える", async () => {
    for (const [history, answer, deleted, original] of [
      // 押された返信まで読めなかった。
      [[botReply(FIRST_REPLY)], undefined, [FIRST_REPLY], ORIGINAL],
      // 履歴を読めなかった。
      [[], denied, [], ORIGINAL],
      // 押された返信に元のメッセージへの参照が無く、消す範囲を決められなかった。
      [[botReply(FIRST_REPLY), botReply(LAST)], undefined, [], null],
    ] as const) {
      const discord = new FakeDiscord();
      discord.history = [...history];
      discord.answer = ({ method }) => (method === "GET" ? answer : undefined);
      await warningsOf(async () => {
        discord.press(grouped, POSTER, 0n, botReply(LAST, original));
        await discord.settle();
      });
      expect(discord.deleted()).toEqual([...deleted]);
      expect(followUps(discord)).toMatchObject([
        {
          content: expect.stringContaining("すべては見つけられなかったので、この返信は残した"),
          flags: MessageFlags.Ephemeral,
        },
      ]);
    }
  });

  test("1 通だけの返信を Discord が消させなければ、押した人にだけ伝える", async () => {
    const discord = new FakeDiscord();
    discord.answer = ({ method }) => (method === "DELETE" ? denied : undefined);
    const lines = await warningsOf(async () => {
      discord.press(single);
      await discord.settle();
    });
    expect(followUps(discord)).toMatchObject([
      {
        content: expect.stringContaining("この返信を削除できなかった"),
        flags: MessageFlags.Ephemeral,
      },
    ]);
    expect(lines).toEqual(["返信を削除できない (50013)"]);
  });

  test("ほかの返信を消せなければ、残りを消してから、ボタンの返信を残して伝える", async () => {
    const discord = new FakeDiscord();
    discord.history = [botReply(FIRST_REPLY), botReply("5000000000000002"), botReply(LAST)];
    discord.answer = ({ method, path }) =>
      method === "DELETE" && path.endsWith(FIRST_REPLY) ? denied : undefined;
    const lines = await warningsOf(async () => {
      discord.press(grouped, POSTER, 0n, botReply(LAST));
      await discord.settle();
    });
    // FIRST_REPLY は消そうとして拒否された。
    expect(discord.deleted()).toEqual([FIRST_REPLY, "5000000000000002"]);
    expect(followUps(discord)).toMatchObject([
      {
        content: expect.stringContaining("この返信を削除できなかった"),
        flags: MessageFlags.Ephemeral,
      },
    ]);
    expect(lines[0]).toBe("返信を削除できない (50013)");
  });
});

test("本番の調査に使う /status の数に、返信、続き、埋め込みの抑制、メニュー、削除を数える", async () => {
  const before = status(undefined).counts;
  const permissions = SEND | ATTACH | MANAGE;
  const discord = new FakeDiscord({ permissions, artworks });
  discord.post(MANY);
  await discord.settle();
  discord.command(ONE);
  await discord.settle();
  discord.press(single);
  await discord.settle();
  const names = [
    "message.received",
    "reply.sent",
    "continuation.sent",
    "embed.suppressed",
    "menu.used",
    "delete.done",
  ];
  const { counts } = status(undefined);
  expect(names.map((name) => (counts[name] ?? 0) - (before[name] ?? 0))).toEqual([
    1, 2, 1, 1, 1, 1,
  ]);
});
