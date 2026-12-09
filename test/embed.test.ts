import { describe, expect, test } from "bun:test";

import {
  buildEmbed,
  buildOembed,
  buildUnavailableEmbed,
  commentToText,
  componentEmbedPayload,
  escapeLinkLabel,
  escapeMarkdown,
  masterSize,
  renderHtml,
  truncateBytes,
} from "../src/embed";
import type { IllustBody, PageBody } from "../src/pixiv";
import { parseIllust, parsePages } from "../src/pixiv";
import ugoiraIllust from "./fixtures/illust-900000001.json";
import manyIllust from "./fixtures/illust-900000002.json";
import tallIllust from "./fixtures/illust-900000003.json";
import manyPagesJson from "./fixtures/pages-900000002.json";
import tallPagesJson from "./fixtures/pages-900000003.json";

function must<T>(value: T | null): T {
  if (value === null) throw new Error("fixture did not parse");
  return value;
}

// 実測の応答を本番と同じ検証に通してから使う。
const tall: IllustBody = must(parseIllust(tallIllust.body));
const many: IllustBody = must(parseIllust(manyIllust.body));
const ugoira: IllustBody = must(parseIllust(ugoiraIllust.body));
const tallPages: PageBody[] = must(parsePages(tallPagesJson.body));
const manyPages: PageBody[] = must(parsePages(manyPagesJson.body));
const ORIGIN = "https://pixiv-embed.example.workers.dev";
const MANY_DIR = "/img/img-master/img/2026/12/07/16/44/43";

describe("masterSize", () => {
  test("長辺を 1200 に収める (実測: 1200x2064 → 698x1200)", () => {
    expect(masterSize(1200, 2064)).toEqual({ width: 698, height: 1200 });
    expect(masterSize(4189, 2976)).toEqual({ width: 1200, height: 853 });
  });

  test("1200 以下の画像は拡大しない", () => {
    expect(masterSize(800, 800)).toEqual({ width: 800, height: 800 });
  });
});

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

