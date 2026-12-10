import assert from "node:assert/strict";
import { test } from "node:test";
import { fillDiff, splitFill } from "./fill.ts";

test("fill names the collection and is not part of the search", () => {
  const { fill, search } = splitFill("?f.freigabe=freigegeben&f.modell=Backpack+Pro+2&fill=abc&limit=5");
  assert.equal(fill, "abc");
  assert.equal(search.toString(), "f.freigabe=freigegeben&f.modell=Backpack+Pro+2");
});

test("a search without fill fills nothing", () => {
  assert.equal(splitFill("tag=omp1007.1").fill, null);
  assert.equal(splitFill("tag=omp1007.1&fill=").fill, null);
});

test("new matches go in, members that stopped matching come out, the rest stays", () => {
  assert.deepEqual(fillDiff(["a", "b", "c"], ["b", "c", "d"]), { add: ["d"], remove: ["a"] });
  assert.deepEqual(fillDiff([], ["x"]), { add: ["x"], remove: [] });
  assert.deepEqual(fillDiff(["x"], []), { add: [], remove: ["x"] });
  assert.deepEqual(fillDiff(["x"], ["x"]), { add: [], remove: [] });
});
