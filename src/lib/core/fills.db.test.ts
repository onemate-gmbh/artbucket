import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { signUp } from "@/test/db";
import { ingestBytes, parseAssetQuery, searchAssets, updateAsset } from "@/lib/core/assets";
import { createCollection, getCollection, setMembers } from "@/lib/core/collections";
import { createField } from "@/lib/core/fields";
import { runFills } from "@/lib/core/fills";
import { saveSearch } from "@/lib/core/searches";

/** onemate fork: saved searches with `fill` keep collections filled (lib/fill.ts, lib/core/fills.ts). */

const ada = await signUp("Filler");
const ws = ada.caller.project.id;
await createField(ws, { key: "freigabe", label: "Freigabe", type: "select", options: ["intern", "freigegeben", "zurückgezogen"], required: false, position: 0 });
let n = 0;
const upload = async (freigabe: string) => {
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 0, g: ++n * 20, b: 0 } } }).png().toBuffer();
  const { asset } = await ingestBytes(ada.caller, { bytes, mime: "image/png", filename: `bild-${n}.png` });
  return (await updateAsset(ada.caller, asset.id, { fields: { freigabe } }))!;
};

test("a saved search with fill keeps its collection holding what it finds", async () => {
  const a = await upload("freigegeben");
  const b = await upload("intern");
  const { id: katalog } = await createCollection(ada.caller, { name: "Katalog · freigegeben" });
  await setMembers(ada.caller, katalog, { add: [b.id] });
  const saved = await saveSearch(ada.caller, { name: "freigegeben", query: `f.freigabe=freigegeben&fill=${encodeURIComponent("Katalog · freigegeben")}` });
  assert.match(saved.query, new RegExp(`fill=${katalog}`));
  const members = async () => {
    return (await searchAssets(ada.caller, await parseAssetQuery(ada.caller, new URLSearchParams(`collection=${katalog}&limit=200`)))).data.map((x) => x.id).sort();
  };
  // Saved, it fills at once: what matches in, what doesn't out.
  assert.ok((await members()).includes(a.id));
  assert.ok(!(await members()).includes(b.id));

  await updateAsset(ada.caller, b.id, { fields: { freigabe: "freigegeben" } });
  await updateAsset(ada.caller, a.id, { fields: { freigabe: "zurückgezogen" } });
  await runFills();
  assert.ok((await members()).includes(b.id));
  assert.ok(!(await members()).includes(a.id));
  assert.ok((await getCollection(ada.caller, katalog))!.count >= 1);

  await assert.rejects(saveSearch(ada.caller, { name: "loop", query: `collection=${katalog}&fill=${katalog}` }), /can't fill the collection it searches in/);
});
