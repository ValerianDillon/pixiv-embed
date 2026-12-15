import { describe, expect, test } from "bun:test";

import { isLoopback, status, tally } from "../src/stats";

describe("tally", () => {
  test("名前ごとに数を足し、0 は記録しない", () => {
    tally("test.a");
    tally("test.a");
    tally("test.b", 3);
    tally("test.zero", 0);
    const { counts } = status(undefined);
    expect(counts["test.a"]).toBe(2);
    expect(counts["test.b"]).toBe(3);
    expect("test.zero" in counts).toBe(false);
  });
});

describe("status", () => {
  test("空のバージョンは null にし、起動時刻と経過秒を返す", () => {
    const s = status("");
    expect(s.version).toBeNull();
    expect(status("v1.2.3").version).toBe("v1.2.3");
    expect(Number.isNaN(Date.parse(s.startedAt))).toBe(false);
    expect(s.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });
});

describe("isLoopback", () => {
  test("コンテナの中からの要求元だけを許す", () => {
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("::1")).toBe(true);
    expect(isLoopback("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopback("10.0.0.5")).toBe(false);
    expect(isLoopback("127.0.0.2")).toBe(false);
    expect(isLoopback(undefined)).toBe(false);
  });
});
