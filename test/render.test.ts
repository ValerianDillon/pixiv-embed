import { describe, expect, test } from "bun:test";

import type { APIMessageTopLevelComponent } from "discord.js";
import { ButtonStyle, ComponentType } from "discord.js";

import type { Artwork } from "../src/artwork";
import { parseIllust, parsePages } from "../src/pixiv";
import type { ReplyInput } from "../src/render";
import {
  buildContinuationComponents,
  buildReplyComponents,
  buildTailComponents,
  deleteRow,
  parseDeleteId,
  withDeleteRow,
  commentToText,
  escapeLinkLabel,
  escapeMarkdown,
  replyText,
  selectImages,
  showsFullContent,
  truncateChars,
} from "../src/render";
import { fixtures } from "./helpers";

const { tall, many, ugoira, tallPages, manyPages, tallJson, tallPagesJson } = fixtures;
const TALL_DIR = "img-master/img/2026/12/08/02/13/07";
const MANY_DIR = "img-master/img/2026/12/07/16/44/43";

// selectImages で選んだ画像がすべて取れたとして返信の材料を作る。
function input(
  artwork: Artwork,
  page: number | null = null,
  options: {
    attached?: string[];
    withheld?: ReplyInput["imagesWithheld"];
    continued?: boolean;
  } = {},
): ReplyInput {
  const selection = selectImages(artwork.illust, artwork.pages, page);
  const withheld = options.withheld ?? null;
  const attached =
    options.attached ??
    (withheld === null ? selection.paths.map((p) => p.slice(p.lastIndexOf("/") + 1)) : []);
  return {
    artwork,
    selection,
    attachedNames: attached,
    imagesWithheld: withheld,
    posterId: "42",
    continued: options.continued ?? false,
  };
}

const HEAD_TALL =
  "-# pixiv\n**見本の作者 C**\n### [縦に長い 2 枚の見本](https://www.pixiv.net/artworks/900000003)";
const BODY_TALL =
  "試験のために合成した、縦に長い 2 枚の作品の説明文です。\n\n\\#見本 \\#Test/Fixture \\#縦長\\(2 枚\\) \\#合成・データ \\#試験用";

describe("commentToText", () => {
  test("br を改行にし、タグを除き、実体参照を戻す", () => {
    expect(
      commentToText('A<br />B&amp;C<br><br /><br /><a href="https://x">link</a> &#x3042;&#12354;'),
    ).toBe("A\nB&C\n\nlink ああ");
  });

  test("壊れた数値参照と未知の名前はそのまま残す", () => {
    expect(commentToText("&#99999999; &constructor; &toString;")).toBe(
      "&#99999999; &constructor; &toString;",
    );
  });
});

describe("truncateChars", () => {
  test("上限以内はそのまま返す", () => {
    expect(truncateChars("abc", 3)).toBe("abc");
  });

  test("UTF-16 の長さで切り、… を足して上限に収める", () => {
    expect(truncateChars("あ".repeat(100), 10)).toBe(`${"あ".repeat(9)}…`);
  });

  test("サロゲートペアを割らない", () => {
    expect(truncateChars("😀".repeat(30), 8)).toBe("😀😀😀…");
  });
});

