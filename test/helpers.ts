// 試験で pixiv への取得を置き換える。URL ごとの応答を返し、呼ばれた URL と RequestInit を記録する。

import type { Mock } from "bun:test";
import { afterEach, beforeEach, spyOn } from "bun:test";

import type { IllustBody, PageBody } from "../src/pixiv";
import { parseIllust, parsePages } from "../src/pixiv";
import ugoiraIllust from "./fixtures/illust-900000001.json";
import manyIllust from "./fixtures/illust-900000002.json";
import tallIllust from "./fixtures/illust-900000003.json";
import manyPagesJson from "./fixtures/pages-900000002.json";
import tallPagesJson from "./fixtures/pages-900000003.json";

export const AJAX = "https://www.pixiv.net/ajax/illust";
export const IMG_PATH = "img-master/img/2026/12/08/02/13/07/900000003_p0_master1200.jpg";
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff]);

export type Route = (init?: RequestInit) => Response | Promise<Response>;

export const stub: {
  calls: { url: string; init: RequestInit | undefined }[];
  routes: Record<string, Route>;
} = { calls: [], routes: {} };

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function jpeg(): Response {
  return new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } });
}

export function defaultRoutes(): Record<string, Route> {
  return {
    [`${AJAX}/900000003`]: () => json(tallIllust),
    [`${AJAX}/900000003/pages`]: () => json(tallPagesJson),
    [`${AJAX}/900000001`]: () => json(ugoiraIllust),
    [`${AJAX}/404`]: () =>
      json(
        { error: true, message: "該当作品は削除されたか、存在しない作品IDです。", body: [] },
        404,
      ),
    [`https://i.pximg.net/${IMG_PATH}`]: jpeg,
  };
}

// 呼んだ試験ファイルの各試験の前に取得を置き換え、後で戻す。
export function useFetchStub(): void {
  let spy: Mock<typeof fetch> | undefined;
  beforeEach(() => {
    stub.calls = [];
    stub.routes = defaultRoutes();
    const fake = async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      stub.calls.push({ url, init });
      const route = stub.routes[url];
      return route ? route(init) : new Response("not found", { status: 404 });
    };
    // bun の fetch の型は preconnect を持つので、何もしないものを足す。
    spy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(fake, { preconnect: () => {} }),
    );
  });
  afterEach(() => {
    spy?.mockRestore();
  });
}

export const urls = (): string[] => stub.calls.map((c) => c.url);

export const cookieOf = (i: number): string | null =>
  new Headers(stub.calls[i]?.init?.headers).get("Cookie");

// console.warn に出た行を集める。mockRestore は記録も消すので、戻す前に写しておく。
export function captureWarn(): { lines: () => string[]; restore: () => void } {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let saved: string[] | null = null;
  const read = () => warn.mock.calls.map((args) => args.map(String).join(" "));
  return {
    lines: () => saved ?? read(),
    restore: () => {
      saved = read();
      warn.mockRestore();
    },
  };
}

// fn を動かす間の console.warn の行を返す。
export async function warningsOf(fn: () => Promise<unknown>): Promise<string[]> {
  const log = captureWarn();
  try {
    await fn();
  } finally {
    log.restore();
  }
  return log.lines();
}

function must<T>(value: T | null): T {
  if (value === null) throw new Error("fixture did not parse");
  return value;
}

// 実測の応答 (を合成した見本) を本番と同じ検証に通してから使う。
export const fixtures = {
  tallJson: tallIllust,
  tallPagesJson,
  manyJson: manyIllust,
  ugoiraJson: ugoiraIllust,
  tall: must(parseIllust(tallIllust.body)) satisfies IllustBody,
  many: must(parseIllust(manyIllust.body)) satisfies IllustBody,
  ugoira: must(parseIllust(ugoiraIllust.body)) satisfies IllustBody,
  tallPages: must(parsePages(tallPagesJson.body)) satisfies PageBody[],
  manyPages: must(parsePages(manyPagesJson.body)) satisfies PageBody[],
};
