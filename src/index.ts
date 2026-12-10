// 起動。環境変数を読み、Discord に接続し、生きているかを答える /health を開く。

import { Events } from "discord.js";

import { createArtworkLoader } from "./artwork";
import { createClient } from "./bot";
import { parseSessions } from "./pixiv";

const token = process.env.DISCORD_TOKEN;
if (token === undefined || token === "") {
  console.error("DISCORD_TOKEN が無い");
  process.exit(1);
}

const sessions = parseSessions(process.env.PIXIV_COOKIES);
console.log(`pixiv のアカウントを ${sessions.length} 件読んだ`);

const client = createClient({ loader: createArtworkLoader(sessions) });

// 認証の失敗などで Gateway が再接続しないと決めた後も client.isReady() は true のままなので、
// 終了して、動かしている環境に起動し直させる (起動し直しても直らない設定の誤りは、繰り返す終了として見える)。
client.on(Events.ShardDisconnect, (event) => {
  console.error(`Discord との接続が切れ、再接続しない (close code ${event.code})`);
  process.exit(1);
});

// Kubernetes の probe に使う。Gateway に接続していれば 200 を返す。
const port = Number(process.env.PORT ?? "3000");
const server = Bun.serve({
  port,
  fetch(req) {
    if (new URL(req.url).pathname !== "/health") return new Response("Not Found", { status: 404 });
    return client.isReady()
      ? new Response("ok")
      : new Response("Discord に接続していない", { status: 503 });
  },
});

async function shutdown(): Promise<void> {
  await server.stop();
  await client.destroy();
  process.exit(0);
}
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());

await client.login(token);
