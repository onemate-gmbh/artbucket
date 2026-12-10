import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { request, signUp } from "@/test/db";
import { ingestBytes, shareGate, updateAsset } from "@/lib/core/assets";
import { createCollection, setMembers } from "@/lib/core/collections";
import { createField } from "@/lib/core/fields";
import { createShare, viewShare } from "@/lib/core/shares";
import { byLink, pagePath } from "@/lib/core/signing";
import { flushTraffic } from "@/lib/core/usage";
import { GET as file } from "@/app/a/[id]/[[...transform]]/route";

/**
 * onemate fork: share links serve only released assets (lib/release.ts). The gate
 * is read from the environment as the server starts:
 *
 *   SHARE_RELEASE_FIELD=freigabe SHARE_RELEASE_VALUES=freigegeben pnpm test:db
 */
const skip = !shareGate && "run with SHARE_RELEASE_FIELD=freigabe SHARE_RELEASE_VALUES=freigegeben";

const ada = skip ? null! : await signUp("Freya");
const ws = ada?.caller.project.id;
let n = 0;
const upload = async (freigabe?: string) => {
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: ++n * 20, g: 0, b: 0 } } }).png().toBuffer();
  const { asset } = await ingestBytes(ada.caller, { bytes, mime: "image/png", filename: `bild-${n}.png` });
  return freigabe ? (await updateAsset(ada.caller, asset.id, { fields: { freigabe } }))! : asset;
};
const anonymous = async (url: string) => {
  const u = new URL(url);
  const id = u.pathname.split("/")[2];
  const res = await file(request({}, u.pathname + u.search), { params: Promise.resolve({ id, transform: undefined }) });
  await res.arrayBuffer();
  return res.status;
};

test("a share link serves released assets only, and a URL it handed out stops once the asset is pulled back", { skip }, async () => {
  await createField(ws, { key: "freigabe", label: "Freigabe", type: "select", options: ["intern", "freigegeben", "zurückgezogen"], required: false, position: 0 });
  const out = await upload("freigegeben");
  const inside = await upload("intern");
  const pulled = await upload("zurückgezogen");
  const unset = await upload();
  const { id: col } = await createCollection(ada.caller, { name: "Katalog" });
  await setMembers(ada.caller, col, { add: [out.id, inside.id, pulled.id, unset.id] });
  const link = await createShare(ada.caller, { kind: "view", collection: col });
  const token = link.url.split("/s/")[1];

  const shown = await viewShare(token, null);
  assert.deepEqual(
    shown.data.map((a) => a.id),
    [out.id],
  );
  assert.equal(shown.total, 1);
  assert.equal(await anonymous(shown.data[0].url), 200);

  // Signed by the link for one it doesn't show: refused all the same.
  assert.equal(await anonymous(`http://localhost:3000${pagePath(inside.id, "", null, byLink(link.id))}`), 404);

  // Pulled back after the link handed it out: its URL stops at once.
  await updateAsset(ada.caller, out.id, { fields: { freigabe: "zurückgezogen" } });
  assert.equal(await anonymous(shown.data[0].url), 404);
  assert.equal((await viewShare(token, null)).total, 0);

  // A member still gets it.
  const res = await file(request({ cookie: ada.cookie }, `/a/${out.id}`), { params: Promise.resolve({ id: out.id, transform: undefined }) });
  await res.arrayBuffer();
  assert.equal(res.status, 200);

  // A value inherited from a collection counts, the asset's own wins.
  const { id: released } = await createCollection(ada.caller, { name: "Freigegeben", fields: { freigabe: "freigegeben" } });
  await setMembers(ada.caller, released, { add: [unset.id, inside.id] });
  assert.deepEqual(
    (await viewShare(token, null)).data.map((a) => a.id),
    [unset.id],
  );
  await flushTraffic();
});
