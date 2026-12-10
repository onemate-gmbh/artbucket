import { eq, like } from "drizzle-orm";
import { db } from "@/lib/db";
import { assets, collectionAssets, savedSearches } from "@/lib/db/schema";
import { hiddenIn, projectById, type Caller } from "@/lib/core/access";
import { assetWhere, parseAssetQuery } from "@/lib/core/assets";
import { setMembers } from "@/lib/core/collections";
import { NONE } from "@/lib/access";
import { FILL, fillDiff, splitFill } from "@/lib/fill";

/**
 * onemate fork (lib/fill.ts): collections kept filled by saved searches.
 * Each saved search with `fill={collection}` makes that collection hold what
 * it finds, as an admin of its project would find it: matches in, the rest
 * out. People can still add to such a collection by hand; the next fill takes
 * out what the search doesn't find. A collection filled by two searches
 * would flip between them: give each its own.
 */

/** Who fills: the server, as an admin of the project, named in history like this. */
async function filler(projectId: string): Promise<Caller | null> {
  const project = await projectById(projectId);
  if (!project) return null;
  return { project, scope: "admin", narrow: NONE, hidden: await hiddenIn(projectId), orgScope: null, actor: "Fill (saved search)", user: null, key: null, ip: null };
}

/** Fill one collection from one saved search's query: what changed. */
export async function fillFrom(projectId: string, query: string) {
  const { fill, search } = splitFill(query);
  if (!fill) return null;
  const caller = await filler(projectId);
  if (!caller) return null;
  const q = await parseAssetQuery(caller, search);
  const [matches, members] = await Promise.all([
    db.select({ id: assets.id }).from(assets).where(assetWhere(caller, q)),
    db.select({ id: collectionAssets.assetId }).from(collectionAssets).where(eq(collectionAssets.collectionId, fill)),
  ]);
  const change = fillDiff(
    members.map((m) => m.id),
    matches.map((m) => m.id),
  );
  if (change.add.length || change.remove.length) await setMembers(caller, fill, change);
  return { collection: fill, added: change.add.length, removed: change.remove.length };
}

/** Every saved search that fills a collection, each on its own: one that fails (a deleted field) is logged and the rest go on. */
export async function runFills() {
  const rows = await db.select().from(savedSearches).where(like(savedSearches.query, `%${FILL}=%`));
  let added = 0;
  let removed = 0;
  for (const r of rows) {
    try {
      const done = await fillFrom(r.projectId, r.query);
      added += done?.added ?? 0;
      removed += done?.removed ?? 0;
    } catch (err) {
      console.warn(`[artbucket] Fill from saved search "${r.name}" stopped:`, err instanceof Error ? err.message : err);
    }
  }
  return { searches: rows.length, added, removed };
}
