import { expect, test } from "bun:test";

import packageJson from "../package.json";

const root = `${import.meta.dir}/..`;

// 試験は mise.toml の bun、本番は Dockerfile のイメージの bun で動き、型検査は @types/bun に従う。
// ずれると、試験や型検査を通ったコードが本番の bun で動かないことがある。
test("bun のバージョンが mise.toml、Dockerfile のイメージ、@types/bun で揃っている", async () => {
  const mise = Bun.TOML.parse(await Bun.file(`${root}/mise.toml`).text()) as {
    tools: { bun: string };
  };
  const version = mise.tools.bun;
  // "1.4" や "latest" のような指定は、ファイルを変えなくても実際のバージョンが動く。
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);

  const dockerfile = await Bun.file(`${root}/Dockerfile`).text();
  const images = [...dockerfile.matchAll(/^FROM\s+(\S+)/gim)].map(([, image]) =>
    image?.replace(/@sha256:[0-9a-f]{64}$/, ""),
  );
  expect(images).toEqual([`oven/bun:${version}-slim`, `oven/bun:${version}-distroless`]);

  // bun.lock ではなく package.json を見る。範囲指定に戻ると、Renovate が @types/bun だけを最新に固定する PR を作る。
  expect(packageJson.devDependencies["@types/bun"]).toBe(version);
});
