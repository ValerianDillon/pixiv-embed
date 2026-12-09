import { describe, expect, test } from "bun:test";

import {
  buildEmbed,
  buildOembed,
  buildUnavailableEmbed,
  commentToText,
  masterSize,
  renderHtml,
  truncateBytes,
} from "../src/embed";
import type { IllustBody, PageBody } from "../src/pixiv";
import { parseIllust, parsePages } from "../src/pixiv";
import ugoiraIllust from "./fixtures/illust-152932082.json";
import manyIllust from "./fixtures/illust-152951687.json";
import tallIllust from "./fixtures/illust-152973883.json";
import manyPagesJson from "./fixtures/pages-152951687.json";
import tallPagesJson from "./fixtures/pages-152973883.json";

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
        "tags",
        "urls",
        "userId",
        "userName",
        "width",
        "xRestrict",
      ].toSorted(),
    );
    expect(tall.urls).toEqual({
      regular: "https://i.pximg.net/img-master/img/2026/12/08/02/13/07/152973883_p0_master1200.jpg",
    });
  });

  test.each([
    ["null", null],
    ["配列", []],
    ["xRestrict がない", { ...tallIllust.body, xRestrict: undefined }],
    ["xRestrict が文字列", { ...tallIllust.body, xRestrict: "0" }],
    ["urls がない", { ...tallIllust.body, urls: undefined }],
    ["urls.regular が数値", { ...tallIllust.body, urls: { regular: 1 } }],
    ["tags がない", { ...tallIllust.body, tags: undefined }],
    ["pageCount が 0", { ...tallIllust.body, pageCount: 0 }],
    ["width が負", { ...tallIllust.body, width: -1 }],
    ["userName がない", { ...tallIllust.body, userName: undefined }],
  ])("作品情報の形が違えば null: %s", (_name, body) => {
    expect(parseIllust(body)).toBeNull();
  });

  test("urls.regular が null の作品は受け付ける (画像だけ出さない)", () => {
    expect(parseIllust({ ...tallIllust.body, urls: { regular: null } })?.urls.regular).toBeNull();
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
        path: "/img/img-master/img/2026/12/08/02/13/07/152973883_p0_master1200.jpg",
        width: 698,
        height: 1200,
      },
      {
        path: "/img/img-master/img/2026/12/08/02/13/07/152973883_p1_master1200.jpg",
        width: 741,
        height: 1200,
      },
    ]);
    expect(embed.title).toBe("何度見ても好きですあの宝具");
    expect(embed.url).toBe("https://www.pixiv.net/artworks/152973883");
    expect(embed.hasAuthor).toBe(true);
    expect(embed.description).toBe(
      "全 2 枚\n\n宝具の真似してるの描こうとしたらなんか違う感じになりました。\n\n#幼児化 #Fate/GrandOrder #エレシュキガル(水着) #スペース・エレシュキガル #藤丸立香",
    );
  });

  test("5 枚以上の作品は最初の 4 枚を順に出し、総数を説明に書く", () => {
    const embed = buildEmbed(many, manyPages, null);
    expect(embed.images).toEqual([
      { path: `${MANY_DIR}/152951687_p0_master1200.jpg`, width: 1200, height: 853 },
      { path: `${MANY_DIR}/152951687_p1_master1200.jpg`, width: 1200, height: 915 },
      { path: `${MANY_DIR}/152951687_p2_master1200.jpg`, width: 1200, height: 798 },
      { path: `${MANY_DIR}/152951687_p3_master1200.jpg`, width: 629, height: 1200 },
    ]);
    expect(embed.description).toStartWith("全 14 枚 (最初の 4 枚を表示)\n\n冬コミ新刊");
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

  test("ページ番号を指定するとその 1 枚だけを出す", () => {
    const embed = buildEmbed(many, manyPages, 5);
    expect(embed.images).toEqual([
      { path: `${MANY_DIR}/152951687_p4_master1200.jpg`, width: 1200, height: 757 },
    ]);
    expect(embed.description).toStartWith("全 14 枚中 5 枚目");
  });

  test("範囲外のページ番号は指定なしとして扱う", () => {
    const embed = buildEmbed(many, manyPages, 99);
    expect(embed.images.map((i) => i.path)).toEqual([
      `${MANY_DIR}/152951687_p0_master1200.jpg`,
      `${MANY_DIR}/152951687_p1_master1200.jpg`,
      `${MANY_DIR}/152951687_p2_master1200.jpg`,
      `${MANY_DIR}/152951687_p3_master1200.jpg`,
    ]);
    expect(embed.description).toStartWith("全 14 枚 (最初の 4 枚を表示)");
  });

  test("ページの一覧が取れなかったら 1 枚目だけを出し、ページ指定は効かせない", () => {
    const embed = buildEmbed(many, null, 5);
    expect(embed.images).toEqual([
      { path: `${MANY_DIR}/152951687_p0_master1200.jpg`, width: 1200, height: 853 },
    ]);
    expect(embed.description).toStartWith("全 14 枚 (最初の 1 枚を表示)");
  });

  test("うごイラは 1 枚目の静止画を出し、その旨を書く", () => {
    const embed = buildEmbed(ugoira, null, null);
    expect(embed.images).toEqual([
      {
        path: "/img/img-master/img/2026/12/07/00/18/41/152932082_master1200.jpg",
        width: 800,
        height: 800,
      },
    ]);
    expect(embed.description).toStartWith(
      "うごイラ (1 枚目の静止画)\n\n誕生日だけどイラストとか特に何も用意してなかったので",
    );
    expect(embed.description).toContain("FANBOX：https://cafe.fanbox.cc/\n");
  });

  test.each([
    [1, "R-18 作品のため画像は表示しない"],
    [2, "R-18G 作品のため画像は表示しない"],
    [3, "年齢制限のある作品のため画像は表示しない"],
  ])("xRestrict %d の作品は画像を出さない", (xRestrict, note) => {
    const embed = buildEmbed({ ...tall, xRestrict }, tallPages, 1);
    expect(embed.images).toEqual([]);
    expect(embed.description).toStartWith(`${note} · 全 2 枚\n\n宝具の真似`);
  });

  test("AI 生成作品は説明に書く", () => {
    const embed = buildEmbed({ ...ugoira, aiType: 2 }, null, null);
    expect(embed.description).toStartWith("うごイラ (1 枚目の静止画) · AI 生成作品\n\n");
  });

  test("画像の URL が許可する形でなければ出さない", () => {
    const original =
      "https://i.pximg.net/img-original/img/2026/12/07/00/18/41/152932082_ugoira0.jpg";
    expect(buildEmbed({ ...ugoira, urls: { regular: original } }, null, null).images).toEqual([]);
    expect(buildEmbed({ ...ugoira, urls: { regular: null } }, null, null).images).toEqual([]);
  });
});