describe("parseIllust と parsePages", () => {
  test("使う項目だけを残す", () => {
    expect(Object.keys(tall).toSorted()).toEqual(
      [
        "aiType",
        "createDate",
        "height",
        "illustComment",
        "illustId",
        "illustTitle",
        "illustType",
        "pageCount",
        "restrict",
        "tags",
        "urls",
        "userId",
        "userName",
        "width",
        "xRestrict",
      ].toSorted(),
    );
    expect(tall.urls).toEqual({
      regular: `https://i.pximg.net/${TALL_DIR}/900000003_p0_master1200.jpg`,
    });
  });

  test.each([
    ["null", null],
    ["配列", []],
    ["xRestrict がない", { ...tallJson.body, xRestrict: undefined }],
    ["xRestrict が文字列", { ...tallJson.body, xRestrict: "0" }],
    ["restrict がない", { ...tallJson.body, restrict: undefined }],
    ["tags がない", { ...tallJson.body, tags: undefined }],
    ["pageCount が 0", { ...tallJson.body, pageCount: 0 }],
    ["width が負", { ...tallJson.body, width: -1 }],
    ["userName がない", { ...tallJson.body, userName: undefined }],
  ])("作品情報の形が違えば null: %s", (_name, body) => {
    expect(parseIllust(body)).toBeNull();
  });

  test.each([
    ["null", { regular: null }],
    ["urls がない", undefined],
    ["regular がない", {}],
    ["regular が数値", { regular: 1 }],
  ])("画像の URL が無い作品も受け付け、ほかの項目を残す: %s", (_name, urls) => {
    const illust = parseIllust({ ...tallJson.body, urls });
    expect(illust?.urls.regular).toBeNull();
    expect(illust?.illustTitle).toBe("縦に長い 2 枚の見本");
  });

  test("ページの一覧で URL の無いページも受け付け、ほかのページを残す", () => {
    const body = [{ ...tallPagesJson.body[0], urls: {} }, tallPagesJson.body[1]];
    expect(parsePages(body)?.map((p) => p.urls.regular)).toEqual([
      null,
      `https://i.pximg.net/${TALL_DIR}/900000003_p1_master1200.jpg`,
    ]);
  });

  test("形の違うタグは捨て、説明文がなければ空にする", () => {
    const parsed = parseIllust({
      ...tallJson.body,
      illustComment: undefined,
      tags: { tags: [{ tag: "a" }, null, { tag: 1 }, { tag: "b" }] },
    });
    expect(parsed?.tags.tags).toEqual([{ tag: "a" }, { tag: "b" }]);
    expect(parsed?.illustComment).toBe("");
  });

  test.each([
    ["null", null],
    ["空の配列", []],
    ["null のページ", [tallPagesJson.body[0], null]],
    ["width のないページ", [{ ...tallPagesJson.body[0], width: undefined }]],
  ])("ページの一覧の形が違えば null: %s", (_name, body) => {
    expect(parsePages(body)).toBeNull();
  });
});

describe("selectImages", () => {
  test("複数ページの作品は一覧の各ページを順に選ぶ", () => {
    expect(selectImages(tall, tallPages, null)).toEqual({
      paths: [`${TALL_DIR}/900000003_p0_master1200.jpg`, `${TALL_DIR}/900000003_p1_master1200.jpg`],
      selectedPage: null,
      gaps: false,
    });
  });

  test("11 枚以上の作品は最初の 10 枚を選ぶ", () => {
    const { paths } = selectImages(many, manyPages, null);
    expect(paths).toHaveLength(10);
    expect(paths[0]).toBe(`${MANY_DIR}/900000002_p0_master1200.jpg`);
    expect(paths[9]).toBe(`${MANY_DIR}/900000002_p9_master1200.jpg`);
  });

  test("ページ番号を指定するとその 1 枚だけを選ぶ", () => {
    expect(selectImages(many, manyPages, 5)).toEqual({
      paths: [`${MANY_DIR}/900000002_p4_master1200.jpg`],
      selectedPage: 5,
      gaps: false,
    });
  });

  test("範囲外のページ番号と、保存した一覧が作品のページ数より長いときの超えた番号は、指定なしとして扱う", () => {
    expect(selectImages(many, manyPages, 99).selectedPage).toBeNull();
    expect(selectImages({ ...tall, pageCount: 1 }, tallPages, 2)).toEqual({
      paths: [`${TALL_DIR}/900000003_p0_master1200.jpg`],
      selectedPage: null,
      gaps: false,
    });
  });

  test("指定したページの画像が欠けているか、一覧がそのページまで無ければ、画像なしで欠けとして返す", () => {
    const holes = manyPages.map((p, i) => (i === 4 ? { ...p, urls: { regular: null } } : p));
    expect(selectImages(many, holes, 5)).toEqual({ paths: [], selectedPage: 5, gaps: true });
    expect(selectImages(many, manyPages.slice(0, 4), 5)).toEqual({
      paths: [],
      selectedPage: 5,
      gaps: true,
    });
  });

  test("別の作品の画像の URL が混ざったページは、画像なしで欠けとして扱う", () => {
    const foreign = manyPages.map((p, i) =>
      i === 1
        ? { ...p, urls: { regular: `https://i.pximg.net/${MANY_DIR}/900000009_p1_master1200.jpg` } }
        : p,
    );
    const { paths, gaps } = selectImages(many, foreign, null);
    expect(gaps).toBe(true);
    expect(paths.some((path) => path.includes("900000009"))).toBe(false);
    expect(paths).toHaveLength(9);
  });

  test("使える URL が 1 ページも無い一覧は、取れなかった一覧と同じく表紙だけを選び、ページ指定も効かせない", () => {
    const empty = manyPages.map((p) => ({ ...p, urls: { regular: null } }));
    const cover = [`${MANY_DIR}/900000002_p0_master1200.jpg`];
    expect(selectImages(many, empty, null).paths).toEqual(cover);
    expect(selectImages(many, empty, 2)).toEqual({ paths: cover, selectedPage: null, gaps: false });
    expect(selectImages(many, null, 5)).toEqual({ paths: cover, selectedPage: null, gaps: false });
  });

  test("一覧の 1 ページ目の URL が欠けていれば表紙で補い、ほかの欠けたページは飛ばす", () => {
    const holes = manyPages.map((p, i) =>
      i === 0 || i === 2 ? { ...p, urls: { regular: null } } : p,
    );
    const selected = selectImages(many, holes, null);
    expect(selected.paths.slice(0, 3)).toEqual([
      `${MANY_DIR}/900000002_p0_master1200.jpg`,
      `${MANY_DIR}/900000002_p1_master1200.jpg`,
      `${MANY_DIR}/900000002_p3_master1200.jpg`,
    ]);
    expect(selected.gaps).toBe(true);
  });

  test("画像の URL が許可する形でなければ選ばない", () => {
    const original =
      "https://i.pximg.net/img-original/img/2026/12/07/00/18/41/900000001_ugoira0.jpg";
    expect(selectImages({ ...ugoira, urls: { regular: original } }, null, null).paths).toEqual([]);
    expect(selectImages({ ...ugoira, urls: { regular: null } }, null, null).paths).toEqual([]);
  });
});

