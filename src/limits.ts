// 負荷と送信の制限。サーバの参加者は誰でも URL を貼れるので、連投で自宅からの pixiv への取得と Discord への送信を繰り返し起こさせないため。

import { TtlCache } from "./cache";

// 作品 1 件に応える処理 (pixiv への取得、画像の取得、Discord への送信) を 1 単位とし、同時に動かす数と待たせる数を区切る。
// 送信の完了までを 1 単位に含めるので、discord.js の REST の順番待ち (件数に上限が無い) に、取得した画像を抱えた送信が積み上がらない。
export class WorkQueue {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly concurrency: number,
    private readonly maxWaiting: number,
  ) {}

  // 待ち行列があふれていれば task を動かさずに false を返す。
  async run(task: () => Promise<void>): Promise<boolean> {
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.maxWaiting) return false;
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.running += 1;
    }
    try {
      await task();
    } finally {
      // 待っている task に枠をそのまま渡す。渡す相手がいなければ枠を空ける。
      const next = this.waiting.shift();
      if (next === undefined) this.running -= 1;
      else next();
    }
    return true;
  }
}

// 1 人の利用者が windowMs のあいだに応えさせられる作品の数を limit までにする。
export class UserRateLimit {
  private readonly hits: TtlCache<number[]>;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {
    // 利用者の数だけ増えるので、上限を置く。上限を超えて捨てられた利用者は、制限が緩むだけである。
    this.hits = new TtlCache<number[]>(windowMs, 10_000, now);
  }

  sweep(): void {
    this.hits.sweep();
  }

  take(userId: string): boolean {
    const now = this.now();
    const recent = (this.hits.get(userId) ?? []).filter((at) => at > now - this.windowMs);
    // 断ったときは記録を入れ直さない。入れ直すと保存の期限が延び、記録がプライバシーポリシーに書いた時間を超えて残る。
    if (recent.length >= this.limit) return false;
    recent.push(now);
    this.hits.set(userId, recent);
    return true;
  }
}

// 同じチャンネルで同じ作品に応えてから windowMs のあいだは、もう応えない。
export class ChannelDedupe {
  private readonly seen: TtlCache<true>;

  constructor(windowMs: number, now: () => number = Date.now) {
    this.seen = new TtlCache<true>(windowMs, 10_000, now);
  }

  sweep(): void {
    this.seen.sweep();
  }

  // まだ応えていなければ記録して true を返す。
  claim(channelId: string, artworkId: string): boolean {
    const key = `${channelId}:${artworkId}`;
    if (this.seen.get(key) !== undefined) return false;
    this.seen.set(key, true);
    return true;
  }

  // 返信できなかったときに記録を消し、次に貼られたときに応えられるようにする。
  release(channelId: string, artworkId: string): void {
    this.seen.delete(`${channelId}:${artworkId}`);
  }
}
