---
name: production-investigation
description: Investigates why the deployed pixiv-embed bot replied, failed, or showed something unexpected for a pixiv URL, using the container's stdout and stderr log, the in-container /status endpoint, and the code of the running release. Use when given a report such as "画像を取得できなかった", "返信が来ない", "全ページ出ない", "埋め込みが消えない", or when asked "本番を調べて", "本番のログを見て".
---

# 本番調査

読み取りだけで調べる。
Discord への投稿、bot の再起動、デプロイ先の設定の変更はしない。
`DISCORD_TOKEN` と `PIXIV_COOKIES` の値、デプロイ先の資格情報 (kubeconfig など) の中身を出力しない。

次のチェックリストを写して進める。

```text
- [ ] 1. デプロイ先の手順と、動作中のバージョンを確認する
- [ ] 2. ログを読む
- [ ] 3. /status を読む
- [ ] 4. 挙動をコードにたどる
- [ ] 5. 確認した事実と推測を分けて報告する
```

## 1. デプロイ先とバージョン

最初に、リポジトリの直下の `.ops/README.md` (デプロイ先に固有の手順。運用者が置き、git とイメージのビルドの対象外) を読む。
読めたら、コンテナへの入り方、ログの読み方、動作中のイメージの確認方法はそれに従う。
読めなければ、下の一般の手順で進め、報告に「デプロイ先の手順を読めなかった」と書く。
コンテナの場所が分からなければ、ユーザーに聞く。

動作中のバージョンは、`/status` の `version` (Release のタグ、3 節) で分かる。
`version` はイメージが環境変数 `APP_VERSION` に入れた値で、起動するときに上書きできるので、確かなバージョンには動いているイメージの digest を使う (`.ops/README.md` に手順があれば従う)。
ただし `version` はイメージに入れた文字列なので、デプロイ先で入れ替わったかの根拠には、`.ops/README.md` の手順 (イメージの digest の照合など) を使う。

## 2. ログ

bot はログを標準出力と標準エラーにだけ出し、ファイルに書かない。
行に時刻が無いので、時刻を付けて読む。

```bash
# Kubernetes
kubectl logs -n <namespace> <Pod> -c <コンテナ> --timestamps
kubectl logs -n <namespace> <Pod> -c <コンテナ> --timestamps --previous   # 再起動する前のコンテナ
# Docker
docker logs --timestamps <コンテナ>
```

`<コンテナ>` は bot のコンテナの名前である。Pod にコンテナが 1 つだけなら `-c` は省ける。

- ログには、作品 ID、pixiv の取得先の path (画像のファイル名に付く英数字の並びは伏せる)、HTTP の状態、失敗の種類、pixiv のアカウントの順番 (`PIXIV_COOKIES` の何番目か) が出る。メッセージの本文、利用者 ID、チャンネル ID は出ない ([docs/privacy.md](../../../docs/privacy.md))。報告とは、時刻と作品 ID で突き合わせる。
- 返信に成功したことはログに出ない (pixiv の取得を別のアカウントで試し直して成功したときは、その前の失敗だけが出る)。行が無いことは、何も起きなかった証拠にならない。成功の数は `/status` の数で見る。
- 行の文言からコードの場所を探すには、文言の一部で `git grep -n` する。pixiv の作品情報は `src/pixiv.ts`、画像は `src/pximg.ts`、返信と送信は `src/bot.ts` が出す。
- 前のコンテナのログが残る範囲はデプロイ先による。起動時刻 (`/status` の `startedAt`) より前の出来事は、今のコンテナのログにも数にも無いことがある。そのときはそう書く。

## 3. /status

`/status` は、バージョン、起動時刻 (`startedAt`)、起動からの秒数、メモリ (`process.memoryUsage()` のバイト数)、起動してからの出来事の数 (`counts`) を JSON で返す。
ループバック (127.0.0.1 と ::1) からの要求にだけ答え、ほかの要求元には 404 を返す。ループバックに届くのは、コンテナの中と、ネットワークを共有するもの (Kubernetes の同じ Pod の別のコンテナ、`kubectl port-forward`) である。
イメージはシェルを持たないので、`bun -e` で読む。
待ち受ける port は環境変数 `PORT` (既定は 3000) で、既定でなければ下のコマンドの `3000` を置き換える。

```bash
# Kubernetes
kubectl exec -n <namespace> <Pod> -c <コンテナ> -- bun -e 'console.log(await (await fetch("http://127.0.0.1:3000/status")).text())'
# Docker
docker exec <コンテナ> bun -e 'console.log(await (await fetch("http://127.0.0.1:3000/status")).text())'
```

- `counts` の名前の意味は、`git grep -n 'tally('` で数えている場所を見て確認する。名前を式で組み立てる呼び出し (HTTP の状態ごとの数など) もある。一度も起きていない名前は出ない。
- 数は起動からの累計で、どの返信のものかは分からない。状況の証拠としてだけ使う。

## 4. コードにたどる

デプロイ先が動かすのは Release のタグのイメージで、`HEAD` とは限らない。
コードを引くときは、動作中のバージョンのタグのものを使う。
引く前に `git fetch --tags` の後で `git diff <タグ> HEAD -- <ファイル>` を実行し、空なら `HEAD` の行をそのまま引ける。差があればタグの行を引く。
`<タグ>` は、`.ops/README.md` の手順で動いているイメージの digest から決めたタグを使う (`version` は起動するときに上書きできるため)。その手順が無いときは `/status` の `version` の値 (`v` から始まる) を使い、digest で確認していないと報告に書く。
digest の手順が無く、`/status` を読めないとき (`/status` を持たない古い Release を含む) と `version` が `null` のとき (Release でなく手動で公開したイメージ) は、タグを決められない。引いたコードが動いているものと同じかは確認していないと報告に書く。

再現のために pixiv を呼ぶのは確認に要る数回にとどめ、同じ作品を繰り返し取らない (AGENTS.md の「pixiv への取得」)。
Discord への投稿を伴う再現は、ユーザーが同意してから行う。

## 5. 報告

- 確認した事実 (ログの行、`/status` の値、`file:line` 付きのコード) と推測を分け、どちらかを書く。
- ログか `/status` を読めなかったときは、読めなかったものと、結論がほかの何 (読めた方、報告、コード) によるかを書く。
- 直す先を書く: デプロイ先の設定 (変数と値)、コードの変更、pixiv か Discord の側の事情。
- このリポジトリは公開である。報告を Issue や PR に写すときは、AGENTS.md の「公開の場所に書くこと」に従う。
