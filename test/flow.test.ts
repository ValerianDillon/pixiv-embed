// メッセージ、メニューのコマンド、削除のボタンを受けてから、Discord に何を送るか (送らないか) の試験。

import type { Mock } from "bun:test";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import { ChannelType, MessageFlags, MessageType, PermissionFlagsBits } from "discord.js";

import type { Artwork } from "../src/artwork";
import {
  ATTACH,
  BOT,
  botReply,
  buttonOf,
  CHANNEL,
  FakeDiscord,
  FIRST_REPLY,
  MANAGE,
  ORIGINAL,
  OTHER,
  POSTER,
  SEND,
  THREAD,
} from "./discord";
import { fixtures, warningsOf } from "./helpers";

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

const textOf = (value: unknown) => JSON.stringify(value);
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
    ["DM", { guild_id: undefined, channel_id: "999", channel_type: ChannelType.DM }],
  ])("%s には応えない", async (_name, extra) => {
    const discord = new FakeDiscord({ artworks });
    discord.post(ONE, extra);
    await discord.settle();
    expect(discord.requests()).toEqual([]);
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

  test("スレッドには返信し、ロックされたスレッドには何も送らない", async () => {
    const open = new FakeDiscord({ artworks });
    open.addThread(false);
    open.post(ONE, { channel_id: THREAD });
    await open.settle();
    expect(open.replies(THREAD)).toHaveLength(1);
    const locked = new FakeDiscord({ artworks });
    locked.addThread(true);
    locked.post(ONE, { channel_id: THREAD });
    await locked.settle();
    expect(locked.requests()).toEqual([]);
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
    expect(textOf(discord.replies()[0]?.body)).toContain(
      "このチャンネルではファイルを添付できない",
    );
  });

  test("1 作品の失敗で残りの作品を諦めず、作品の順に返信する", async () => {
    const discord = new FakeDiscord({ artworks });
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

  test("1 人が 1 分に応えさせられるのは、メッセージをまたいで 10 作品までにする", async () => {
    const discord = new FakeDiscord({ artworks });
    for (let i = 0; i < 6; i += 1) {
      discord.post(`${ONE} ${TWO_PAGES}`);
      await discord.settle();
    }
    expect(discord.replies()).toHaveLength(10);
  });

  test("処理のあいだに 1 人の作品が待ち行列を埋めても、同時に取るのは 3 作品、待つのは 20 作品までにする", async () => {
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
    discord.answer = ({ method }) => (method === "GET" ? undefined : rejected);
    const lines = await warningsOf(async () => {
      discord.post(`ひみつの本文 ${ONE}`);
      await discord.settle();
      discord.press(single);
      await discord.settle();
      discord.command(`ひみつの本文 ${ONE}`);
      await discord.settle();
    });
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const secret of ["ひみつ", POSTER, OTHER, CHANNEL, ORIGINAL])
      expect(lines.join("\n")).not.toContain(secret);
    expect([...discord.client.users.cache.keys()]).toEqual([BOT]);
    const channel = discord.client.channels.cache.get(CHANNEL);
    expect(channel?.isTextBased() === true && channel.messages.cache.size).toBe(0);
    expect(discord.client.guilds.cache.first()?.members.cache.map((m) => m.id)).toEqual([BOT]);
  });
});

describe("年齢制限のある作品", () => {
  test("年齢制限の無いチャンネルでは画像を取らず、作品名だけを返信する", async () => {
    const paths: string[] = [];
    const discord = new FakeDiscord({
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
  });

  test("スレッドでは親のチャンネルの年齢制限に従い、画像を取った後にも読み直す", async () => {
    const discord = new FakeDiscord({ artworks: adultArtworks });
    discord.nsfw = true;
    discord.addThread(false);
    discord.post(ONE, { channel_id: THREAD });
    await discord.settle();
    expect(discord.replies(THREAD).map((r) => r.files.length)).toEqual([1]);
    const reads = [`GET /channels/${THREAD}`, `GET /channels/${CHANNEL}`];
    expect(discord.requests().slice(0, 4)).toEqual([...reads, ...reads]);
  });

  test("続きを送る前に年齢制限が外されたら、続きの画像を送らず、まとめて消すボタンの返信で終える", async () => {
    const discord = new FakeDiscord({ artworks: adultArtworks });
    discord.nsfw = true;
    discord.answer = ({ method }) => {
      // 1 通目を送ったところで、チャンネルの年齢制限を外す。
      if (method === "POST") discord.nsfw = false;
      return undefined;
    };
    discord.post(MANY);
    await discord.settle();
    expect(discord.replies().map((r) => r.files.length)).toEqual([10, 0]);
    expect(buttonOf(discord.replies()[1])).toBe(grouped);
  });
});

describe("続きの返信", () => {
  test("最後の 1 通にだけ、1 通目からまとめて消す削除のボタンを付ける", async () => {
    const pages = Array.from({ length: 25 }, (_, n) => ({
      width: 1,
      height: 1,
      urls: { regular: many.urls.regular?.replace("_p0_", `_p${n}_`) ?? null },
    }));
    const discord = new FakeDiscord({
      load: async () => ({ illust: { ...many, pageCount: 25 }, pages }),
    });
    discord.post(MANY);
    await discord.settle();
    expect(discord.replies().map((r) => [r.files.length, buttonOf(r)])).toEqual([
      [10, null],
      [10, null],
      [5, grouped],
    ]);
  });

  test("添付の権限が外されたら、続きの画像を取らずに止め、まとめて消すボタンの返信で終える", async () => {
    let fetched = 0;
    const discord = new FakeDiscord({
      artworks,
      fetchImage: async (path) => {
        fetched += 1;
        return image(path);
      },
    });
    discord.answer = ({ method }) => {
      if (method === "POST") discord.setPermissions(SEND);
      return undefined;
    };
    discord.post(MANY);
    await discord.settle();
    expect(fetched).toBe(10);
    expect(discord.replies().map((r) => [r.files.length, buttonOf(r)])).toEqual([
      [10, null],
      [0, grouped],
    ]);
  });

  test("続きの画像を取るあいだに添付の権限が外されたら、その続きを送らない", async () => {
    let fetched = 0;
    const discord = new FakeDiscord({
      artworks,
      fetchImage: async (path) => {
        fetched += 1;
        if (fetched === 14) discord.setPermissions(SEND);
        return image(path);
      },
    });
    discord.post(MANY);
    await discord.settle();
    expect(discord.replies().map((r) => r.files.length)).toEqual([10, 0]);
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

  test("続きの送信を、権限の不足で Discord が拒否したら終え、ほかの失敗ならボタンの返信を送る", async () => {
    for (const [answer, sizes] of [
      [denied, [10, 4]],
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

  test("処理のあいだにメッセージの管理の権限が外されたら消さない", async () => {
    const discord = new FakeDiscord({ permissions, artworks });
    discord.answer = ({ method }) => {
      if (method === "POST") discord.setPermissions(SEND | ATTACH);
      return undefined;
    };
    discord.post(ONE);
    await discord.settle();
    expect(discord.replies()).toHaveLength(1);
    expect(discord.suppressed()).toBe(false);
  });
});

describe("メニューのコマンドの返信", () => {
  test("使った人が押せるボタンの付いた返信を出し、出し切れたら「考え中」の応答を消す", async () => {
    const discord = new FakeDiscord({ artworks });
    discord.command(ONE);
    await discord.settle();
    expect(discord.replies().map(buttonOf)).toEqual([`pixiv-embed:delete:${OTHER}`]);
    expect(discord.notices()).toEqual([]);
    expect(discord.requests().at(-1)).toBe(
      "DELETE /webhooks/900/interaction-token/messages/@original",
    );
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
      discord.command(MANY);
      await discord.settle();
    });
    expect(discord.notices()).toEqual([
      "1 件の作品のうち、1 件に返信した。\n1 件の作品は、すべてのページを出せなかった。",
    ]);
  });

  test("同じメッセージに返信している途中なら、返信を重ねずに、終わってから使うよう伝える", async () => {
    const gate = Promise.withResolvers<Artwork>();
    const discord = new FakeDiscord({ load: () => gate.promise });
    discord.post(ONE);
    discord.command(ONE);
    await Bun.sleep(5);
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
  const LAST = "5003";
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

  test("ほかの人が押しても消さず、押した人にだけ理由を伝える", async () => {
    const discord = new FakeDiscord();
    discord.press(single, OTHER, SEND | ATTACH);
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
      botReply(FIRST_REPLY),
      botReply("5002", "4001"),
      botReply(LAST),
      botReply("5004"),
    ];
    discord.press(grouped, POSTER, 0n, botReply(LAST));
    await discord.settle();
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

  test("ほかの返信を消せなければ、残りを消してから、ボタンの返信を残して伝える", async () => {
    const discord = new FakeDiscord();
    discord.history = [botReply(FIRST_REPLY), botReply("5002"), botReply(LAST)];
    discord.answer = ({ method, path }) =>
      method === "DELETE" && path.endsWith(FIRST_REPLY) ? denied : undefined;
    const lines = await warningsOf(async () => {
      discord.press(grouped, POSTER, 0n, botReply(LAST));
      await discord.settle();
    });
    // FIRST_REPLY は消そうとして拒否された。
    expect(discord.deleted()).toEqual([FIRST_REPLY, "5002"]);
    expect(followUps(discord)).toMatchObject([
      {
        content: expect.stringContaining("この返信を削除できなかった"),
        flags: MessageFlags.Ephemeral,
      },
    ]);
    expect(lines[0]).toBe("返信を削除できない (50013)");
  });
});
