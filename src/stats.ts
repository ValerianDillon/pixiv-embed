// 本番の調査に使う、プロセスが起動してからの出来事の数。数だけを持ち、作品、メッセージ、利用者、チャンネルの ID は持たない
// (docs/privacy.md の約束の範囲に収めるため)。再起動すると 0 に戻る。

const counts = new Map<string, number>();
const startedAt = new Date();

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

// /status に答えてよい要求元か。コンテナの中 (kubectl exec や docker exec) から 127.0.0.1 に要求したときだけ true になる。
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopback(address: string | undefined): boolean {
  return address !== undefined && LOOPBACK.has(address);
}
