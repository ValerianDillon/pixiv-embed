# pixiv-embed

Discord に貼られた pixiv の作品 URL に、画像と作品情報で返信する Discord bot (Bun、discord.js)。
使い方 (応える URL を含む)、仕組みは [README.md](README.md) にある。

## Commands

```bash
mise install && bun install   # ツールと依存 (lefthook の hook も入る)
mise run check                # format の確認、型検査、lint、試験、Markdown の lint (CI の check の job と同じ)
bun run dev                   # DISCORD_TOKEN を置いて起動し、変更のたびに起動し直す
bun run format && bun run format:md   # oxfmt と markdownlint-cli2 --fix
docker build -t pixiv-embed:local .   # Release で公開するのと同じイメージ。DISCORD_TOKEN が無いと終了コード 1 で止まる
```

## 配置

- イメージは GitHub Release (`v<major>.<minor>.<patch>` のタグ) を公開すると `.github/workflows/publish-image.yml` が GHCR に push する。既存のタグは上書きしない。
- デプロイ先の manifest、Secret、デプロイ先に固有の手順 (配置の確認、コンテナへの入り方) はこのリポジトリに置かない。運用者は checkout の直下の `.ops` (git とイメージのビルドの対象外) に置き、入口は `.ops/README.md` である。本番の調査は `.agents/skills/production-investigation` の手順で行い、その skill は `.ops/README.md` を読めたらそれに従う。
- `/status` (バージョン、起動時刻、メモリ、`src/stats.ts` の `tally` で数えた出来事の数) は、ループバック (コンテナの中と、同じ Pod の別のコンテナや port-forward のようにネットワークを共有するもの) からの要求にだけ答える。数には作品、メッセージ、利用者、チャンネルの ID を入れない。
- 1 つの token で動かす bot は 1 つのプロセスだけにする。2 つ動かすと、どちらも同じメッセージに返信する (保存と制限がプロセスの中にあるため)。

## 年齢制限のある作品

- R-18 と R-18G の作品 (`xRestrict` が 0 でない作品) の画像、説明文、タグは、年齢制限の付いたチャンネルでだけ出す (`showsFullContent`)。持ち主と決めた方針で、理由は README の「年齢制限のある作品」の節にある。年齢制限の無いチャンネルでも画像や本文を出す変更はしない。
- 年齢制限の無いチャンネルでも、作品名、作者名、リンクは出す。作品があることは隠さない。
- チャンネルの年齢制限は discord.js の cache から読まず、`fetchAgeRestricted` で Discord の API から読む。cache は Gateway の再接続のあいだの変更を受け取っていないことがあり、チャンネルの種類を変えると object も置き換わる。

## pixiv への取得

- 試験は pixiv と Discord を呼ばない。実際の pixiv への呼び出しは確認に要る数回にとどめ、同じ作品を繰り返し取らない。
- `test/fixtures/` の作品 ID、作者、作品名、説明文、タグ (うごイラの作品の「うごイラ」を除く) は試験のために作った値である。実在の作品の値を足さない。画像の URL の日時と投稿日時は、path の形を検査するために応答のままにしている。
- pixiv の画像 (i.pximg.net) は Referer と User-Agent を見る。ブラウザを装わず、`src/pixiv.ts` の名乗った User-Agent を使う。
- 画像は `src/pximg.ts` が許す path (master1200 の縮小版) だけを取る。応答の URL をそのまま取りに行く形にしない。
- pixiv のアカウントの Cookie は環境変数 `PIXIV_COOKIES` だけから読む。ログにはアカウントの順番と HTTP の状態や固定の文言だけを出し、Cookie の値も pixiv が返した文字列も出さない。Cookie を付ける取得はリダイレクトに従わない。
- 公開範囲が全体公開でない作品 (`restrict` が 0 でない作品) には返信せず、その作品情報を保存しない。置いたアカウントにだけ見えている作品を bot が投稿しないため。

## Discord への送信

- 返信は Components V2 (`MessageFlags.IsComponentsV2`) で送る。このフラグを付けたメッセージでは `content` と `embeds` が使えず、添付は Media Gallery から `attachment://<名前>` で指したものだけが表示される。
- 返信には `allowedMentions: { parse: [], repliedUser: false }` を付ける。作品名や説明文の `@everyone` は Markdown の打ち消しでは止まらない。
- 送れないチャンネルでは送信を試みない。無効な要求の上限は IP ごとに数えられ、同じ出口の IP を使う別のクライアントがありうる。
- ログにメッセージの本文、利用者 ID、チャンネル ID を出さない。discord.js のキャッシュにも、メッセージとその送り手を残さない (`MessageManager`、`UserManager`、`GuildMemberManager` を 0 にし、bot 自身だけ残す)。どちらも [docs/privacy.md](docs/privacy.md) が約束している。

## Conventions

- コードコメントは「なぜそうしないか」を書く。上限や待ち時間の値には、その根拠 (Discord の文書や実測) を添える。
- 秘密の値 (Discord の token、pixiv の Cookie) をコード、試験の fixture、ログ、Issue や PR に書かない。

## 公開の場所に書くこと

- このリポジトリは公開である。コード、コメント、文書、Issue と PR のタイトル、本文、コメント、コミットの件名と本文、リリースノートに、運用者の環境の名前と構成 (クラスタ、namespace、Pod、非公開のリポジトリ、ネットワーク、ホスト) と、運用中の実測値 (件数、割合、メモリの使用量や上限、時間) を書かない。
- 設計の理由は値を出さずに書く。手元で合成の負荷をかけて測った値は、条件と日付を添えれば書いてよい。
- 調査の報告をチャットに返すのは対象外で、公開の場所へ写すときにこの規則に従う。git の履歴は書き換えない。

## Git

- `main` への直接の commit は lefthook が止める。ブランチを切って PR にする。
- commit の件名、PR のタイトルと本文は日本語で書く。
- Renovate の PR は `renovate.json5` の設定で作られる。タイトルや本文を変えたいときは PR ではなく `renovate.json5` を変える。minor、patch、digest の更新だけの PR は、必須の検査 (`check`、`actions-security`、`docker-build`) が通ると自動で merge される。それ以外の PR (major を含むもの、脆弱性アラートから作られたもの、バージョンの固定、GitHub Actions や bun のイメージの digest だけの更新) は人が読んで merge する。
