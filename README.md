# pixiv-embed

[![CI](https://github.com/ValerianDillon/pixiv-embed/actions/workflows/ci.yml/badge.svg)](https://github.com/ValerianDillon/pixiv-embed/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

pixiv の作品 URL のホスト名を差し替えて Discord に貼ると、作品の全体が見える画像と作品情報を埋め込みに出す Cloudflare Worker。

pixiv 標準の埋め込みは 1200x630 に切り抜いた画像を 1 枚だけ出すので、縦長の作品は一部しか見えず、複数ページの作品も 1 枚目しか出ない。
pixiv-embed は、作品の縮小版 (長辺 1200px) を切り抜かずに最大 10 枚まで並べ、作者名、タグ、説明、投稿日時を添える。

## 特徴

- 縦長の作品も切り抜かずに出す。複数ページの作品は、Discord の Component Embed (<https://github.com/discord/discord-api-docs/blob/main/developers/link-previews/component-embeds.mdx>) のギャラリーで最大 10 枚を並べる。Component Embed を出せないときに備え、OG タグ (`og:image` は Discord の上限の 4 枚まで) も同じ HTML に置く。
- Component Embed には、作品名と作者名を元のページと作者ページへのリンクとして出し、作者名の後ろに年齢区分 (R-18、R-18G) を添える。投稿日時は Component Embed には入れず、OG タグ (`og:pubdate`) にだけ置く。作品情報を取れなかったときは、Component Embed を置かず OG タグだけを出す。
- OG タグの埋め込みでは、作者名と作者ページへのリンクを oEmbed で出す (Discord では oEmbed が OG のプレビューに作者を出す唯一の方法である)。
- 説明には、補足 (年齢区分、うごイラ、AI 生成、全ページ数と表示した枚数)、作品の説明文、`#タグ` の順に並べる。OG の説明は Discord の上限の 350 バイトで切る。Component Embed の本文には年齢区分を入れず (作者名の後ろに書く)、1000 バイトまでとし、JSON が Discord の上限の 3000 バイトを超えるときは本文の末尾から短くする。本文を空にしても収まらないときは、作品情報を取れていても Component Embed を置かず OG タグだけを出す。画像の無い作品にも、本文だけの Component Embed を出す。
- R-18 と R-18G の作品も、全年齢の作品と同じく画像を出す (「年齢制限のある作品」の節)。
- 人のブラウザで開くと pixiv の作品ページへ 302 で移るので、差し替えた URL をそのままリンクとしても使える。
- Cloudflare Workers で動くので、サーバの運用が要らない。

## 使い方

pixiv の作品 URL の `www.pixiv.net` (または `pixiv.net`) を、pixiv-embed を配置したホスト名に差し替えて Discord に貼る。

```text
https://www.pixiv.net/artworks/<作品 ID>
https://<pixiv-embed のホスト名>/artworks/<作品 ID>
```

受け付ける path は pixiv と同じ形である。

| path | 内容 |
| --- | --- |
| `/artworks/<id>` | 作品 (複数ページなら最初の 10 枚、OG タグでは最初の 4 枚) |
| `/<言語>/artworks/<id>` | 同上 (`/en/artworks/<id>` など、言語の部分は使わない) |
| `/artworks/<id>/<ページ>` | 指定した 1 ページだけ (1 から 9999)。作品のページ数を超える番号や、2 ページ目以降を指定してページの一覧を取れなかったときは `/artworks/<id>` と同じ |
| `/member_illust.php?illust_id=<id>` | 旧形式の URL |

Discord のクローラなど、リンクのプレビューを作る取得には埋め込み用の HTML を返す。
クローラかどうかは User-Agent で見分ける。

## 年齢制限のある作品

R-18 と R-18G の作品も画像を出し、OG の説明の先頭と Component Embed の作者名の後ろに「R-18」「R-18G」と書く。
貼った作品の内容には貼った人が責任を持ち、このサービスは作品をそのまま見せる、という方針である。
URL を差し替える形では、貼られたチャンネルが NSFW 指定かをこのサービスから知る手段がないので、全年齢のチャンネルに貼られても画像は出る。
画像をぼかしたり隠したりはしない。

pixiv は、年齢制限のある作品の画像の URL を、R-18 の表示を有効にしたアカウントでログインした取得にしか返さない (と見ている。未ログインのときの応答は確認していない)。
画像を出すには、そのようなアカウントの Cookie を Worker の secret `PIXIV_COOKIES` に置く (「pixiv のアカウントを使う」)。
置かなければ、年齢制限のある作品は、保存した作品情報やページの一覧か未ログインの応答に使える画像の URL があるときだけ画像を出し、無ければ画像の無い埋め込みになるか、作品情報を取れずにエラー用の埋め込みになる。

## 制限

- 対象はイラストと漫画で、1 枚の作品と複数ページの作品を扱う。
- 作品情報を取れない作品 (削除や非公開の作品、置いたアカウントでも見られない作品) と、公開範囲が全体公開でない作品 (作品情報の `restrict` が 0 でない作品) には、「作品情報を取得できなかった」という説明と元の作品へのリンクを出す。`restrict` は全体公開の作品で 0 を確認しただけで、マイピク限定の作品で 0 以外になることは確認していない。公開範囲の判定には保存した作品情報 (最大 10 分) も使うので、作品の公開範囲を変えてから最大 10 分は、Worker が変える前の判定のまま HTML を作りうる (全体公開でなくした作品を出す、または全体公開にした作品を出さない)。そのうち取得が揃った HTML は `Cache-Control: public, max-age=300` で返るので、途中の HTTP のキャッシュではさらに 5 分残りうる (作品情報を取れなかった扱いの HTML と画像の欠けた HTML は `no-store` で返る)。Discord のプレビューのキャッシュには、どの HTML もその期限まで残りうる。
- うごイラは 1 枚目の静止画だけを出す。動画への変換には ZIP の展開とエンコードが要り、Workers の CPU 時間の制限に収まらない。

## 自分で配置する

必要なものは、Cloudflare のアカウント (無料のプランでよい) と、[mise](https://mise.jdx.dev/) を有効にしたシェルである。
`cloudflare.config.ts` は workers.dev のサブドメインだけで動かす設定である。

```bash
git clone https://github.com/ValerianDillon/pixiv-embed.git
cd pixiv-embed
mise install
bun install
bunx --no-install cf auth login
bun run deploy
```

`cf` は Cloudflare の CLI で、wrangler のログインを使わない。
ログインの方法と、配置先のアカウントの選び方は Cloudflare の文書 (<https://developers.cloudflare.com/cf/get-started/>) にある。

配置した後は、`bun run deploy` が表示した Worker の URL で確認する。

1. `https://<Worker のホスト名>/artworks/<全年齢の作品の ID>` を Discord の Embed Debugger (<https://discord.com/developers/embeds>) に入れるか実際に投稿し、作品のタイトルと画像が出ることを見る。pixiv から作品情報を取れなかったときもエラー用の埋め込みが 200 で返るので、応答が返ることだけでは確認にならない。
2. `https://<Worker のホスト名>/oembed?id=<同じ作品の ID>` を取得し、JSON に `author_name` と `author_url` があることを見る。作品情報を取れなかったときは 404 になる。

Discord はプレビューを約 30 分キャッシュするので、表示を変えた後の確認には URL に `?v=2` のようなクエリを付ける。

### pixiv のアカウントを使う

年齢制限のある作品の画像を出すには、pixiv のアカウントの Cookie を置く。
このサービスのために作ったアカウントを使い、ふだん使うアカウントは使わない。
Cookie はそのアカウントへのログインそのものなので、漏れるとアカウントを使われる。

1. pixiv にアカウントを作り、設定の「閲覧制限」で R-18 と R-18G の表示を有効にする。このアカウントでは作品を投稿せず、マイピクにもならない。マイピク限定の作品が見えるアカウントを置くと、作者がマイピクにだけ見せた作品が公開の埋め込みに出うる (Worker は `restrict` が 0 でない作品を出さないが、その値の確認は上の「制限」のとおり十分でない)。
2. そのアカウントでブラウザから pixiv にログインし、開発者ツールで `www.pixiv.net` の Cookie `PHPSESSID` の値を読む。
3. Cloudflare のダッシュボードで Worker `pixiv-embed` の設定を開き、変数と secret に、種類を secret として `PIXIV_COOKIES` を足し、値に `PHPSESSID` の値を置く。

アカウントを複数置くときは、値を改行かカンマで区切る。
Worker は要求ごとに最初に使うアカウントをずらし、取れなかったら次のアカウントで取り直し、最後にログインせずに取る。
アカウントで取れなかったときは、Workers Logs に `pixiv のアカウント <n> で <path> を取れない: <理由>` を残す。
`<n>` は `PIXIV_COOKIES` の中での順番 (空の項目を除いて 1 から数える) で、`PHPSESSID` の値の形でない項目 (`PHPSESSID=` ごと貼ったものなど) も数に入れ、使わずに `PIXIV_COOKIES の <n> 番目は PHPSESSID の値の形でないので使わない` と残す。
`<理由>` は HTTP の状態や固定の文言である。pixiv のエラーの本文と取得の例外の内容はログに出さず、Cookie の値はログにも HTML にも出さない。
ログインが切れたアカウントは、ブラウザでログインし直して `PHPSESSID` を読み直し、secret を置き直す。

## 仕組み

- 作品情報は pixiv の `https://www.pixiv.net/ajax/illust/<id>` と、複数ページの作品では `/ajax/illust/<id>/pages` から取る。どちらも未ログインで一般作品の JSON を返す。`PIXIV_COOKIES` があれば、そのアカウントの `PHPSESSID` を付けて取る。
- ajax の取得はリダイレクトに従わない。従うと、行き先が pixiv の外でも Cookie を付けて送ってしまうため。
- 応答は埋め込みに使う項目の型を確認してから使う。失敗した応答と形の違う応答は、次のアカウントで取り直す。
- 作品情報やページの一覧に、代理取得に使える画像の URL が無ければ (ページの一覧では 1 ページでも無いか、一覧が作品のページ数より短ければ)、次のアカウントで取り直す。応答の URL の欠け方 (`urls` や `regular` が無い、`null`、空文字) は問わず、画像の無い応答として受ける。
- どのアカウントでも揃わなければ、欠けの最も少ない応答で埋め込みを作り、揃わなかった方 (作品情報かページの一覧) は保存せず、HTML には `Cache-Control: no-store` を付ける。揃った方は保存する。保存した一覧も、作品のページ数に足りなければ HTML をキャッシュさせない。
- 一覧の 1 ページ目の URL が欠けていれば、作品情報の表紙 (1 ページ目と同じ画像) で補う。2 ページ目以降の欠けたページは飛ばし、飛ばしたときは説明を「全 n 枚 (m 枚を表示)」とし、「最初の」を付けない。
- 作品情報の取得 (ajax) は、アカウントを替えて取り直す分も含めて 3 秒で打ち切り、ページの一覧も別に 3 秒で打ち切るので、HTML を返すまでの pixiv の待ちは 6 秒あまりまでである。画像の代理取得は 1 枚ごとに 8 秒で打ち切る。Discord は HTML と Component Embed の画像の取得を合わせて 10 秒で打ち切るので、pixiv の ajax か i.pximg.net が遅いと、個々の打ち切りの前でも 10 秒を超えうる。そのとき Discord がどう表示するかは確認していない。
- 確認した作品情報とページの一覧は Cache API に 10 分保存し、同じ作品の埋め込みが続いても pixiv を呼び直さない。Cache API はデータセンターごとなので、別のデータセンターからの要求や、保存が終わる前に重なった要求では pixiv を呼ぶ。
- i.pximg.net の画像は `Referer: https://www.pixiv.net/` のない取得に 403 を返すので、`/img/<path>` で代理取得する。
- 代理取得で許す path は、i.pximg.net の `img-master/img/<日時>/<id>_p<n>_master1200.(jpg|png)` と、うごイラなどの `img-master/img/<日時>/<id>_master1200.(jpg|png)` (どちらも埋め込みに使う縮小版) だけである。原寸 (`img-original`)、サムネイル、うごイラの ZIP、ほかの host は 404 にし、任意の画像を中継する入口にはしない。
- i.pximg.net のリダイレクトには従わず、JPEG と PNG 以外の応答も返さない。
- 代理取得では作品情報を確認しない。年齢で画像を絞らないので、確認する理由が無い。画像のキャッシュは作品情報のキャッシュと別で、作品情報が保存されていても、保存されていない画像は i.pximg.net から取る。
- 代理取得には Cookie を付けない。i.pximg.net は Referer と User-Agent だけで、年齢制限のある作品の画像も返す (と見ている。確認していない)。
- 代理取得した画像は Cache API に 1 日保存し、クライアントにも `Cache-Control: public, max-age=86400` で 1 日の保存を許す。同じ URL の縮小版は差し替えられないので、長く使い回してよい。
- 作品情報を取れなかった埋め込みや、ページの一覧を取れずに 1 枚だけにした埋め込みにも `Cache-Control: no-store` を付け、pixiv が戻ったら次の取得で直るようにする。
- pixiv への取得には `pixiv-embed/0.1` を名乗る User-Agent を付ける。i.pximg.net は curl の既定の User-Agent には Referer があっても 403 を返したが、この User-Agent では ajax と画像のどちらも 200 を返した (2026-12-09 に手元の回線から確認)。

## 開発

```bash
mise install
bun install      # 依存と、lefthook の git hook を入れる
mise run check   # format の確認、型検査、lint、Markdown の lint、テスト (CI の check の job と同じ)
bun run dev      # cf dev で http://localhost:8787 に起動する
```

ツールのバージョンは `mise.toml` が決める (bun と、`cf` を動かす node)。
`cf` は Bun に対応しないが、`bun run` から呼んでも `cf` 自身が node で動く。
Worker の設定は `cloudflare.config.ts` にある。
Vite を使わない Worker なので、`cf` はビルドを wrangler に任せる。
そのため wrangler は開発用の依存に残している (`cf` 1.0 はビルドを wrangler に任せるとき wrangler 4.163.0 以上を求める)。

`bun run typecheck` は、`cloudflare.config.ts` から Workers の型 (`.cloudflare/types/index.d.ts`) を `cf workers types` で作り直してから型を検査する。
型を使う lint はこのファイルを読むので、`mise run check` は型検査を lint より先に実行する。

テストは pixiv への取得を偽の応答に置き換えて動かし、pixiv を呼ばない。
`test/fixtures/` の JSON は、2026-12-09 に取得した pixiv の ajax の応答をもとに、作品 ID、作者 ID、作品名、説明文、作者名、タグを、試験のために作った値に替えたものである。
画像の URL の日時、投稿日時、画像の大きさ、ページ数と、うごイラの作品に付いていた一般的なタグ「うごイラ」は応答のままである。
試験が path の日時の形 (0 で埋めた 2 桁の時など) や投稿日時をそのまま検査できるよう、日時は替えていない。
作品情報は使わない項目の大半を除き、ページの一覧は応答の項目をすべて残している。

手元で埋め込みの HTML を確認するには、`ID` に作品の ID を入れ、Discord のクローラと同じ User-Agent で取得する。
`cf dev` で `PIXIV_COOKIES` を使うには、`.dev.vars` (git の対象外) に `PIXIV_COOKIES=<値>` と書く。引用符で囲まない値は行の終わりで切れるので、アカウントを複数置くときは値をカンマで区切って 1 行にする。

```bash
curl -A 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' "http://localhost:8787/artworks/$ID"
```

## 確認していないこと

- pixiv 利用規約 (<https://policies.pixiv.net/en.html>) との関係は確認していない。第 14 条は、著作権者の同意のない投稿情報の複製 (2 号)、通常の利用を超える過大な負荷 (23 号)、短時間に機械的に大量の操作をすること (24 号) を禁じ、商標ガイドラインはクローラなどのプログラムで作品を集約することを禁じている。共有された 1 作品ごとの取得と画像の中継がこれらに当たるかについて、公式の見解は見つけていない。負荷を抑えるため、取得は要求された作品だけにして作品の一覧を巡回せず、作品情報と画像をキャッシュし、元の作品へのリンクを必ず出し、作品情報を取れた作品では作者名も出している。
- Cloudflare のサービス別規約 (<https://www.cloudflare.com/service-specific-terms-application-services/>) は、Enterprise 以外のプランで画像などの大きなファイルを不釣り合いな割合で配るには、Developer Platform などの有料のサービスを使うよう求めている。Workers の無料プランでの画像の中継がこの条項の対象になるかは確認していない。個人の規模を超えて利用が増えたら、有料のプランへの移行を検討する。
- Cloudflare Workers の出口から pixiv の ajax と i.pximg.net に届くか (pixiv 側のボット対策に弾かれないか) は、配置して確認するまで分からない。
- 年齢制限のある作品の ajax の応答は、未ログインのときも、ログインしたときも確認していない。ログインした取得で画像の URL が返り、未ログインの取得では返らないかエラーになる、と見て作っている。
- ログインが切れたアカウントに pixiv が返す状態と本文は確認していない。そのため、取得の失敗はどれも次のアカウントで取り直す。削除された作品では、置いたアカウントの数とログインなしの分を上限に pixiv を呼ぶ (3 秒の締め切りに達すると、残りは呼ばない)。画像の URL が揃わなかった作品情報やページの一覧も保存しないので、揃わなかった方は埋め込みを取られるたびに同じく取り直す。
- i.pximg.net が年齢制限のある作品の画像を、Cookie の無い取得にも返すかは確認していない。
- Discord が Component Embed をどのサイトにも出すか (事前の登録や許可が要らないか) は、配置して確認するまで分からない。Discord の文書には登録の記述が無い。Component Embed を出せないときに備えて同じ HTML に OG タグを置くが、Discord がそのとき OG タグの埋め込みに切り替えるかも確認していない。
- `cf deploy` で配置し直したときに、ダッシュボードで置いた secret が残るかは確認していない。配置し直した後は、年齢制限のある作品の画像が出ることを確認する。
- Workers の CPU 時間 (無料のプランは 1 要求あたり 10 ms) は、本番では測っていない。作品情報の JSON (約 55 KB) の解析と HTML の組み立ては、bun で 1 回あたり約 0.4 ms だった。配置した後は Workers Logs で確認する。

## 類似のプロジェクト

- [phixiv](https://github.com/thelaao/phixiv): 同じく pixiv の URL を差し替える形の Rust 製のサービスで、公開インスタンス (phixiv.net) がある。
- [FxEmbed](https://github.com/FxEmbed/FxEmbed): X (Twitter) などの埋め込みを直す、Cloudflare Workers 上のサービス。User-Agent でクローラと人を分け、人を元の投稿へ移す仕組みは FxEmbed と同じである。

## ライセンス

[MIT License](LICENSE)
