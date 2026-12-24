// 作品情報とページの一覧を、保存を通して取る。

import { monotonicNow, TtlCache } from "./cache";
import type { FetchResult, IllustBody, PageBody, Session } from "./pixiv";
import { fetchIllust, fetchPages } from "./pixiv";

// 作品情報は変わりにくいが、削除、非公開、年齢区分の変更に追従できるよう短めにする。
// 変えてから最大でこの時間は、変える前の作品情報で応えうる。既に投げた返信は削除のボタンで消す。
const TTL_MS = 10 * 60 * 1000;
// 1 件は 1 作品の作品情報とページの一覧で、数 KB である。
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
// 作品情報とページの一覧は、同じときに取ったものを組にして保存する。作品情報だけを保存すると、後から取ったページの一覧
// (作者が年齢区分を変えて差し替えた画像) を、保存した古い年齢区分で出しうるため。
// 組のどちらかが partial (画像の URL が欠けた成功) か、ページの一覧を取れなかったときは、取り直せば直りうるので、使っても保存しない。
export function createArtworkLoader(
  sessions: Session[],
  fetchers: Fetchers = defaultFetchers,
  now: () => number = monotonicNow,
): ArtworkLoader {
  const artworks = new TtlCache<Artwork>(TTL_MS, MAX_ENTRIES, now);
  // 同じ作品を並行して求められたら、取得中のものを共有する。別々に取ると、先に始めた取得が後から終わり、その間に
  // 保存された新しい年齢区分を古い値で上書きして、期限も新しく始めうるため。
  const inflight = new Map<string, Promise<Artwork | null>>();

  async function fetchArtwork(id: string): Promise<Artwork | null> {
    const illust = await fetchers.fetchIllust(id, sessions);
    if (!illust.ok || illust.body.restrict !== 0) return null;
    let complete = illust.partial !== true;
    let pages: PageBody[] | null = null;
    // ページの一覧が取れなくても 1 枚目だけで返信は作れる。
    if (illust.body.pageCount > 1) {
      const result = await fetchers.fetchPages(id, illust.body.pageCount, sessions);
      if (result.ok) pages = result.body;
      complete &&= result.ok && result.partial !== true;
    }
    const artwork = { illust: illust.body, pages };
    if (complete) artworks.set(id, artwork);
    return artwork;
  }

  return {
    async load(id) {
      const hit = artworks.get(id);
      if (hit !== undefined) return hit;
      const running = inflight.get(id);
      if (running !== undefined) return running;
      const fetching = fetchArtwork(id).finally(() => inflight.delete(id));
      inflight.set(id, fetching);
      return fetching;
    },
  };
}
