/**
 * 拉全一本书的「想法 / 点评」。独立成纯函数，方便单测不同的分页回包。
 */

export interface ReviewItemLike {
  reviewId?: string;
  review?: {
    reviewId?: string;
    chapterUid?: number;
    range?: string;
    createTime?: number;
    content?: string;
    abstract?: string;
  };
}

export interface ReviewPage<T extends ReviewItemLike = ReviewItemLike> {
  reviews?: T[];
  hasMore?: number;
  synckey?: number;
  totalCount?: number;
}

export interface ReviewsFetchResult<T extends ReviewItemLike> {
  reviews: T[];
  /** 接口给的总数仍大于实际拿到的条数 */
  truncated: boolean;
}

/**
 * - 先按 count=1000 取第一页；
 * - hasMore=1 且游标变化时沿 synckey 继续翻页（最多 40 页）；
 * - 实测接口偶尔 hasMore=0 但 totalCount 更大：按总数再要一次大页兜底；
 * - 按 reviewId 去重。
 */
export async function fetchAllMineReviewPages<T extends ReviewItemLike>(
  request: (synckey: number, count: number) => Promise<ReviewPage<T>>
): Promise<ReviewsFetchResult<T>> {
  const all: T[] = [];
  const seen = new Set<string>();
  const collect = (list: T[]) => {
    for (const item of list) {
      const key = reviewItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(item);
    }
  };

  let totalCount = 0;
  let cursor = 0;
  let page = await request(0, 1000);
  collect(page.reviews ?? []);
  totalCount = Math.max(totalCount, Number(page.totalCount ?? 0));
  let nextCursor = Number(page.synckey ?? 0);
  let guard = 0;
  while (
    page.hasMore === 1 &&
    nextCursor &&
    nextCursor !== cursor &&
    guard < 40
  ) {
    cursor = nextCursor;
    page = await request(cursor, 200);
    collect(page.reviews ?? []);
    totalCount = Math.max(totalCount, Number(page.totalCount ?? 0));
    nextCursor = Number(page.synckey ?? 0);
    guard += 1;
    if (totalCount > 0 && all.length >= totalCount) break;
  }

  // 接口没给 hasMore 但总数说明没拿全：直接按总数再要一次大页
  if (all.length < totalCount) {
    const full = await request(0, Math.min(Math.max(totalCount, 1000), 10000));
    collect(full.reviews ?? []);
    totalCount = Math.max(totalCount, Number(full.totalCount ?? 0));
  }

  return { reviews: all, truncated: totalCount > all.length };
}

export function reviewItemKey(item: ReviewItemLike): string {
  const review = item.review;
  return (
    item.reviewId ||
    review?.reviewId ||
    `${review?.chapterUid ?? ""}:${review?.range ?? ""}:${review?.createTime ?? ""}:${(review?.content ?? review?.abstract ?? "").slice(0, 40)}`
  );
}
