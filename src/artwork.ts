// 作品情報とページの一覧を、保存を通して取る。

import { TtlCache } from "./cache";
import type { FetchResult, IllustBody, PageBody, Session } from "./pixiv";
import { fetchIllust, fetchPages, pagesMissingImages } from "./pixiv";

// 作品情報は変わりにくいが、削除、非公開、年齢区分の変更に追従できるよう短めにする。
// 変えてから最大でこの時間は、変える前の作品情報で応えうる。既に投げた返信は削除のボタンで消す。
const TTL_MS = 10 * 60 * 1000;
// 1 件は作品情報か 1 作品のページの一覧で、数 KB である。
const MAX_ENTRIES = 1000;

export interface Artwork {
  illust: IllustBody;
  // 複数ページの作品の一覧。1 枚の作品か、一覧を取れなかったときは null。
  pages: PageBody[] | null;
}

export interface ArtworkLoader {
  load(id: string): Promise<Artwork | null>;
}

export interface Fetchers {
  fetchIllust: (id: string, sessions: Session[]) => Promise<FetchResult<IllustBody>>;
  fetchPages: (
    id: string,
    pageCount: number,
    sessions: Session[],
  ) => Promise<FetchResult<PageBody[]>>;
}

const defaultFetchers: Fetchers = { fetchIllust, fetchPages };

// 公開範囲が全体公開でない作品 (restrict が 0 でない) は、Cookie を置いたアカウントだけに見えている作品なので、取れなかったものとして扱い、保存もしない。
// partial (画像の URL が欠けた成功) は、アカウントを入れ替えれば直りうるので、使っても保存しない。
export function createArtworkLoader(
  sessions: Session[],
  fetchers: Fetchers = defaultFetchers,
  now: () => number = Date.now,
): ArtworkLoader {
  const illusts = new TtlCache<IllustBody>(TTL_MS, MAX_ENTRIES, now);
  const pageLists = new TtlCache<PageBody[]>(TTL_MS, MAX_ENTRIES, now);

  async function loadIllust(id: string): Promise<IllustBody | null> {
    const hit = illusts.get(id);
    if (hit !== undefined) return hit;
    const result = await fetchers.fetchIllust(id, sessions);
    if (!result.ok || result.body.restrict !== 0) return null;
    if (result.partial !== true) illusts.set(id, result.body);
    return result.body;
  }

  async function loadPages(id: string, pageCount: number): Promise<PageBody[] | null> {
    const hit = pageLists.get(id);
    // 保存した時の作品のページ数が今と違うことがあるので、保存した一覧にも欠けの確認をかけ、欠けていれば取り直す。
    if (hit !== undefined && pagesMissingImages(hit, pageCount) === 0) return hit;
    const result = await fetchers.fetchPages(id, pageCount, sessions);
    if (!result.ok) return null;
    if (result.partial !== true) pageLists.set(id, result.body);
    return result.body;
  }

  return {
    async load(id) {
      const illust = await loadIllust(id);
      if (illust === null) return null;
      // ページの一覧が取れなくても 1 枚目だけで返信は作れる。
      const pages = illust.pageCount > 1 ? await loadPages(id, illust.pageCount) : null;
      return { illust, pages };
    },
  };
}
