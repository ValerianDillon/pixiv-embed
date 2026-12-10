// プロセスの中だけに置く、期限付きの保存。再起動で消える。
// 作品情報とページの一覧、同じチャンネルで応えた作品、利用者ごとの回数に使い、外へは持ち出さない (docs/privacy.md)。

export class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  // maxEntries を超えたら、最も古く入れたものから捨てる。別の作品を大量に貼られても、メモリが増え続けないため。
  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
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

  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }
}
