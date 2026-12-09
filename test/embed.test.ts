import { describe, expect, test } from "bun:test";

import {
  buildEmbed,
  buildOembed,
  buildUnavailableEmbed,
  commentToText,
  DESCRIPTION_MAX_BYTES,
  masterSize,
  renderHtml,
  TITLE_MAX_BYTES,
  truncateBytes,
} from "../src/embed";
import type { IllustBody } from "../src/pixiv";
import ugoiraIllust from "./fixtures/illust-152932082.json";
import manyIllust from "./fixtures/illust-152951687.json";
import tallIllust from "./fixtures/illust-152973883.json";
import manyPages from "./fixtures/pages-152951687.json";
import tallPages from "./fixtures/pages-152973883.json";

const tall = tallIllust.body as IllustBody;
const many = manyIllust.body as IllustBody;
const ugoira = ugoiraIllust.body as IllustBody;
const ORIGIN = "https://pixiv-embed.example.workers.dev";

const bytes = (s: string) => new TextEncoder().encode(s).length;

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

  test("壊れた数値参照はそのまま残す", () => {
    expect(commentToText("&#99999999;")).toBe("&#99999999;");
  });
});

describe("truncateBytes", () => {
  test("上限以内はそのまま返す", () => {
    expect(truncateBytes("abc", 3)).toBe("abc");
  });

  test("UTF-8 のバイト数で切り、… を足しても上限を超えない", () => {
    const out = truncateBytes("あ".repeat(100), 70);
    expect(bytes(out)).toBeLessThanOrEqual(70);
    expect(out.endsWith("…")).toBe(true);
  });

  test("サロゲートペアを割らない", () => {
    const out = truncateBytes("😀".repeat(30), 20);
    expect(out).toBe("😀😀😀😀…");
  });
});

describe("buildEmbed", () => {
  test("複数ページの作品は /pages の各ページを縮小後の大きさ付きで出す", () => {
    const embed = buildEmbed(tall, tallPages.body, null);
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
    expect(embed.authorName).toBe("幸永");
    expect(embed.authorUrl).toBe("https://www.pixiv.net/users/743604");
    expect(embed.description).toStartWith("全 2 枚\n\n宝具の真似");
    expect(embed.description).toContain("#幼児化 #Fate/GrandOrder");
  });

  test("5 枚以上の作品は最初の 4 枚だけを出し、総数を説明に書く", () => {
    const embed = buildEmbed(many, manyPages.body, null);
    expect(embed.images).toHaveLength(4);
    expect(embed.description).toStartWith("全 14 枚 (最初の 4 枚を表示)");
    expect(bytes(embed.description)).toBeLessThanOrEqual(DESCRIPTION_MAX_BYTES);
    expect(bytes(embed.title)).toBeLessThanOrEqual(TITLE_MAX_BYTES);
  });

  test("ページ番号を指定するとその 1 枚だけを出す", () => {
    const embed = buildEmbed(many, manyPages.body, 5);
    expect(embed.images).toHaveLength(1);
    expect(embed.images[0]?.path).toContain("152951687_p4_master1200");
    expect(embed.description).toStartWith("全 14 枚中 5 枚目");
  });

  test("範囲外のページ番号は指定なしとして扱う", () => {
    const embed = buildEmbed(many, manyPages.body, 99);
    expect(embed.images).toHaveLength(4);
  });

  test("ページの一覧が取れなかったら 1 枚目だけを出し、ページ指定は効かせない", () => {
    const embed = buildEmbed(many, null, 5);
    expect(embed.images).toHaveLength(1);
    expect(embed.images[0]?.path).toContain("152951687_p0_master1200");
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
    expect(embed.description).toStartWith("うごイラ (1 枚目の静止画)\n\n誕生日だけど");
    expect(embed.description).not.toContain("<a");
  });

  test("R-18 と R-18G は画像を出さない", () => {
    for (const [xRestrict, label] of [
      [1, "R-18"],
      [2, "R-18G"],
    ] as const) {
      const embed = buildEmbed({ ...tall, xRestrict }, tallPages.body, null);
      expect(embed.images).toEqual([]);
      expect(embed.description).toStartWith(`${label} 作品のため画像は表示しない`);
    }
  });

  test("AI 生成作品は説明に書く", () => {
    const embed = buildEmbed({ ...ugoira, aiType: 2 }, null, null);
    expect(embed.description).toStartWith("うごイラ (1 枚目の静止画) · AI 生成作品");
  });

  test("画像の URL が許可する形でなければ出さない", () => {
    const embed = buildEmbed({ ...ugoira, urls: { regular: null, original: null } }, null, null);
    expect(embed.images).toEqual([]);
  });
});

describe("renderHtml", () => {
  test("OG タグ、画像ごとの大きさ、oEmbed へのリンクを出す", () => {
    const html = renderHtml(buildEmbed(tall, tallPages.body, null), ORIGIN);
    expect(html).toContain('<meta property="og:title" content="何度見ても好きですあの宝具">');
    expect(html).toContain(
      `<meta property="og:image" content="${ORIGIN}/img/img-master/img/2026/12/08/02/13/07/152973883_p0_master1200.jpg">`,
    );
    expect(html).toContain('<meta property="og:image:width" content="698">');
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

  test("属性値の HTML を逃がす", () => {
    const embed = buildEmbed({ ...ugoira, illustTitle: '"><script>x</script>' }, null, null);
    const html = renderHtml(embed, ORIGIN);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
  });

  test("取得できなかった作品は画像なしの summary で、oEmbed を出さない", () => {
    const html = renderHtml(buildUnavailableEmbed("123"), ORIGIN);
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    expect(html).not.toContain("og:image");
    expect(html).not.toContain("oembed");
    expect(html).not.toContain("og:pubdate");
  });
});

describe("buildOembed", () => {
  test("作者名と作者ページを出す", () => {
    expect(buildOembed(buildEmbed(tall, null, null))).toEqual({
      version: "1.0",
      type: "link",
      author_name: "幸永",
      author_url: "https://www.pixiv.net/users/743604",
      provider_name: "pixiv",
      provider_url: "https://www.pixiv.net",
    });
  });
});
