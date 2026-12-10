/**
 * onemate fork: a saved search that keeps a collection filled. A saved
 * search's query may carry `fill={collection}`: the collection then holds
 * exactly what the search finds (lib/core/fills.ts), newly matching assets
 * in, assets that stopped matching out, every five minutes and when the
 * search is saved. `fill` is not a filter: GET /api/v1/assets ignores it.
 *
 * Pure: `pnpm test` runs it under plain Node.
 */

export const FILL = "fill";

/** The collection a saved search fills, if any, and the query it runs without it. */
export function splitFill(query: string): { fill: string | null; search: URLSearchParams } {
  const search = new URLSearchParams(query.replace(/^\?/, ""));
  const fill = search.get(FILL)?.trim() || null;
  search.delete(FILL);
  search.delete("limit");
  search.delete("offset");
  return { fill, search };
}

/** What to add and what to take out, so that `members` becomes `matches`. */
export function fillDiff(members: Iterable<string>, matches: Iterable<string>) {
  const have = new Set(members);
  const want = new Set(matches);
  return { add: [...want].filter((id) => !have.has(id)), remove: [...have].filter((id) => !want.has(id)) };
}
