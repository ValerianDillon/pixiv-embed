# pixiv-embed

[![CI](https://github.com/ValerianDillon/pixiv-embed/actions/workflows/ci.yml/badge.svg)](https://github.com/ValerianDillon/pixiv-embed/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Discord に貼られた pixiv の作品 URL に、作品の全体が見える画像と作品情報で返信する Discord bot。

pixiv 標準の埋め込みは 1200x630 に切り抜いた画像を 1 枚だけ出すので、縦長の作品は一部しか見えず、複数ページの作品も 1 枚目しか出ない。
pixiv-embed は、作品の縮小版 (長辺 1200px) を切り抜かずに最大 10 枚まで添付し、作品名、作者名、説明文、タグを添えて返信する。

## 特徴

- 縦長の作品も切り抜かずに出す。複数ページの作品は、最初の 10 枚を並べる。ページ番号付きの URL (`/artworks/<id>/<ページ>`) では、そのページだけを出す (ページの一覧を pixiv から取れなかったときは 1 枚目を、作品に無いページ番号のときは番号の無い URL と同じく最初の 10 枚を出す)。
- 文字の並び (サイト名、作者名、作品名、説明文) と大きさは、Discord が pixiv の URL に付ける埋め込みに合わせる。作品名は元の作品のページへのリンクにする。作者名は埋め込みと同じく通常の文字色の太字にするため、リンクにしない (markdown のリンクは青で表示される)。年齢区分 (R-18、R-18G)、うごイラ、AI 生成、全ページ数を補足に書く。
- 画像は bot が取得して添付するので、Discord が pixiv の画像を取りに行かず、pixiv の Referer の制限を受けない。
- メッセージを右クリック (スマートフォンでは長押し) して「アプリ」の「pixiv の埋め込みを出す」を選ぶと、そのメッセージの作品に、自動の返信と同じ返信を出す。bot が自動で応えなかったメッセージ (回数の制限で省いたもの、bot が入る前に貼られたもの、bot や webhook のメッセージ) に使う。処理のあいだはコマンドを使った人にだけ「考え中」の応答が見え、メッセージの中の bot が応える作品 (下の「応える URL」の節) すべてに返信できたら消える。URL が無い、送れない、4 つ目以降の作品や回数の制限で省いたなど、返信できなかった作品があるときは、その理由をコマンドを使った人にだけ見える応答で伝える。
- 返信には「削除」のボタンを付ける。返信を出させた人 (URL を貼った人か、メニューのコマンドを使った人) と、チャンネルでメッセージの管理の権限を持つ人が押せる。
- 返信がメッセージのすべてのリンクに応えたときは、元のメッセージの pixiv 自身の埋め込みを消す (bot にメッセージの管理の権限があるときだけ)。bot と webhook のメッセージは、リンクと関係の無い埋め込みを持ちうるので消さない。

## 年齢制限のある作品

R-18 と R-18G の作品の画像、説明文、タグは、年齢制限の付いたチャンネル (スレッドでは親のチャンネル) でだけ出す。
年齢制限の無いチャンネルでは、作品名、作者名、リンクと、画像は年齢制限のあるチャンネルでのみ表示するという補足だけを返す。
bot はチャンネルの年齢制限を、返信のたびに Discord の API から読む。
年齢制限のある作品の画像を年齢制限のあるチャンネルに出すときは、画像を取った後にもう一度読む。
取った後から Discord が返信を受け付けるまで (Discord の送信の順番待ちと、混雑による送り直しを含む) に年齢制限を外された場合は防げないので、その返信は削除のボタンで消す。
返信を投げた後にチャンネルの年齢制限を外しても、bot は既に投げた返信を消さない。
人の投稿と同じく、年齢制限を外すときに既存の投稿を扱うのはサーバの管理者である。

Discord のコミュニティガイドラインは、性的に露骨な内容の投稿を年齢制限の付いたチャンネルに限っている。
返信は bot のアカウントの投稿なので、URL を貼った人ではなく bot とその持ち主のアカウントがこの制限を守る立場にある。

## 応える URL

```text
https://www.pixiv.net/artworks/<id>
https://www.pixiv.net/<言語>/artworks/<id>
https://www.pixiv.net/artworks/<id>/<ページ>
https://www.pixiv.net/member_illust.php?mode=medium&illust_id=<id>
```

`pixiv.net` (www の無いもの) も同じく扱う。

- 1 つのメッセージで応えるのは、最初の 3 作品までである。
- 山括弧で囲んだ URL (`<URL>`)、スポイラーにした URL (`||URL||`)、コードの中の URL には応えない。
- bot と webhook のメッセージには自動では応えない (メニューのコマンドでは応える)。DM には応えない。
- 削除された作品や、公開範囲が全体公開でない作品 (作品情報の `restrict` が 0 でない作品) には返信しない。

負荷を抑えるため、1 人が 1 分に応えさせられる作品は、URL を貼ったときとメニューのコマンドを合わせて 10 件まで、同時に処理する作品は 3 件 (待たせるのは 20 件) までにしている。同じ作品は貼られるたびに応えるが、作品情報と画像は取ってから 10 分のあいだメモリに置いて使い回すので、そのあいだは多くの場合 pixiv から取り直さない。

## 使い方

### Discord のアプリを作る

1. Discord Developer Portal (<https://discord.com/developers/applications>) でアプリを作る。
2. Bot の設定で token を発行し、Privileged Gateway Intents の Message Content Intent を有効にする。
3. OAuth2 の URL Generator で `bot` の scope と次の権限を選び、できた URL からサーバに招待する。

| 権限 | 使い道 |
| --- | --- |
| View Channels | メッセージを受け取る |
| Send Messages、Send Messages in Threads | 返信する |
| Read Message History | 元のメッセージに返信する |
| Attach Files | 画像を添付する。無ければ画像の無い返信にする |
| Manage Messages (任意) | 元のメッセージの埋め込みを消す |

Discord の Developer Terms は、アプリが扱うデータを説明するプライバシーポリシーを公開し、Developer Portal に登録することを求めている。
この bot が扱うデータは [docs/privacy.md](docs/privacy.md) にある。

### 動かす

コンテナイメージは GitHub Release ごとに `ghcr.io/valeriandillon/pixiv-embed` に公開する。
GHCR は最初に公開した package を private で作るので、持ち主が package の設定で public にするまでは、pull に package を読める資格情報が要る。

```bash
docker run -d --name pixiv-embed \
  -e DISCORD_TOKEN \
  -e PIXIV_COOKIES \
  -p 3000:3000 \
  ghcr.io/valeriandillon/pixiv-embed:<tag>
```

この例は、シェルの環境変数 `DISCORD_TOKEN` と `PIXIV_COOKIES` をコンテナに渡す。

ソースから動かすときは、[mise](https://mise.jdx.dev/) を有効にしたシェルで `mise install && bun install` の後に `bun run start` を実行する。

| 環境変数 | 必須 | 内容 |
| --- | --- | --- |
| `DISCORD_TOKEN` | はい | bot の token |
| `PIXIV_COOKIES` | いいえ | pixiv のアカウントの `PHPSESSID` の値。改行かカンマで区切って複数置ける |
| `PORT` | いいえ | `/health` を待ち受ける port (既定は 3000) |
| `APP_VERSION` | いいえ | Discord の利用者の一覧で bot の下に出すバージョン。Release の公開で作った image には、その Release の tag が入っている。workflow_dispatch で作った image では空になり、ソースから起動して設定しなければ値が無い。どちらの場合も何も出さない |

`GET /health` は、Discord への最初の接続を終えるまでは 503 を、終えた後は 200 を返す。
接続が切れて再接続するあいだも 200 のままで、Discord が再接続を認めない切断 (token の誤りなど) と、Discord の API が token を受け付けなくなったとき (401) は、bot が終了する。

### pixiv のアカウントを使う

pixiv は、年齢制限のある作品の画像の URL を、R-18 の表示を有効にしたアカウントでログインした取得にしか返さない (と見ている。未ログインのときの応答は確認していない)。
年齢制限のあるチャンネルで R-18 の作品の画像を出すには、そのようなアカウントの Cookie を `PIXIV_COOKIES` に置く。
置かなければ、R-18 の作品には画像の無い返信をするか、作品情報を取れずに返信しない。

1. bot のためだけに pixiv のアカウントを作り、設定の「閲覧制限」で R-18 と R-18G の表示を有効にする。このアカウントでは作品を投稿せず、マイピクにもならない。マイピク限定の作品が見えるアカウントを置くと、作者がマイピクにだけ見せた作品を bot が投稿しうる (bot は `restrict` が 0 でない作品に応えないが、マイピク限定の作品でその値が 0 以外になるかは確認していない)。
2. そのアカウントでブラウザから pixiv にログインし、開発者ツールで `www.pixiv.net` の Cookie `PHPSESSID` の値を読む。
3. その値を `PIXIV_COOKIES` に置く。

Cookie はそのアカウントへのログインそのものなので、ふだん使うアカウントの Cookie は置かない。
アカウントを複数置くと、bot は取得ごとに最初に使うアカウントをずらし、取れなかったら次のアカウントで取り直し、最後にログインせずに取る。
取れなかったときは、標準エラーに `pixiv の <path> を取れない (アカウント <n>): <理由>` を出す。
`<n>` は `PIXIV_COOKIES` の中での順番、`<理由>` は HTTP の状態や固定の文言で、Cookie の値と pixiv の応答の本文は出さない。
ログインが切れたアカウントは、ログインし直して `PHPSESSID` を読み直す。

## 仕組み

- 作品情報は pixiv の `https://www.pixiv.net/ajax/illust/<id>` と、複数ページの作品では `/ajax/illust/<id>/pages` から取る。応答は使う項目の型を確認してから使う。
- ajax の取得はリダイレクトに従わない。従うと、行き先が pixiv の外でも Cookie を付けて送ってしまうため。
- 画像は i.pximg.net の `img-master/img/<日時>/<id>_p<n>_master1200.(jpg|png)` (長辺 1200px の縮小版) だけを、`Referer: https://www.pixiv.net/` を付けて取る。原寸やほかの host の URL が応答に入っていても取りに行かない。1 枚 8 MiB、1 通 24 MiB を超える分は添付しない (Discord の上限は 1 ファイル 20 MiB、1 回の送信で 25 MiB)。
- 作品情報とページの一覧はプロセスの中に保存し、10 分のあいだ使い回す。期限を過ぎたものは、次に同じ作品を求めたときか、別の作品を保存するときに捨てる (最大 1000 作品)。作者が作品を全体公開でなくしたり年齢区分を変えたりしてから最大 10 分と、その後の画像の取得と送信のあいだ (多くは数十秒) は、変える前の作品情報で返信しうる。
- 取った画像もプロセスの中に置き、取ってから 10 分のあいだ、同じ画像を求められたら取り直さない (取得中の画像は共有する)。期限を過ぎたものは、次に画像を求められたときに捨てる。置く画像は合計 32 MiB までで、超えるときは先に置いたものから捨てる。画像は取ったときの作品情報と組にして置き、作品情報を取り直したら画像も取り直す。作品情報を使い回すあいだ (最大 10 分) は、作者が画像を差し替えたり作品を消したりする前の画像を出しうる。期限は時計の合わせ直しで戻らない単調な時計で測る。
- pixiv への取得には `pixiv-embed/0.1` を名乗る User-Agent を付ける。i.pximg.net は curl の既定の User-Agent には Referer があっても 403 を返したが、この User-Agent では ajax と画像のどちらも 200 を返した (2026-12-09 に手元の回線から確認)。

## 開発

```bash
mise install
bun install      # 依存と、lefthook の git hook を入れる
mise run check   # format の確認、型検査、lint、Markdown の lint、テスト (CI の check の job と同じ)
bun run dev      # 環境変数 DISCORD_TOKEN を置いて、変更のたびに起動し直す
```

テストは pixiv と Discord を呼ばない。
`test/fixtures/` の JSON は、2026-12-09 に取得した pixiv の ajax の応答をもとに、作品 ID、作者 ID、作品名、説明文、作者名、タグを、試験のために作った値に替えたものである。
画像の URL の日時、投稿日時、画像の大きさ、ページ数と、うごイラの作品に付いていた一般的なタグ「うごイラ」は応答のままである。

## 確認していないこと

- pixiv 利用規約 (<https://policies.pixiv.net/en.html>) との関係は確認していない。第 14 条は、著作権者の同意のない投稿情報の複製 (2 号)、通常の利用を超える過大な負荷 (23 号)、短時間に機械的に大量の操作をすること (24 号) を禁じ、商標ガイドラインはクローラなどのプログラムで作品を集約することを禁じている。共有された 1 作品ごとの取得と画像の添付がこれらに当たるかについて、公式の見解は見つけていない。負荷を抑えるため、取得は貼られた作品だけにして作品の一覧を巡回せず、作品情報を保存し、元の作品へのリンクと作者名を必ず出している。
- 年齢制限のある作品の ajax の応答は、未ログインのときも、ログインしたときも確認していない。
- ログインが切れたアカウントに pixiv が返す状態と本文は確認していない。そのため、取得の失敗はどれも次のアカウントで取り直す。
- Discord が Text Display の 4000 文字をどう数えるかは確認していない。本文は、コードポイントより多く数える UTF-16 の長さで 4000 文字に収める。

## 類似のプロジェクト

- [phixiv](https://github.com/thelaao/phixiv): pixiv の URL のホスト名を差し替えて貼ると埋め込みを出す、Rust 製のサービス。
- [FxEmbed](https://github.com/FxEmbed/FxEmbed): X (Twitter) などの埋め込みを、URL の差し替えで直すサービス。

## ライセンス

[MIT License](LICENSE)
