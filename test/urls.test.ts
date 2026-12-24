import { describe, expect, test } from "bun:test";

import { extractLinks } from "../src/urls";

describe("extractLinks", () => {
  test("作品ページ、言語付きの path、ページ指定、旧形式の URL を取り出す", () => {
    expect(
      extractLinks(
        "https://www.pixiv.net/artworks/1 と https://pixiv.net/en/artworks/2/3 と https://www.pixiv.net/member_illust.php?mode=medium&illust_id=4",
      ),
    ).toEqual({
      artworks: [
        { id: "1", page: null },
        { id: "2", page: 3 },
        { id: "4", page: null },
      ],
      hasOtherLinks: false,
      omitted: 0,
    });
  });

  test("末尾の句読点と閉じ括弧、続く全角の句読点、書式の記号は URL に含めない", () => {
    for (const content of [
      "(https://www.pixiv.net/artworks/5). 見て!",
      "https://www.pixiv.net/artworks/5。",
      "**https://www.pixiv.net/artworks/5**",
      "_https://www.pixiv.net/artworks/5_ と",
      "~~https://www.pixiv.net/artworks/5~~",
      "https://www.pixiv.net/artworks/5、すごい",
      "見て: https://www.pixiv.net/artworks/5!?",
      "https://www.pixiv.net/artworks/5, と",
      "'https://www.pixiv.net/artworks/5'; と",
      "[https://www.pixiv.net/artworks/5]: と",
    ]) {
      expect(extractLinks(content)).toEqual({
        artworks: [{ id: "5", page: null }],
        hasOtherLinks: false,
        omitted: 0,
      });
    }
  });

  test.each([
    ["招待リンクはほかのリンクとして数える", "discord.gg/abc", true],
    ["招待リンクはほかのリンクとして数える", "Discord.GG/abc", true],
    ["招待リンクはほかのリンクとして数える", "discord.com/invite/abc", true],
    ["host の後ろに / が無ければ数えない", "discord.gg のサーバ", false],
  ])("https の無い Discord の%s: %s", (_name, text, hasOtherLinks) => {
    expect(extractLinks(`https://www.pixiv.net/artworks/1 ${text}`)).toEqual({
      artworks: [{ id: "1", page: null }],
      hasOtherLinks,
      omitted: 0,
    });
  });

  test("コードやスポイラーの外にある URL には応える", () => {
    for (const content of [
      "||a|| https://www.pixiv.net/artworks/5 ||b||",
      "```\na\n``` https://www.pixiv.net/artworks/5 ```\nb\n```",
      "||a||https://www.pixiv.net/artworks/5",
    ])
      expect(extractLinks(content).artworks).toEqual([{ id: "5", page: null }]);
  });

  test("http、末尾の /、言語の地域、3 桁のページ番号の付いた作品ページの URL を取り出す", () => {
    expect(extractLinks("http://www.pixiv.net/artworks/5").artworks).toEqual([
      { id: "5", page: null },
    ]);
    expect(extractLinks("https://www.pixiv.net/zh-tw/artworks/5/").artworks).toEqual([
      { id: "5", page: null },
    ]);
    expect(extractLinks("https://www.pixiv.net/artworks/5/150").artworks).toEqual([
      { id: "5", page: 150 },
    ]);
  });

  test("ドメインが ASCII でない URL も、ほかのリンクとして数える", () => {
    expect(extractLinks("https://www.pixiv.net/artworks/1 https://例え.jp/記事")).toEqual({
      artworks: [{ id: "1", page: null }],
      hasOtherLinks: true,
      omitted: 0,
    });
  });

  test("同じ作品の別のページの URL は応えず、ほかのリンクとして数える", () => {
    expect(
      extractLinks("https://www.pixiv.net/artworks/9/1 https://www.pixiv.net/artworks/9/2"),
    ).toEqual({ artworks: [{ id: "9", page: 1 }], hasOtherLinks: true, omitted: 0 });
  });

  test("4 つ目以降の作品と、同じ作品の 2 つ目の URL には応えず、省いた作品の数を数える", () => {
    const content = [1, 1, 2, 3, 4, 5, 5]
      .map((id) => `https://www.pixiv.net/artworks/${id}`)
      .join(" ");
    expect(extractLinks(content)).toEqual({
      artworks: [
        { id: "1", page: null },
        { id: "2", page: null },
        { id: "3", page: null },
      ],
      hasOtherLinks: true,
      omitted: 2,
    });
  });

  test("<URL>、||URL||、コードの中の URL には応えず、ほかのリンクとして数える", () => {
    for (const content of [
      "<https://www.pixiv.net/artworks/6>",
      "<http://www.pixiv.net/artworks/6>",
      "||https://www.pixiv.net/artworks/6||",
      "||1 行目\nhttps://www.pixiv.net/artworks/6\n3 行目||",
      "`https://www.pixiv.net/artworks/6`",
      "```\nhttps://www.pixiv.net/artworks/6\n```",
      // コードの中の || は、後のスポイラーの || と組にならない。
      "```js\na || b\n```\n||https://www.pixiv.net/artworks/6||",
      "`a || b` ||https://www.pixiv.net/artworks/6||",
      "``fetch(`https://www.pixiv.net/artworks/6`)``",
      // 長いコードの後でも、スポイラーの位置がずれない。
      `\`${"a".repeat(200)}\` ||https://www.pixiv.net/artworks/6||`,
    ]) {
      expect(extractLinks(content)).toEqual({ artworks: [], hasOtherLinks: true, omitted: 0 });
    }
  });

  test("pixiv の作品でない URL は、ほかのリンクとして数える", () => {
    expect(
      extractLinks(
        "https://www.pixiv.net/artworks/7 https://www.pixiv.net/users/1 https://example.com/",
      ),
    ).toEqual({ artworks: [{ id: "7", page: null }], hasOtherLinks: true, omitted: 0 });
  });

  test.each([
    "https://www.pixiv.net/artworks/0",
    "https://www.pixiv.net/artworks/abc",
    "https://www.pixiv.net/artworks/1234567890123",
    "https://evil.example/artworks/1",
    "https://www.pixiv.net.evil.example/artworks/1",
    "https://evilpixiv.net/artworks/1",
    "https://www.pixiv.net/novel/artworks/1",
    "https://www.pixiv.net/artworks/1/2/3",
    "https://www.pixiv.net/users/1?illust_id=5",
    // 作品 ID は取得する URL の path に入るので、旧形式の URL でも数字だけを受け付ける。
    "https://www.pixiv.net/member_illust.php?illust_id=5/../../../logout.php",
  ])("作品 ID として扱えない URL には応えず、ほかのリンクとして数える: %s", (content) => {
    expect(extractLinks(content)).toEqual({ artworks: [], hasOtherLinks: true, omitted: 0 });
  });

  test.each([0, 10_000])("範囲外のページ番号 (%d) は指定なしとして扱う", (page) => {
    expect(extractLinks(`https://www.pixiv.net/artworks/8/${page}`).artworks).toEqual([
      { id: "8", page: null },
    ]);
  });

  test("同じ URL の繰り返しは、ほかのリンクとして数えない", () => {
    expect(
      extractLinks("https://www.pixiv.net/artworks/9 https://www.pixiv.net/artworks/9"),
    ).toEqual({ artworks: [{ id: "9", page: null }], hasOtherLinks: false, omitted: 0 });
  });

  test("URL の無い本文には何も返さない", () => {
    expect(extractLinks("pixiv の作品 123")).toEqual({
      artworks: [],
      hasOtherLinks: false,
      omitted: 0,
    });
  });
});
