# pixiv-embed

pixiv の作品 URL を Discord に貼ったときに埋め込みを出す Cloudflare Worker (Hono)。
使い方、経路、開発と配置の手順は [README.md](README.md) にある。

## Commands

```bash
mise install && bun install   # ツールと依存 (lefthook の hook も入る)
mise run check                # format の確認、型検査、lint、試験、Markdown の lint (CI の check の job と同じ)
bun run dev                   # cf dev で http://localhost:8787 に起動する
bun run format && bun run format:md   # oxfmt と markdownlint-cli2 --fix
bun run deploy                # cf deploy。初回は持ち主の bunx --no-install cf auth login が要る
```

- `bun run typecheck` は `cf workers types` で `.cloudflare/types/index.d.ts` を作り直してから `tsc` を動かす。型を使う lint はこのファイルを読むので、`mise run check` と lefthook は型検査を lint より先に置く。
- `cf` は Bun に対応しないが、`node_modules/.bin/cf` の shebang が node なので `bun run` から呼んでよい。

## Cloudflare の CLI

- 設定は `cloudflare.config.ts` だけに置く。`wrangler.jsonc` を作らない。`cf` はビルドを wrangler に任せるので wrangler は開発用の依存に残すが、`wrangler dev` や `wrangler deploy` は使わない。
- `cf migrate` や `cf` の案内は、Hono を見て Vite と `@cloudflare/vite-plugin` を足そうとする。この Worker は Vite なしで動くので入れない。

## pixiv への取得

- 試験は pixiv を呼ばない。実際の pixiv への呼び出しは確認に要る数回にとどめ、同じ作品を繰り返し取らない。
- `test/fixtures/` の作品 ID、作者、作品名、説明文、タグ (うごイラの作品の「うごイラ」を除く) は試験のために作った値である。実在の作品の値を足さない。画像の URL の日時と投稿日時は、path の形を検査するために応答のままにしている。
- pixiv の画像 (i.pximg.net) は Referer と User-Agent を見る。ブラウザを装わず、`src/pixiv.ts` の名乗った User-Agent を使う。
- 画像の代理取得は `src/proxy.ts` が許す path だけに限る。i.pximg.net の任意の path を中継する形にしない。
- 年齢制限のある作品も画像を出す。持ち主が決めた方針 (貼った人が責任を持ち、このサービスは作品をそのまま見せる) なので、年齢での絞り込み、ぼかし、spoiler を足さない。
- pixiv のアカウントの Cookie は Worker の secret `PIXIV_COOKIES` だけから読む。ログにはアカウントの順番と HTTP の状態や固定の文言だけを出し、Cookie の値も pixiv が返した文字列も出さない。Cookie を付ける取得はリダイレクトに従わない。
- 公開範囲が全体公開でない作品 (`restrict` が 0 でない作品) は出さない。置いたアカウントにだけ見えている作品を公開の埋め込みにしないため。全体公開でない作品の情報は Cache API に保存しない (保存すると、公開範囲を見ない古いバージョンに戻したときに出てしまう)。判定には保存した全体公開の作品情報 (10 分) も使うので、全体公開でなくした変更は Worker の判定にその間反映されず、取得が揃った HTML は HTTP のキャッシュに、どの HTML も Discord のプレビューに、さらにそれぞれの期限まで残りうる (README の「作品情報を取れない作品」の項)。これを縮めるために、ページの一覧ごとに作品情報を取り直す仕組みは足していない (要求ごとの ajax がアカウントの数だけ増える)。

## Discord の埋め込みの確認

- 埋め込みは、作品情報を取れたときに Component Embed (ギャラリーは 10 枚まで) と OG タグ (`og:image` は 4 枚まで) の両方を出し、取れなかったときと Component Embed の JSON が上限に収まらないときは OG タグだけを出す。Component Embed の JSON は 3000 バイトまでで、`<script>` に置くので `<`、`>`、`&` を `\u` の形にする。
- 配置した後の表示は Discord の Embed Debugger (<https://discord.com/developers/embeds>) か実際の投稿で見る。Discord はプレビューを約 30 分キャッシュするので、変えた後は URL に `?v=2` のようなクエリを付ける。
- 手元では `curl -A 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'` でクローラ向けの HTML を見る。ブラウザの User-Agent では 302 になる。User-Agent の無い取得は、クローラとして扱われて HTML が返る。

## Conventions

- コードコメントは「なぜそうしないか」を書く。上限や待ち時間の値には、その根拠 (Discord の仕様や実測) を添える。
- 秘密の値 (Cloudflare の token、pixiv の Cookie) をコード、試験の fixture、ログ、Issue や PR に書かない。

## Git

- `main` への直接の commit は lefthook が止める。ブランチを切って PR にする。
- commit の件名、PR のタイトルと本文は日本語で書く。
- Renovate の PR は `renovate.json5` の設定で作られる。タイトルや本文を変えたいときは PR ではなく `renovate.json5` を変える。major を含む PR は人が読んで merge する。
