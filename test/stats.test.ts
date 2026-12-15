import { describe, expect, test } from "bun:test";

import { handleRequest, isLoopback, status, tally } from "../src/stats";

// 数はプロセスで共有するので、同じプロセスで試験を繰り返しても重ならない名前を使う。
const unique = (name: string) => `test.${crypto.randomUUID()}.${name}`;

describe("tally", () => {
  test("名前ごとに数を足し、0 は記録しない", () => {
    const [a, b, zero] = [unique("a"), unique("b"), unique("zero")];
    tally(a);
    tally(a);
    tally(b, 3);
    tally(zero, 0);
    const { counts } = status(undefined);
    expect(counts[a]).toBe(2);
    expect(counts[b]).toBe(3);
    expect(zero in counts).toBe(false);
  });
});

describe("status", () => {
  test("空のバージョンは null にし、プロセスの起動時刻と経過秒を返す", () => {
    const s = status("");
    expect(s.version).toBeNull();
    expect(status("v1.2.3").version).toBe("v1.2.3");
    // 起動時刻はこのモジュールを読んだときで、試験のプロセスの起動から数秒の内にある。
    const processStart = Date.now() - process.uptime() * 1000;
    expect(Math.abs(Date.parse(s.startedAt) - processStart)).toBeLessThan(1000);
    expect(Number.isInteger(s.uptimeSeconds)).toBe(true);
    expect(Math.abs(s.uptimeSeconds - process.uptime())).toBeLessThan(2);
  });
});

describe("isLoopback", () => {
  test("ループバックの要求元だけを許す", () => {
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("::1")).toBe(true);
    expect(isLoopback("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopback("10.0.0.5")).toBe(false);
    expect(isLoopback("::ffff:10.0.0.5")).toBe(false);
    expect(isLoopback("127.0.0.2")).toBe(false);
    expect(isLoopback(undefined)).toBe(false);
  });
});

const get = (path: string) => new Request(`http://localhost${path}`);

describe("handleRequest", () => {
  test("/status はループバックからの要求に JSON を返し、ほかの要求元には 404 を返す", async () => {
    const name = unique("route");
    tally(name);
    const ok = handleRequest(get("/status"), "::ffff:127.0.0.1", true, "v1.2.3");
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    expect(body.version).toBe("v1.2.3");
    expect(typeof body.startedAt).toBe("string");
    expect((body.memory as { rss?: unknown }).rss).toBeGreaterThan(0);
    expect((body.counts as Record<string, number>)[name]).toBe(1);
    expect(handleRequest(get("/status"), "::ffff:10.0.0.5", true, "v1.2.3").status).toBe(404);
    expect(handleRequest(get("/status"), undefined, true, "v1.2.3").status).toBe(404);
  });

  test("/health は接続の前は 503、後は 200 を、どの要求元にも返す", () => {
    expect(handleRequest(get("/health"), "::ffff:10.0.0.5", false, undefined).status).toBe(503);
    expect(handleRequest(get("/health"), "::ffff:10.0.0.5", true, undefined).status).toBe(200);
    expect(handleRequest(get("/other"), "127.0.0.1", true, undefined).status).toBe(404);
  });
});
