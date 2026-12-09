import { describe, expect, test } from "bun:test";

import { isCrawler } from "../src/crawler";
import { illustIdFromPath, isAllowedPximgPath, toProxyPath } from "../src/proxy";

describe("isAllowedPximgPath", () => {
  test.each([
    "img-master/img/2026/01/03/12/00/03/900000003_p0_master1200.jpg",
    "img-master/img/2026/01/03/12/00/03/900000003_p13_master1200.png",
    "img-master/img/2026/01/01/12/00/01/900000001_master1200.jpg",
  ])("許す: %s", (path) => {
    expect(isAllowedPximgPath(path)).toBe(true);
  });

  test.each([
    "img-original/img/2026/01/03/12/00/03/900000003_p0.jpg",
    "c/540x540_70/img-master/img/2026/01/03/12/00/03/900000003_p0_master1200.jpg",
    "img-master/img/2026/01/03/12/00/03/900000003_p0_square1200.jpg",
    "img-zip-ugoira/img/2026/01/01/12/00/01/900000001_ugoira1920x1080.zip",
    "img-master/img/2026/01/03/12/00/03/../../../../900000003_p0_master1200.jpg",
    "img-master/img/2026/01/03/12/00/03/900000003_p0_master1200.jpg?x=1",
    "img-master/img/2026/01/03/12/00/03/900000003_p0_master1200.jpg/",
    "img-master%2Fimg/2026/01/03/12/00/03/900000003_p0_master1200.jpg",
    "",
  ])("許さない: %s", (path) => {
    expect(isAllowedPximgPath(path)).toBe(false);
  });
});

describe("illustIdFromPath", () => {
  test("許す path から作品 ID を取り出し、許さない path は null", () => {
    expect(illustIdFromPath("img-master/img/2026/01/03/12/00/03/900000003_p1_master1200.jpg")).toBe(
      "900000003",
    );
    expect(illustIdFromPath("img-master/img/2026/01/01/12/00/01/900000001_master1200.jpg")).toBe(
      "900000001",
    );
    expect(illustIdFromPath("img-original/img/2026/01/03/12/00/03/900000003_p0.jpg")).toBeNull();
  });
});

describe("toProxyPath", () => {
  test("i.pximg.net の許す URL を代理取得の path に変える", () => {
    expect(
      toProxyPath(
        "https://i.pximg.net/img-master/img/2026/01/03/12/00/03/900000003_p0_master1200.jpg",
      ),
    ).toBe("/img/img-master/img/2026/01/03/12/00/03/900000003_p0_master1200.jpg");
  });

  test("ほかの host と null は変えない", () => {
    expect(
      toProxyPath("https://evil.example/img-master/img/2026/01/03/12/00/03/1_p0_master1200.jpg"),
    ).toBeNull();
    expect(
      toProxyPath(
        "https://i.pximg.net.evil.example/img-master/img/2026/01/03/12/00/03/1_p0_master1200.jpg",
      ),
    ).toBeNull();
    expect(toProxyPath(null)).toBeNull();
  });
});

describe("isCrawler", () => {
  test.each([
    "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    "Twitterbot/1.0",
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    "TelegramBot (like TwitterBot)",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0 Safari/537.36 Discord-Embed",
    "curl/8.5.0",
    "",
    undefined,
  ])("クローラ: %s", (ua) => {
    expect(isCrawler(ua)).toBe(true);
  });

  test.each([
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
  ])("人のブラウザ: %s", (ua) => {
    expect(isCrawler(ua)).toBe(false);
  });
});
