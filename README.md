# pixiv-embed

Discord に pixiv の作品を貼ったとき、全体が見える画像と作品情報を埋め込みに出す、URL 差し替え型の Cloudflare Worker である。

pixiv 標準の埋め込みは 1200x630 に切り抜いた画像を 1 枚だけ出すので、縦長の作品は一部しか見えず、複数ページの作品も 1 枚目しか出ない。
このサービスは、作品の縮小版 (長辺 1200px) を切り抜かずに最大 4 枚まで並べ、作者名、タグ、説明、投稿日時を添える。

## 使い方

pixiv の作品 URL の `www.pixiv.net` (または `pixiv.net`) を、このサービスのホスト名に差し替えて Discord に貼る。

```text
https://www.pixiv.net/artworks/<作品 ID>
https://<このサービスのホスト名>/artworks/<作品 ID>
```

受け付ける path は pixiv と同じ形である。

| path | 内容 |
| --- | --- |
| `/artworks/<id>` | 作品 (複数ページなら最初の 4 枚) |
| `/<言語>/artworks/<id>` | 同上 (`/en/artworks/<id>` など、言語の部分は使わない) |
| `/artworks/<id>/<ページ>` | 指定した 1 ページだけ (1 から 9999)。作品のページ数を超える番号や、2 ページ目以降を指定してページの一覧を取れなかったときは `/artworks/<id>` と同じ |
| `/member_illust.php?illust_id=<id>` | 旧形式の URL |

Discord のクローラなど、リンクのプレビューを作る取得には埋め込み用の HTML を返す。
人のブラウザで開くと pixiv の作品ページへ 302 で移るので、差し替えた URL をそのままリンクとしても使える。
クローラかどうかは User-Agent で見分ける。

## 埋め込みに出るもの

- タイトルは作品名、左端の色は pixiv の青である。
- 作者名と作者ページへのリンクは oEmbed (`/oembed?id=<id>`) で出す。Discord では oEmbed がプレビューに作者を出す唯一の方法である。
- 説明には、補足 (全ページ数、うごイラ、AI 生成、R-18)、作品の説明文、`#タグ` の順に並べ、Discord の上限の 350 バイトで切る。
- 画像は複数の `og:image` で出し、Discord はこれを最大 4 枚のギャラリーにする。5 ページ以上の作品は説明に「全 N 枚 (最初の 4 枚を表示)」と書く。

## 範囲と R-18 の扱い

- 対象は一般作品 (全年齢) のイラストと漫画で、1 枚の作品と複数ページの作品を扱う。
- R-18 と R-18G の作品は画像を出さず、説明の先頭に「R-18 作品のため画像は表示しない」のように書く。作品名、作者、タグ、説明文、投稿日時は全年齢の作品と同じく出す。URL を差し替える形ではチャンネルが NSFW 指定かを知る手段がないので、画像を出すと全年齢のチャンネルにも出てしまう。
- `/img/` の代理取得も、画像の path が指す作品の作品情報を確認し、`xRestrict` が 0 (全年齢) でなければ、画像の path を知っていても画像を返さない。ただし、作品が投稿後に年齢制限ありへ変わった場合は、pixiv の作品情報に変更が反映されてから、Worker が保存した作品情報 (10 分) とクライアントに許した画像の期限 (10 分) が重なり、キャッシュが期限内の応答を使い回す場合で最大およそ 20 分、変更前の画像がブラウザや途中のキャッシュから出うる。Discord のメディアプロキシが独自に保存した画像は、この Worker からは消せない。
- pixiv のログイン情報 (Cookie) は使わない。未ログインで作品情報を取れない作品 (削除や非公開の作品、要ログインの作品) には、「作品情報を取得できなかった」という説明と元の作品へのリンクを出す。
- うごイラは 1 枚目の静止画だけを出す。動画への変換には ZIP の展開とエンコードが要り、Workers の CPU 時間の制限に収まらない。

## 仕組み