describe("showsFullContent", () => {
  test.each([
    [0, false, true],
    [0, true, true],
    [1, false, false],
    [1, true, true],
    [2, false, false],
    [2, true, true],
  ])("xRestrict %d、年齢制限のチャンネル %p なら %p", (xRestrict, ageRestricted, expected) => {
    expect(showsFullContent({ ...tall, xRestrict }, ageRestricted)).toBe(expected);
  });
});

describe("replyText", () => {
  test("作品名と作者のリンク、補足、説明文、タグを出す", () => {
    expect(replyText(input({ illust: tall, pages: tallPages }), false)).toBe(
      `${HEAD_TALL}\n全 2 枚\n\n${BODY_TALL}`,
    );
  });

  test("一部だけを出した作品は、出した枚数と総数を書く", () => {
    expect(replyText(input({ illust: many, pages: manyPages }), false)).toContain(
      "\n全 14 枚 (最初の 10 枚を表示)\n\n14 枚の見本の作品として",
    );
  });

  test("続きの返信に分けて出す作品は、総数と、11 枚目以降が続きの返信にあることを書く", () => {
    expect(
      replyText(input({ illust: many, pages: manyPages }, null, { continued: true }), false),
    ).toContain("\n全 14 枚 (続きは別の返信で表示)\n\n");
  });

  test("ページ番号を指定すると、何枚目かを書く。画像が無ければそのことも書く", () => {
    expect(replyText(input({ illust: many, pages: manyPages }, 5), false)).toContain(
      "\n全 14 枚中 5 枚目\n\n",
    );
    expect(replyText(input({ illust: many, pages: manyPages.slice(0, 4) }, 5), false)).toContain(
      "\n全 14 枚中 5 枚目 (画像を取得できなかった)\n\n",
    );
  });

  test("欠けたページを飛ばしたら「最初の」と書かない", () => {
    const holes = manyPages.map((p, i) => (i === 2 ? { ...p, urls: { regular: null } } : p));
    expect(replyText(input({ illust: many, pages: holes }), false)).toContain(
      "\n全 14 枚 (9 枚を表示)\n\n",
    );
  });

  test("取れなかった画像は数えない", () => {
    const text = replyText(
      input({ illust: tall, pages: tallPages }, null, {
        attached: ["900000003_p0_master1200.jpg"],
      }),
      false,
    );
    expect(text).toContain("\n全 2 枚 (1 枚を表示)\n\n");
    expect(
      replyText(input({ illust: tall, pages: tallPages }, null, { attached: [] }), false),
    ).toContain("\n全 2 枚 · 画像を取得できなかった\n\n");
  });

  test("うごイラと AI 生成作品は、その旨を書く", () => {
    expect(replyText(input({ illust: { ...ugoira, aiType: 2 }, pages: null }), false)).toContain(
      "\nうごイラ (1 枚目の静止画) · AI 生成作品\n\n",
    );
  });

  test.each([
    [1, "R-18"],
    [2, "R-18G"],
    [3, "年齢制限あり"],
  ])(
    "xRestrict %d の作品は、年齢制限のないチャンネルでは作品名と作者と補足だけを出す",
    (xRestrict, label) => {
      const artwork = { illust: { ...tall, xRestrict }, pages: tallPages };
      expect(replyText(input(artwork, null, { withheld: "age" }), false)).toBe(
        `${HEAD_TALL}\n${label} · 全 2 枚 · 画像、説明文、タグは年齢制限のあるチャンネルでのみ表示する`,
      );
    },
  );

  test("年齢制限のあるチャンネルでは、R-18 の作品も説明文とタグを出す", () => {
    const artwork = { illust: { ...tall, xRestrict: 1 }, pages: tallPages };
    expect(replyText(input(artwork), true)).toBe(`${HEAD_TALL}\nR-18 · 全 2 枚\n\n${BODY_TALL}`);
  });

  test("ファイルを添付できないチャンネルでは、そのことを書く", () => {
    expect(
      replyText(input({ illust: tall, pages: tallPages }, null, { withheld: "permission" }), false),
    ).toBe(`${HEAD_TALL}\n全 2 枚 · このチャンネルではファイルを添付できない\n\n${BODY_TALL}`);
  });

  test("4000 文字を超える本文は、打ち消す前の文字で切り詰めて収める", () => {
    const long = { ...ugoira, illustType: 0, illustComment: "_".repeat(5000), tags: { tags: [] } };
    const text = replyText(input({ illust: long, pages: null }), false);
    // Discord の Text Display の上限 (1 通の合計で 4000 文字) を、本番の定数に頼らず書く。
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toEndWith("\\_…");
  });

  test("作品名と作者名の記号は打ち消し、リンクのラベルと太字を閉じさせない", () => {
    const odd = {
      ...ugoira,
      illustTitle: "[a](https://evil.example)",
      userName: "*b* [c](https://evil.example)",
    };
    expect(replyText(input({ illust: odd, pages: null }), false)).toStartWith(
      "-# pixiv\n**\\*b\\* \\[c\\]\\(https://evil.example\\)**\n### [\\[a\\]\\(https://evil.example\\)](https://www.pixiv.net/artworks/900000001)",
    );
  });
});

