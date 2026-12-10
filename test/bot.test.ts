import { describe, expect, test } from "bun:test";

import type { RateLimitData, REST } from "discord.js";

import { fetchAgeRestricted, rejectLongRateLimit } from "../src/bot";

// Discord の API の応答を path ごとに返し、求められた path を記録する偽物。
function restOf(responses: Record<string, unknown>) {
  const calls: string[] = [];
  const rest: Pick<REST, "get"> = {
    get: async (route) => {
      calls.push(route);
      if (!(route in responses)) throw new Error("Unknown Channel");
      return responses[route];
    },
  };
  return { rest, calls };
}

describe("fetchAgeRestricted", () => {
  test("Discord の API の応答の nsfw が true のときだけ、年齢制限があるとする", async () => {
    const { rest, calls } = restOf({
      "/channels/c1": { type: 0, nsfw: true },
      "/channels/c2": { type: 0, nsfw: false },
      // 応答に nsfw が無いときは、以前の値を使わず、年齢制限が無いものとする。
      "/channels/c3": { type: 0 },
    });
    expect(await fetchAgeRestricted(rest, "c1")).toBe(true);
    expect(await fetchAgeRestricted(rest, "c2")).toBe(false);
    expect(await fetchAgeRestricted(rest, "c3")).toBe(false);
    expect(calls).toEqual(["/channels/c1", "/channels/c2", "/channels/c3"]);
  });

  test("スレッドでは、自身の nsfw ではなく親のチャンネルの nsfw を使う", async () => {
    const { rest, calls } = restOf({
      "/channels/t1": { type: 11, nsfw: false, parent_id: "p1" },
      "/channels/p1": { type: 0, nsfw: true },
      "/channels/t2": { type: 12, nsfw: true, parent_id: "p2" },
      "/channels/p2": { type: 0, nsfw: false },
      "/channels/t3": { type: 10, parent_id: "p1" },
    });
    expect(await fetchAgeRestricted(rest, "t1")).toBe(true);
    expect(await fetchAgeRestricted(rest, "t2")).toBe(false);
    expect(await fetchAgeRestricted(rest, "t3")).toBe(true);
    expect(calls).toEqual([
      "/channels/t1",
      "/channels/p1",
      "/channels/t2",
      "/channels/p2",
      "/channels/t3",
      "/channels/p1",
    ]);
  });

  test("nsfw は真偽値の true だけを年齢制限ありとする", async () => {
    const { rest } = restOf({
      "/channels/c1": { type: 0, nsfw: "true" },
      "/channels/c2": { type: 0, nsfw: 1 },
    });
    expect(await fetchAgeRestricted(rest, "c1")).toBe(false);
    expect(await fetchAgeRestricted(rest, "c2")).toBe(false);
  });

  test("スレッドの親のチャンネルの読み取りにも、同じ締め切りと signal を使う", async () => {
    const signals: unknown[] = [];
    const rest: Pick<REST, "get"> = {
      get: (route, options) => {
        signals.push(options?.signal);
        return route === "/channels/t1"
          ? Promise.resolve({ type: 11, parent_id: "p1" })
          : new Promise(() => {});
      },
    };
    const started = performance.now();
    expect(await fetchAgeRestricted(rest, "t1", 50)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBe(signals[0]);
  });

  test("締め切りまでに読めなければ、待ちを打ち切って年齢制限が無いものとして扱う", async () => {
    const rest: Pick<REST, "get"> = { get: () => new Promise(() => {}) };
    const started = performance.now();
    expect(await fetchAgeRestricted(rest, "c1", 20)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("チャンネルを読めないときは年齢制限が無いものとして扱う", async () => {
    const { rest } = restOf({ "/channels/t1": { type: 11, parent_id: "gone" } });
    expect(await fetchAgeRestricted(rest, "missing")).toBe(false);
    expect(await fetchAgeRestricted(rest, "t1")).toBe(false);
  });
});

// 送信の制限の情報のうち、判定に使う待ち時間だけを持つ値。
const rateLimit = (timeToReset: number, retryAfter = 0) =>
  ({ timeToReset, retryAfter }) as RateLimitData;

describe("rejectLongRateLimit", () => {
  test("5 秒を超えて待たせる送信の制限だけを、待たずに失敗させる", () => {
    expect(rejectLongRateLimit(rateLimit(5000))).toBe(false);
    expect(rejectLongRateLimit(rateLimit(5001))).toBe(true);
    expect(rejectLongRateLimit(rateLimit(65_000))).toBe(true);
    // 429 の応答では、待ち時間は Retry-After から求めた retryAfter に入る。
    expect(rejectLongRateLimit(rateLimit(50, 65_050))).toBe(true);
    expect(rejectLongRateLimit(rateLimit(50, 1050))).toBe(false);
  });
});