- 作品情報は pixiv の `https://www.pixiv.net/ajax/illust/<id>` と、複数ページの作品では `/ajax/illust/<id>/pages` から取る。どちらも未ログインで一般作品の JSON を返す。
- 応答は埋め込みに使う項目の型を確認してから使い、形の違う応答は取得の失敗として扱う。作品情報の取得 (ajax) は 1 回 3 秒で打ち切る。Discord はプレビューの HTML の取得 (と、大きさが書かれていない画像の計測) を 10 秒で打ち切るので、作品情報とページの一覧を順に取っても収まる長さにしている。画像の代理取得は 8 秒で打ち切る。
- 確認した作品情報は Cache API に 10 分保存し、同じ作品の埋め込みや画像の取得が続いても pixiv を呼び直さない。Cache API はデータセンターごとなので、別のデータセンターからの要求や、保存が終わる前に重なった要求では pixiv を呼ぶ。
- i.pximg.net の画像は `Referer: https://www.pixiv.net/` のない取得に 403 を返すので、`/img/<path>` で代理取得する。
- 代理取得で許す path は、i.pximg.net の `img-master/img/<日時>/<id>_p<n>_master1200.(jpg|png)` と、うごイラなどの `img-master/img/<日時>/<id>_master1200.(jpg|png)` (どちらも埋め込みに使う縮小版) だけである。原寸 (`img-original`)、サムネイル、うごイラの ZIP、ほかの host は 404 にし、任意の画像を中継する入口にはしない。
- i.pximg.net のリダイレクトには従わず、JPEG と PNG 以外の応答も返さない。
- 代理取得した画像は Cache API に 1 日保存する。クライアントには `Cache-Control: public, max-age=600` を付けて返す。ブラウザや途中のキャッシュは Worker を通らずに使い回すので、作品情報の保存と同じ長さにとどめている。
- 作品情報を取れなかった埋め込みや、ページの一覧を取れずに 1 枚だけにした埋め込みには `Cache-Control: no-store` を付け、pixiv が戻ったら次の取得で直るようにする。
- pixiv への取得には `pixiv-embed/0.1` を名乗る User-Agent を付ける。i.pximg.net は curl の既定の User-Agent には Referer があっても 403 を返したが、この User-Agent では ajax と画像のどちらも 200 を返した (2026-12-09 に手元の回線から確認)。

## 開発

ツールのバージョンは `mise.toml` が決める (bun と、Cloudflare の CLI の `cf` を動かす node)。
`cf` は Bun に対応しないが、`bun run` から呼んでも `cf` 自身が node で動く。

```bash
mise install
bun install
mise run check   # format の確認、型検査、lint、テストの全部 (CI と同じ)
bun run dev      # cf dev で http://localhost:8787 に起動する
```

Worker の設定は `cloudflare.config.ts` にある。
Vite を使わない Worker なので、`cf` はビルドを wrangler に任せる。
そのため wrangler は開発用の依存に残している (`cf` 1.0 は wrangler 4.163.0 以上を求める)。

`bun run typecheck` は、`cloudflare.config.ts` から Workers の型 (`.cloudflare/types/index.d.ts`) を `cf workers types` で作り直してから型を検査する。
型を使う lint はこのファイルを読むので、`mise run check` は型検査を lint より先に実行する。

テストは pixiv への取得を偽の応答に置き換えて動かし、pixiv を呼ばない。
`test/fixtures/` の JSON は、2026-12-09 に取得した pixiv の ajax の応答をもとに、作品 ID、作者 ID、作品名、説明文、作者名、タグを、試験のために作った値に替えたものである。
画像の URL の日時、投稿日時、画像の大きさ、ページ数と、うごイラの作品に付いていた一般的なタグ「うごイラ」は応答のままである。
試験が path の日時の形 (0 で埋めた 2 桁の時など) や投稿日時をそのまま検査できるよう、日時は替えていない。
作品情報は使わない項目の大半を除き、ページの一覧は応答の項目をすべて残している。

