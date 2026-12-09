// User-Agent でリンクのプレビューを作るクローラを見分ける。
// クローラには埋め込みの HTML を、それ以外 (人のブラウザ) には元の作品への 302 を返す。
// 見逃すと埋め込みが出ず、誤検知するとブラウザに HTML が返る (その HTML も refresh で元の作品へ移す) ので、広めに拾う。
// Discord は "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" で取りに来る。

const CRAWLER_UA =
  /bot\b|bot\/|crawler|spider|facebookexternalhit|embed|preview|slack|whatsapp|telegram|skype|curl\/|wget\/|python-|go-http-client|node-fetch|undici/i;

export function isCrawler(userAgent: string | undefined): boolean {
  // ブラウザは必ず User-Agent を送るので、送らないものは自動の取得とみなす。
  if (userAgent === undefined || userAgent === "") return true;
  return CRAWLER_UA.test(userAgent);
}
