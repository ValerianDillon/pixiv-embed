// 本番の調査に使う、プロセスが起動してからの出来事の数。数だけを持ち、作品、メッセージ、利用者、チャンネルの ID は持たない
// (docs/privacy.md の約束の範囲に収めるため)。再起動すると 0 に戻る。

const counts = new Map<string, number>();
// 起動時刻は経過秒と同じくプロセスの起動から数え、ログの時刻と照らす起点をそろえる。
const startedAt = new Date(Date.now() - process.uptime() * 1000);

export function tally(name: string, n = 1): void {
  if (n === 0) return;
  counts.set(name, (counts.get(name) ?? 0) + n);
}

export interface Status {
  version: string | null;
  startedAt: string;
  uptimeSeconds: number;
  memory: NodeJS.MemoryUsage;
  counts: Record<string, number>;
}

export function status(version: string | undefined): Status {
  return {
    version: version === undefined || version === "" ? null : version,
    startedAt: startedAt.toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    memory: process.memoryUsage(),
    counts: Object.fromEntries([...counts].toSorted(([a], [b]) => a.localeCompare(b))),
  };
}

// /status に答えてよい要求元か。ループバック (127.0.0.1 と ::1) からの要求だけを許す。
// ループバックに届くのは、コンテナの中 (kubectl exec や docker exec) と、ネットワークを共有するもの (Kubernetes の同じ Pod の
// 別のコンテナ、kubectl port-forward) である。中身に ID は無いので、それらに読まれることは許し、ネットワークの外には出さない。
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopback(address: string | undefined): boolean {
  return address !== undefined && LOOPBACK.has(address);
}

// HTTP の要求に答える。/health は Kubernetes の probe などに使い、最初の接続を終えるまでは 503 を、終えた後は 200 を返す。
// discord.js は再接続のあいだも client.isReady() を true のままにするので、そのあいだも 200 になる。
// /status は、バージョン、起動時刻、メモリ、起動してからの出来事の数を JSON で返し、ループバックからの要求にだけ答える。
export function handleRequest(
  req: Request,
  address: string | undefined,
  ready: boolean,
  version: string | undefined,
): Response {
  const path = new URL(req.url).pathname;
  if (path === "/health") {
    return ready ? new Response("ok") : new Response("Discord に接続していない", { status: 503 });
  }
  if (path === "/status" && isLoopback(address)) return Response.json(status(version));
  return new Response("Not Found", { status: 404 });
}
