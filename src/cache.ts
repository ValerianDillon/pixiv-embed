// プロセスの中だけに置く、期限付きの保存。期限を過ぎたものは次の set か sweep で、残りは再起動で消える。
// 作品情報とページの一覧と、利用者ごとの回数に使い、外へは持ち出さない (docs/privacy.md)。

// 保存の期限と、回数の制限で数える時間は、単調に進む時計で測る。Date.now は時計を合わせ直すと戻ることがあり、戻った分だけ、
// 期限を過ぎたものを使い続け、回数の制限も解けるのが遅れるため。
export const monotonicNow = (): number => performance.now();

export class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  // maxEntries を超えたら、最も古く入れたものから捨てる。別の作品を大量に貼られても、メモリが増え続けないため。
  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly now: () => number = monotonicNow,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  // 期限を過ぎたものを捨てる。期限の長さは一定で、set は入れ直すので、Map の先頭から期限の早い順に並んでいる。
  sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt > now) break;
      this.entries.delete(key);
    }
  }

  set(key: string, value: T): void {
    this.sweep();
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }
}