手元で埋め込みの HTML を確認するには、`ID` に全年齢の作品の ID を入れ、Discord のクローラと同じ User-Agent で取得する。

```bash
curl -A 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' "http://localhost:8787/artworks/$ID"
```

## 配置

`cloudflare.config.ts` は workers.dev のサブドメインだけで動かす設定である (独自ドメインは決めていない)。
配置は、main を最新にし、「開発」の `mise install` と `bun install` で固定したバージョンの `cf` を入れてから行う。
`cf` は wrangler のログインを使わないので、初めて配置する前に `cf` でログインする。
ここではブラウザで承認する方法を使う (API token を `CLOUDFLARE_API_TOKEN` で渡してもよい)。

```bash
bunx --no-install cf auth login    # ブラウザで Cloudflare のアカウントを承認する (ブラウザを開けない環境では --no-browser)
bunx --no-install cf auth whoami   # ログインできたことと、配置したいアカウントが出ることを確認する
bun run deploy
```

`cloudflare.config.ts` はアカウント ID を持たない。
配置先は環境変数 `CLOUDFLARE_ACCOUNT_ID` があればそのアカウントになり、無くてログインしたユーザが複数のアカウントに属していれば `bun run deploy` が尋ねる ([Cloudflare の文書](https://developers.cloudflare.com/cf/get-started/#select-an-account))。

配置した後は、Discord の Embed Debugger (<https://discord.com/developers/embeds>) か実際の投稿で表示を確認する。
全年齢の作品の `/artworks/<作品 ID>` で作品のタイトルと画像が出ることと、`/oembed?id=<作品 ID>` の JSON に `author_name` と `author_url` があることを見る。
pixiv から作品情報を取れなかったときも、エラー用の埋め込みが 200 で返るので、応答が返ることだけでは確認にならない。
Discord はプレビューを約 30 分キャッシュするので、表示を変えた後の確認には URL に `?v=2` のようなクエリを付ける。

## 確認していないこと

- pixiv 利用規約 (<https://policies.pixiv.net/en.html>) との関係は確認していない。第 14 条は、著作権者の同意のない投稿情報の複製 (2 号)、通常の利用を超える過大な負荷 (23 号)、短時間に機械的に大量の操作をすること (24 号) を禁じ、商標ガイドラインはクローラなどのプログラムで作品を集約することを禁じている。共有された 1 作品ごとの取得と画像の中継がこれらに当たるかについて、公式の見解は見つけていない。負荷を抑えるため、取得は要求された作品だけにして作品の一覧を巡回せず、作品情報と画像をキャッシュし、元の作品へのリンクを必ず出し、作品情報を取れた作品では作者名も出している。
- Cloudflare のサービス別規約 (<https://www.cloudflare.com/service-specific-terms-application-services/>) は、Enterprise 以外のプランで画像などの大きなファイルを不釣り合いな割合で配るには、Developer Platform などの有料のサービスを使うよう求めている。Workers の無料プランでの画像の中継がこの条項の対象になるかは確認していない。個人の規模を超えて利用が増えたら、有料のプランへの移行を検討する。
- Cloudflare Workers の出口から pixiv の ajax と i.pximg.net に届くか (pixiv 側のボット対策に弾かれないか) は、配置して確認するまで分からない。
- 未ログインで R-18 作品の ajax を呼んだときの応答は確認していない。エラーが返るか、`xRestrict` に 0 以外が入っていれば、埋め込みにも `/img/` にも画像は出ない。`xRestrict` が 0 のまま返る場合は全年齢の作品として扱うので、作品情報の画像の URL が空でも、画像の path を知っている人には `/img/` が画像を返しうる。
- Workers の CPU 時間 (無料のプランは 1 要求あたり 10 ms) は、本番では測っていない。作品情報の JSON (約 55 KB) の解析と HTML の組み立ては、bun で 1 回あたり約 0.4 ms だった。配置した後は Workers Logs で確認する。

## ライセンス

MIT License である (`LICENSE`)。