describe("buildReplyComponents", () => {
  test("Container に本文と添付の Media Gallery を置き、削除のボタンを付ける", () => {
    expect(buildReplyComponents(input({ illust: tall, pages: tallPages }), false)).toEqual([
      {
        type: ComponentType.Container,
        components: [
          { type: ComponentType.TextDisplay, content: `${HEAD_TALL}\n全 2 枚\n\n${BODY_TALL}` },
          {
            type: ComponentType.MediaGallery,
            items: [
              { media: { url: "attachment://900000003_p0_master1200.jpg" } },
              { media: { url: "attachment://900000003_p1_master1200.jpg" } },
            ],
          },
        ],
      },
      {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.Button,
            style: ButtonStyle.Secondary,
            label: "削除",
            custom_id: "pixiv-embed:delete:42",
          },
        ],
      },
    ]);
  });

  test("添付が無ければ Media Gallery を置かない", () => {
    const [container] = buildReplyComponents(
      input({ illust: { ...tall, xRestrict: 1 }, pages: tallPages }, null, { withheld: "age" }),
      false,
    );
    expect(container).toMatchObject({
      type: ComponentType.Container,
      components: [{ type: ComponentType.TextDisplay }],
    });
    expect((container as { components: unknown[] }).components).toHaveLength(1);
  });
});