describe("truncateBytes", () => {
  test("上限以内はそのまま返す", () => {
    expect(truncateBytes("abc", 3)).toBe("abc");
  });

  test("UTF-8 のバイト数で切り、… (3 バイト) を足して上限に収める", () => {
    expect(truncateBytes("あ".repeat(100), 70)).toBe(`${"あ".repeat(22)}…`);
  });

  test("サロゲートペアを割らない", () => {
    expect(truncateBytes("😀".repeat(30), 20)).toBe("😀😀😀😀…");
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
      regular: "https://i.pximg.net/img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
    });
  });

  test.each([
    ["null", null],
    ["配列", []],
    ["xRestrict がない", { ...tallIllust.body, xRestrict: undefined }],
    ["xRestrict が文字列", { ...tallIllust.body, xRestrict: "0" }],
    ["restrict がない", { ...tallIllust.body, restrict: undefined }],
    ["tags がない", { ...tallIllust.body, tags: undefined }],
    ["pageCount が 0", { ...tallIllust.body, pageCount: 0 }],
    ["width が負", { ...tallIllust.body, width: -1 }],
    ["userName がない", { ...tallIllust.body, userName: undefined }],
  ])("作品情報の形が違えば null: %s", (_name, body) => {
    expect(parseIllust(body)).toBeNull();
  });

  test.each([
    ["null", { regular: null }],
    ["urls がない", undefined],
    ["regular がない", {}],
    ["regular が数値", { regular: 1 }],
  ])("画像の URL が無い作品も受け付け、ほかの項目を残す: %s", (_name, urls) => {
    const illust = parseIllust({ ...tallIllust.body, urls });
    expect(illust?.urls.regular).toBeNull();
    expect(illust?.illustTitle).toBe("縦に長い 2 枚の見本");
  });

  test("ページの一覧で URL の無いページも受け付け、ほかのページを残す", () => {
    const body = [{ ...tallPagesJson.body[0], urls: {} }, tallPagesJson.body[1]];
    expect(parsePages(body)?.map((p) => p.urls.regular)).toEqual([
      null,
      "https://i.pximg.net/img-master/img/2026/12/08/02/13/07/900000003_p1_master1200.jpg",
    ]);
  });

  test("形の違うタグは捨て、説明文がなければ空にする", () => {
    const parsed = parseIllust({
      ...tallIllust.body,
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

describe("buildEmbed", () => {
  test("複数ページの作品は /pages の各ページを縮小後の大きさ付きで出す", () => {
    const embed = buildEmbed(tall, tallPages, null);
    expect(embed.images).toEqual([
      {
        path: "/img/img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
        width: 698,
        height: 1200,
      },
      {
        path: "/img/img-master/img/2026/12/08/02/13/07/900000003_p1_master1200.jpg",
        width: 741,
        height: 1200,
      },
    ]);
    expect(embed.title).toBe("縦に長い 2 枚の見本");
    expect(embed.url).toBe("https://www.pixiv.net/artworks/900000003");
    expect(embed.author).toEqual({
      name: "見本の作者 C",
      url: "https://www.pixiv.net/users/900000103",
    });
    expect(embed.description).toBe(
      "全 2 枚\n\n試験のために合成した、縦に長い 2 枚の作品の説明文です。\n\n#見本 #Test/Fixture #縦長(2 枚) #合成・データ #試験用",
    );
  });

  test("5 枚以上の作品は最初の 4 枚を順に出し、総数を説明に書く", () => {
    const embed = buildEmbed(many, manyPages, null);
    expect(embed.images).toEqual([
      { path: `${MANY_DIR}/900000002_p0_master1200.jpg`, width: 1200, height: 853 },
      { path: `${MANY_DIR}/900000002_p1_master1200.jpg`, width: 1200, height: 915 },
      { path: `${MANY_DIR}/900000002_p2_master1200.jpg`, width: 1200, height: 798 },
      { path: `${MANY_DIR}/900000002_p3_master1200.jpg`, width: 629, height: 1200 },
    ]);
    expect(embed.description).toStartWith("全 14 枚 (最初の 4 枚を表示)\n\n14 枚の見本の作品");
  });

  test("タイトルは 70 バイト、説明は 350 バイトで切る", () => {
    const embed = buildEmbed(
      {
        ...ugoira,
        illustType: 0,
        illustTitle: "あ".repeat(30),
        illustComment: "a".repeat(400),
        tags: { tags: [] },
      },
      null,
      null,
    );
    expect(embed.title).toBe(`${"あ".repeat(22)}…`);
    expect(embed.description).toBe(`${"a".repeat(347)}…`);
  });

  test("保存した一覧が作品のページ数より長くても、ページ数を超える番号は指定なしとして扱う", () => {
    const embed = buildEmbed({ ...tall, pageCount: 1 }, tallPages, 2);
    expect(embed.images.map((i) => i.path)).toEqual([
      "/img/img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg",
    ]);
    expect(embed.description).not.toContain("枚目");
  });

  test("指定したページの画像が欠けていれば、そのことを説明に書く", () => {
    const holes = manyPages.map((p, i) => (i === 4 ? { ...p, urls: { regular: null } } : p));
    const embed = buildEmbed(many, holes, 5);
    expect(embed.images).toEqual([]);
    expect(embed.description).toStartWith("全 14 枚中 5 枚目 (画像を取得できなかった)\n\n");
  });

  test("一覧が作品のページ数より短ければ、一覧に無いページの指定は画像を取得できなかったと書く", () => {
    const embed = buildEmbed(many, manyPages.slice(0, 4), 5);
    expect(embed.images).toEqual([]);
    expect(embed.description).toStartWith("全 14 枚中 5 枚目 (画像を取得できなかった)\n\n");
  });

  test("ページ番号を指定するとその 1 枚だけを出す", () => {
    const embed = buildEmbed(many, manyPages, 5);
    expect(embed.images).toEqual([
      { path: `${MANY_DIR}/900000002_p4_master1200.jpg`, width: 1200, height: 757 },
    ]);
    expect(embed.description).toStartWith("全 14 枚中 5 枚目");
  });

  test("範囲外のページ番号は指定なしとして扱う", () => {
    const embed = buildEmbed(many, manyPages, 99);
    expect(embed.images.map((i) => i.path)).toEqual([
      `${MANY_DIR}/900000002_p0_master1200.jpg`,
      `${MANY_DIR}/900000002_p1_master1200.jpg`,
      `${MANY_DIR}/900000002_p2_master1200.jpg`,
      `${MANY_DIR}/900000002_p3_master1200.jpg`,
    ]);
    expect(embed.description).toStartWith("全 14 枚 (最初の 4 枚を表示)");
  });

  test("使える URL が 1 ページも無い一覧は、取れなかった一覧と同じく表紙だけを出す", () => {
    const empty = manyPages.map((p) => ({ ...p, urls: { regular: null } }));
    const embed = buildEmbed(many, empty, null);
    expect(embed.images).toEqual([
      { path: `${MANY_DIR}/900000002_p0_master1200.jpg`, width: 1200, height: 853 },
    ]);
    expect(embed.gallery).toEqual(embed.images);
    const selected = buildEmbed(many, empty, 2);
    expect(selected.images).toEqual(embed.images);
    expect(selected.description).not.toContain("枚目");
  });

  test("一覧の 1 ページ目の URL が欠けていれば表紙で補い、欠けたページを飛ばしたら「最初の」と書かない", () => {
    const holes = manyPages.map((p, i) =>
      i === 0 || i === 2 ? { ...p, urls: { regular: null } } : p,
    );
    const embed = buildEmbed(many, holes, null);
    expect(embed.images.map((i) => i.path)).toEqual([
      `${MANY_DIR}/900000002_p0_master1200.jpg`,
      `${MANY_DIR}/900000002_p1_master1200.jpg`,
      `${MANY_DIR}/900000002_p3_master1200.jpg`,
    ]);
    expect(embed.images[0]).toEqual({
      path: `${MANY_DIR}/900000002_p0_master1200.jpg`,
      width: 1200,
      height: 853,
    });
    expect(embed.description).toStartWith("全 14 枚 (3 枚を表示)");
    expect(buildEmbed(many, holes, 1).images.map((i) => i.path)).toEqual([
      `${MANY_DIR}/900000002_p0_master1200.jpg`,
    ]);
  });

  test("ページの一覧が取れなかったら 1 枚目だけを出し、ページ指定は効かせない", () => {
    const embed = buildEmbed(many, null, 5);
    expect(embed.images).toEqual([
      { path: `${MANY_DIR}/900000002_p0_master1200.jpg`, width: 1200, height: 853 },
    ]);
    expect(embed.description).toStartWith("全 14 枚 (最初の 1 枚を表示)");
  });

  test("うごイラは 1 枚目の静止画を出し、その旨を書く", () => {
    const embed = buildEmbed(ugoira, null, null);
    expect(embed.images).toEqual([
      {
        path: "/img/img-master/img/2026/12/07/00/18/41/900000001_master1200.jpg",
        width: 800,
        height: 800,
      },
    ]);
    expect(embed.description).toStartWith(
      "うごイラ (1 枚目の静止画)\n\nうごイラの試験のために合成した説明文で",
    );
    expect(embed.description).toContain("FANBOX：https://example.com/fanbox/\n");
  });

  test.each([
    [1, "R-18"],
    [2, "R-18G"],
    [3, "年齢制限あり"],
  ])("xRestrict %d の作品も画像を出し、区分を説明の先頭に書く", (xRestrict, label) => {
    const embed = buildEmbed({ ...tall, xRestrict }, tallPages, null);
    expect(embed.images).toHaveLength(2);
    expect(embed.description).toStartWith(`${label} · 全 2 枚\n\n試験のために合成した`);
  });

  test("AI 生成作品は説明に書く", () => {
    const embed = buildEmbed({ ...ugoira, aiType: 2 }, null, null);
    expect(embed.description).toStartWith("うごイラ (1 枚目の静止画) · AI 生成作品\n\n");
  });

  test("画像の URL が許可する形でなければ出さない", () => {
    const original =
      "https://i.pximg.net/img-original/img/2026/12/07/00/18/41/900000001_ugoira0.jpg";
    expect(buildEmbed({ ...ugoira, urls: { regular: original } }, null, null).images).toEqual([]);
    expect(buildEmbed({ ...ugoira, urls: { regular: null } }, null, null).images).toEqual([]);
  });
});

describe("renderHtml", () => {
  test("OG タグ、画像ごとの大きさ、oEmbed へのリンクを出す", () => {
    const html = renderHtml(buildEmbed(tall, tallPages, null), ORIGIN);
    const dir = `${ORIGIN}/img/img-master/img/2026/12/08/02/13/07`;
    expect(html).toContain('<meta property="og:title" content="縦に長い 2 枚の見本">');
    expect(html).toContain(
      [
        `<meta property="og:image" content="${dir}/900000003_p0_master1200.jpg">`,
        '<meta property="og:image:width" content="698">',
        '<meta property="og:image:height" content="1200">',
        `<meta property="og:image" content="${dir}/900000003_p1_master1200.jpg">`,
        '<meta property="og:image:width" content="741">',
        '<meta property="og:image:height" content="1200">',
      ].join("\n"),
    );
    expect(html).toContain(
      '<meta property="og:url" content="https://www.pixiv.net/artworks/900000003">',
    );
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain('<meta property="og:pubdate" content="2026-12-07T17:13:00+00:00">');
    expect(html).toContain(
      `<link rel="alternate" type="application/json+oembed" href="${ORIGIN}/oembed?id=900000003">`,
    );
    expect(html.match(/property="og:image"/g)).toHaveLength(2);
  });

  test("作品名、説明文、タグの HTML を逃がす", () => {
    const embed = buildEmbed(
      {
        ...ugoira,
        illustTitle: '"><script>x</script>',
        illustComment: "&lt;img src=x onerror=y&gt; 'q'",
        tags: { tags: [{ tag: '"><b>' }] },
      },
      null,
      null,
    );
    const html = renderHtml(embed, ORIGIN);
    expect(html).toContain(
      '<meta property="og:title" content="&quot;&gt;&lt;script&gt;x&lt;/script&gt;">',
    );
    expect(html).toContain(
      '<meta property="og:description" content="うごイラ (1 枚目の静止画)\n\n&lt;img src=x onerror=y&gt; &#39;q&#39;\n\n#&quot;&gt;&lt;b&gt;">',
    );
    expect(html).toContain("<title>&quot;&gt;&lt;script&gt;x&lt;/script&gt;</title>");
  });

  test("取得できなかった作品は画像なしの summary で、oEmbed を出さない", () => {
    const html = renderHtml(buildUnavailableEmbed("123"), ORIGIN);
    expect(html).toContain('<meta property="og:title" content="pixiv の作品 123">');
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    expect(html).not.toContain("og:image");
    expect(html).not.toContain("oembed");
    expect(html).not.toContain("og:pubdate");
  });
});

// renderHtml が出した Component Embed の <script> の中身を、JSON として解く前のまま取り出す。
function rawPayloadOf(html: string): string {
  const match =
    /<script id="discord:component-embed" type="application\/json">(.*?)<\/script>/s.exec(html);
  if (match?.[1] === undefined) throw new Error("component embed not found");
  return match[1];
}

// 同じ <script> の中身を JSON として解く。
function componentOf(html: string): {
  component: {
    type: number;
    accent_color: number;
    components: { type: number; content?: string; items?: { media: { url: string } }[] }[];
  };
} {
  return JSON.parse(rawPayloadOf(html));
}

describe("Component Embed", () => {
  test("11 枚以上の作品は、最初の 10 枚をギャラリーに出し、og:image は 4 枚のまま残す", () => {
    const html = renderHtml(buildEmbed(many, manyPages, null), ORIGIN);
    const { component } = componentOf(html);
    expect(component.type).toBe(17);
    expect(component.accent_color).toBe(0x00_96_fa);
    const [text, gallery] = component.components;
    expect(text?.type).toBe(10);
    expect(text?.content).toBe(
      [
        "## [見本の表紙&裏表紙 \\(14 枚\\)](https://www.pixiv.net/artworks/900000002)",
        "[Sample\\-B](https://www.pixiv.net/users/900000102)",
        "",
        "全 14 枚 \\(最初の 10 枚を表示\\)",
        "",
        "14 枚の見本の作品として合成した説明文です！　横長と縦長の画像が混ざっている",
        "本文は合成した値で、実在の作品とは関係ない。表示の試験にだけ使う",
        "",
        "\\#オリジナル \\#見本の作品 \\#Sample",
      ].join("\n"),
    );
    expect(gallery?.type).toBe(12);
    expect(gallery?.items?.map((item) => item.media.url)).toEqual(
      Array.from({ length: 10 }, (_, i) => `${ORIGIN}${MANY_DIR}/900000002_p${i}_master1200.jpg`),
    );
    expect(html.match(/property="og:image"/g)).toHaveLength(4);
    expect(html).toContain('content="全 14 枚 (最初の 4 枚を表示)');
  });

  test("ページ番号を指定するとギャラリーもその 1 枚だけにする", () => {
    const { component } = componentOf(renderHtml(buildEmbed(many, manyPages, 5), ORIGIN));
    expect(component.components[1]?.items).toEqual([
      { media: { url: `${ORIGIN}${MANY_DIR}/900000002_p4_master1200.jpg` } },
    ]);
  });

  test("画像の無い作品はギャラリーを置かず、本文だけを出す", () => {
    const embed = buildEmbed({ ...ugoira, urls: { regular: null } }, null, null);
    const { components } = componentOf(renderHtml(embed, ORIGIN)).component;
    expect(components).toHaveLength(1);
    expect(components[0]?.type).toBe(10);
    expect(components[0]?.content).toStartWith(
      "## [跳ねる見本](https://www.pixiv.net/artworks/900000001)",
    );
  });

  test("<script> を閉じうる文字を、HTML に出した JSON の中に生で置かない", () => {
    const embed = buildEmbed(
      { ...ugoira, illustTitle: "</script><b>&", illustComment: "a\u2028b" },
      null,
      null,
    );
    const html = renderHtml(embed, ORIGIN);
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(rawPayloadOf(html)).not.toMatch(/[<>&\u2028\u2029]/);
    const content = componentOf(html).component.components[0]?.content ?? "";
    expect(content).toStartWith("## [\\</script\\>\\<b\\>&]");
    expect(content).toContain("a\u2028b");
  });

  test("JSON が 3000 バイトを超えるときは本文を短くして収め、年齢区分は作者の行に残す", () => {
    const embed = buildEmbed(
      { ...many, xRestrict: 1, illustComment: "<".repeat(2000), tags: { tags: [] } },
      manyPages,
      null,
    );
    const html = renderHtml(embed, ORIGIN);
    expect(new TextEncoder().encode(rawPayloadOf(html)).length).toBeLessThanOrEqual(3000);
    const content = componentOf(html).component.components[0]?.content ?? "";
    expect(content.split("\n")[1]).toBe(
      "[Sample\\-B](https://www.pixiv.net/users/900000102) · R\\-18",
    );
    expect(content).toEndWith("…");
    // 本文は 1000 バイトの「<」(JSON では 1 文字 8 バイト) なので、そのままでは 3000 バイトに収まらない。
    expect(content).toContain("全 14 枚 \\(最初の 10 枚を表示\\)\n\n\\<\\<");
    expect(content.match(/\\</g)?.length ?? 0).toBeLessThan(200);
    expect(componentOf(html).component.components[1]?.items).toHaveLength(10);
  });

  test("本文を空にしても収まらないほど origin が長ければ、Component Embed を出さず OG だけにする", () => {
    const longOrigin = `https://${"a".repeat(300)}.example`;
    const embed = buildEmbed(many, manyPages, null);
    expect(componentEmbedPayload(embed, longOrigin)).toBeNull();
    const html = renderHtml(embed, longOrigin);
    expect(html).not.toContain("discord:component-embed");
    expect(html).toContain('<meta property="og:title" content="見本の表紙&amp;裏表紙 (14 枚)">');
    expect(html.match(/property="og:image"/g)).toHaveLength(4);
  });

  test("取得できなかった作品には出さない", () => {
    const html = renderHtml(buildUnavailableEmbed("123"), ORIGIN);
    expect(html).not.toContain("discord:component-embed");
    expect(html).toContain('<meta property="og:title" content="pixiv の作品 123">');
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

describe("buildOembed", () => {
  test("作者名と作者ページを出す", () => {
    expect(buildOembed(tall)).toEqual({
      version: "1.0",
      type: "link",
      author_name: "見本の作者 C",
      author_url: "https://www.pixiv.net/users/900000103",
      provider_name: "pixiv",
      provider_url: "https://www.pixiv.net",
    });
  });
});