describe("renderHtml", () => {
  test("OG タグ、画像ごとの大きさ、oEmbed へのリンクを出す", () => {
    const html = renderHtml(buildEmbed(tall, tallPages, null), ORIGIN);
    const dir = `${ORIGIN}/img/img-master/img/2026/12/08/02/13/07`;
    expect(html).toContain('<meta property="og:title" content="何度見ても好きですあの宝具">');
    expect(html).toContain(
      [
        `<meta property="og:image" content="${dir}/152973883_p0_master1200.jpg">`,
        '<meta property="og:image:width" content="698">',
        '<meta property="og:image:height" content="1200">',
        `<meta property="og:image" content="${dir}/152973883_p1_master1200.jpg">`,
        '<meta property="og:image:width" content="741">',
        '<meta property="og:image:height" content="1200">',
      ].join("\n"),
    );
    expect(html).toContain(
      '<meta property="og:url" content="https://www.pixiv.net/artworks/152973883">',
    );
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain('<meta property="og:pubdate" content="2026-12-07T17:13:00+00:00">');
    expect(html).toContain(
      `<link rel="alternate" type="application/json+oembed" href="${ORIGIN}/oembed?id=152973883">`,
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

describe("buildOembed", () => {
  test("作者名と作者ページを出す", () => {
    expect(buildOembed(tall)).toEqual({
      version: "1.0",
      type: "link",
      author_name: "幸永",
      author_url: "https://www.pixiv.net/users/743604",
      provider_name: "pixiv",
      provider_url: "https://www.pixiv.net",
    });
  });
});
