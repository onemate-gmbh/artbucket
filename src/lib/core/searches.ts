import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { savedSearches } from "@/lib/db/schema";
import type { Caller } from "@/lib/core/access";
import { collectionId, parseAssetQuery } from "@/lib/core/assets";
import { getCollection } from "@/lib/core/collections";
import { AssetError } from "@/lib/core/errors";
import { fillFrom } from "@/lib/core/fills";
import { can } from "@/lib/permissions";
import { FILL, splitFill } from "@/lib/fill";

/** Paging is where you are in the results, not what you searched for. */
const NOT_SAVED = new Set(["limit", "offset"]);

export async function listSearches(ws: string) {
  return db
    .select({ id: savedSearches.id, name: savedSearches.name, query: savedSearches.query, createdAt: savedSearches.createdAt })
    .from(savedSearches)
    .where(eq(savedSearches.projectId, ws))
    .orderBy(asc(savedSearches.name));
}

/**
 * Save a query string for /api/v1/assets. It is parsed first, so a search that
 * saves is a search that runs; stored with its parameters sorted, so the same
 * search written two ways reads the same.
 *
 * With `fill={collection}` (onemate fork, lib/fill.ts) it also keeps that
 * collection holding what it finds (lib/core/fills.ts).
 *
 * A saved search can still go stale: a field it filters on can be deleted
 * later. Running it then returns the same 422 as any bad query.
 */
export async function saveSearch(caller: Caller, input: { name: string; query: string }) {
  const params = new URLSearchParams(input.query.replace(/^\?/, ""));
  for (const k of NOT_SAVED) params.delete(k);
  // onemate fork (lib/fill.ts): `fill` names a collection this search keeps filled, by id or name, stored as its id.
  const { fill, search } = splitFill(params.toString());
  const q = await parseAssetQuery(caller, search);
  if (fill) {
    const id = await collectionId(caller, fill);
    const c = await getCollection(caller, id);
    if (!c || !can(caller, "collection.edit", c)) throw new AssetError("forbidden", `Filling ${c?.name ?? fill} takes write on it`);
    if (q.collection === id) throw new AssetError("invalid", "A search can't fill the collection it searches in");
    params.set(FILL, id);
  }
  params.sort();
  const [row] = await db
    .insert(savedSearches)
    .values({ projectId: caller.project.id, name: input.name, query: params.toString() })
    .returning({ id: savedSearches.id, name: savedSearches.name, query: savedSearches.query, createdAt: savedSearches.createdAt });
  // Filled now, not five minutes on: whoever saved it sees the collection as it will be.
  if (fill) await fillFrom(caller.project.id, row.query);
  return row;
}

export async function deleteSearch(ws: string, id: string) {
  const gone = await db
    .delete(savedSearches)
    .where(and(eq(savedSearches.id, id), eq(savedSearches.projectId, ws)))
    .returning();
  return gone.length > 0;
}
