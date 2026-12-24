import { describe, expect, test } from "bun:test";

import { TtlCache } from "../src/cache";
import { UserRateLimit, WorkQueue } from "../src/limits";

describe("TtlCache", () => {
  test("期限を過ぎた値は返さない", () => {
    let now = 0;
    const cache = new TtlCache<number>(100, 10, () => now);
    cache.set("a", 1);
    now = 99;
    expect(cache.get("a")).toBe(1);
    now = 100;
    expect(cache.get("a")).toBeUndefined();
  });

  test("sweep と set は期限を過ぎたものを捨て、期限内のものは残す", () => {
    let now = 0;
    const cache = new TtlCache<number>(100, 10, () => now);
    cache.set("a", 1);
    now = 50;
    cache.set("b", 2);
    now = 100;
    cache.sweep();
    expect([...(cache as unknown as { entries: Map<string, unknown> }).entries.keys()]).toEqual([
      "b",
    ]);
    now = 150;
    cache.set("c", 3);
    expect([...(cache as unknown as { entries: Map<string, unknown> }).entries.keys()]).toEqual([
      "c",
    ]);
  });

  test("上限を超えたら最も古く入れたものから捨てる", () => {
    const cache = new TtlCache<number>(1000, 2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 3);
    cache.set("c", 4);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(3);
    expect(cache.get("c")).toBe(4);
  });
});

describe("WorkQueue", () => {
  test("同時に動かす数を守り、待ち行列があふれたら動かさない", async () => {
    const queue = new WorkQueue(1, 1);
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = queue.run(async () => {
      order.push("first");
      await gate;
    });
    const second = queue.run(async () => {
      order.push("second");
    });
    expect(
      await queue.run(async () => {
        order.push("third");
      }),
    ).toBe(false);
    expect(order).toEqual(["first"]);
    release();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(order).toEqual(["first", "second"]);
  });

  test("待った順に動かし、枠を渡した後も同時に動かす数を守る", async () => {
    const queue = new WorkQueue(1, 5);
    const order: number[] = [];
    let running = 0;
    let most = 0;
    const task = (n: number) => async () => {
      running += 1;
      most = Math.max(most, running);
      order.push(n);
      await new Promise(setImmediate);
      running -= 1;
    };
    const waited = [1, 2, 3].map((n) => queue.run(task(n)));
    await waited[0];
    // 1 の枠を 2 に渡した後に加える。
    await Promise.all([...waited, queue.run(task(4)), queue.run(task(5))]);
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(1);
  });

  test("失敗した task の後も枠を空ける", async () => {
    const queue = new WorkQueue(1, 0);
    await expect(queue.run(async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await queue.run(async () => {})).toBe(true);
  });
});

describe("UserRateLimit", () => {
  test("時間の窓のあいだの回数を利用者ごとに数える", () => {
    let now = 0;
    const limit = new UserRateLimit(2, 1000, () => now);
    expect(limit.take("a")).toBe(true);
    expect(limit.take("a")).toBe(true);
    expect(limit.take("a")).toBe(false);
    expect(limit.take("b")).toBe(true);
    // ほかの人を数えても、前の人の回数を忘れない。
    expect(limit.take("a")).toBe(false);
    now = 1000;
    expect(limit.take("a")).toBe(true);
  });

  test("窓から出た回数だけを数えなくする", () => {
    let now = 0;
    const limit = new UserRateLimit(2, 1000, () => now);
    limit.take("a");
    now = 500;
    limit.take("a");
    now = 1000;
    expect(limit.take("a")).toBe(true);
    expect(limit.take("a")).toBe(false);
  });

  test("断ったときは記録の期限を延ばさず、最後に応えてから窓が過ぎれば掃除で消す", () => {
    let now = 0;
    const limit = new UserRateLimit(2, 1000, () => now);
    const size = () =>
      (limit as unknown as { hits: { entries: Map<string, unknown> } }).hits.entries.size;
    limit.take("a");
    now = 500;
    limit.take("a");
    now = 999;
    expect(limit.take("a")).toBe(false);
    now = 1500;
    limit.sweep();
    expect(size()).toBe(0);
  });
});
