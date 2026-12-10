import { describe, expect, test } from "bun:test";

import type { Client } from "discord.js";

import { fetchAgeRestricted } from "../src/bot";

// Discord の API から取ったチャンネルの代わり。年齢制限の判定に使う項目だけを持つ。
function channel(fields: { nsfw?: boolean; thread?: boolean; parentId?: string | null }) {
  return {
    nsfw: fields.nsfw ?? false,
    parentId: fields.parentId ?? null,
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => fields.thread === true,
  };
}

// channels.fetch に渡った引数を記録し、ID ごとの応答を返す偽物の client。
function clientOf(channels: Record<string, unknown>) {
  const calls: { id: string; force: unknown }[] = [];
  const client = {
    channels: {
      fetch: async (id: string, options: { force?: boolean }) => {
        calls.push({ id, force: options.force });
        if (!(id in channels)) throw new Error("Unknown Channel");
        return channels[id];
      },
    },
  } as unknown as Client;
  return { client, calls };
}

describe("fetchAgeRestricted", () => {
  test("cache を使わず Discord の API からチャンネルを読み、その年齢制限を返す", async () => {
    const { client, calls } = clientOf({ c1: channel({ nsfw: true }), c2: channel({}) });
    expect(await fetchAgeRestricted(client, "c1")).toBe(true);
    expect(await fetchAgeRestricted(client, "c2")).toBe(false);
    expect(calls).toEqual([
      { id: "c1", force: true },
      { id: "c2", force: true },
    ]);
  });

  test("スレッドでは、親のチャンネルを API から読み、その年齢制限を使う", async () => {
    const { client, calls } = clientOf({
      t1: channel({ thread: true, nsfw: false, parentId: "p1" }),
      p1: channel({ nsfw: true }),
      t2: channel({ thread: true, nsfw: true, parentId: "p2" }),
      p2: channel({ nsfw: false }),
    });
    expect(await fetchAgeRestricted(client, "t1")).toBe(true);
    expect(await fetchAgeRestricted(client, "t2")).toBe(false);
    expect(calls.map((c) => c.id)).toEqual(["t1", "p1", "t2", "p2"]);
    expect(calls.every((c) => c.force === true)).toBe(true);
  });

  test("チャンネルを読めないときは年齢制限が無いものとして扱う", async () => {
    const { client } = clientOf({ t1: channel({ thread: true, parentId: "gone" }) });
    expect(await fetchAgeRestricted(client, "missing")).toBe(false);
    expect(await fetchAgeRestricted(client, "t1")).toBe(false);
  });
});