describe("escapeMarkdown と escapeLinkLabel", () => {
  test("書式の記号を打ち消し、文中の URL はそのまま残す", () => {
    expect(escapeMarkdown("a_b *c* [d](e) #tag > x https://example.com/a_b-c?q=1 end_")).toBe(
      "a\\_b \\*c\\* \\[d\\]\\(e\\) \\#tag \\> x https://example.com/a_b-c?q=1 end\\_",
    );
  });

  test("URL の直後の括弧と、行頭の番号付きリストを打ち消す", () => {
    expect(escapeMarkdown("[告知 https://example.com/info] (https://example.com/a)")).toBe(
      "\\[告知 https://example.com/info\\] \\(https://example.com/a\\)",
    );
    expect(escapeMarkdown("1. お知らせ\n 2. 次\n3 番目. ではない")).toBe(
      "1\\. お知らせ\n 2\\. 次\n3 番目. ではない",
    );
  });

  test("URL の中の対になった括弧は URL に残す", () => {
    expect(escapeMarkdown("(参考 https://en.wikipedia.org/wiki/Example_(disambiguation))")).toBe(
      "\\(参考 https://en.wikipedia.org/wiki/Example_(disambiguation)\\)",
    );
  });

  test("リンクのラベルでは URL も打ち消し、] でラベルが閉じないようにする", () => {
    expect(escapeLinkLabel("[告知 https://example.com/a_b]")).toBe(
      "\\[告知 https://example.com/a\\_b\\]",
    );
  });
});

describe("buildContinuationComponents", () => {
  test("作品名のリンクを書き、画像と削除のボタンを付ける", () => {
    expect(
      buildContinuationComponents(
        { ...many, illustTitle: "[a](https://evil.example)" },
        ["p10.jpg", "p11.jpg"],
        "42",
      ),
    ).toEqual([
      {
        type: ComponentType.Container,
        components: [
          {
            type: ComponentType.TextDisplay,
            content:
              "-# [\\[a\\]\\(https://evil.example\\)](https://www.pixiv.net/artworks/900000002) の続き",
          },
          {
            type: ComponentType.MediaGallery,
            items: [
              { media: { url: "attachment://p10.jpg" } },
              { media: { url: "attachment://p11.jpg" } },
            ],
          },
        ],
      },
      {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.Button,
            style: ButtonStyle.Secondary,
            label: "削除",
            custom_id: "pixiv-embed:delete:42",
          },
        ],
      },
    ]);
  });
});

const row = (customId: string): APIMessageTopLevelComponent => ({
  type: ComponentType.ActionRow,
  components: [
    {
      type: ComponentType.Button,
      style: ButtonStyle.Secondary,
      label: "削除",
      custom_id: customId,
    },
  ],
});

describe("削除のボタン", () => {
  test("まとめて消すボタンには、1 通目の返信の ID と作品 ID を付け、読み戻せる", () => {
    const group = { firstId: "1300000000000000001", artworkId: "900000002" };
    expect(deleteRow("42")).toEqual(row("pixiv-embed:delete:42"));
    expect(deleteRow("42", group)).toEqual(
      row("pixiv-embed:delete:42:1300000000000000001:900000002"),
    );
    expect(parseDeleteId("pixiv-embed:delete:42")).toEqual({ posterId: "42", group: null });
    expect(parseDeleteId("pixiv-embed:delete:42:1300000000000000001:900000002")).toEqual({
      posterId: "42",
      group,
    });
  });

  test("形の違う custom_id は読まない", () => {
    for (const id of [
      "pixiv-embed:other:42",
      "pixiv-embed:delete:",
      "pixiv-embed:delete:abc",
      "pixiv-embed:delete:42:1",
      "pixiv-embed:delete:42:1:x",
      "pixiv-embed:delete:42:1:2:3",
    ])
      expect(parseDeleteId(id)).toBeNull();
  });

  test("返信の最後の行 (削除のボタン) を置き換えるか外す", () => {
    const body = { type: ComponentType.TextDisplay, content: "本文" } as const;
    const old = deleteRow("42");
    const next = deleteRow("42", { firstId: "1", artworkId: "2" });
    expect(withDeleteRow([body, old], null)).toEqual([body]);
    expect(withDeleteRow([body, old], next)).toEqual([body, next]);
  });

  test("止めた作品の最後の短い返信は、作品名のリンクと、まとめて消すボタンを持つ", () => {
    const group = { firstId: "1300000000000000001", artworkId: "900000002" };
    expect(buildTailComponents({ ...many, illustTitle: "a*b" }, "42", group)).toEqual([
      {
        type: ComponentType.Container,
        components: [
          {
            type: ComponentType.TextDisplay,
            content:
              "-# [a\\*b](https://www.pixiv.net/artworks/900000002) のページを、すべては出せなかった",
          },
        ],
      },
      row("pixiv-embed:delete:42:1300000000000000001:900000002"),
    ]);
  });
});
