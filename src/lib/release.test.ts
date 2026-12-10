import assert from "node:assert/strict";
import { test } from "node:test";
import { released, releaseGate, releaseReason } from "./release.ts";

const gate = releaseGate("freigabe", "freigegeben");

test("no field set: the gate is off and everything passes", () => {
  assert.equal(releaseGate(undefined, "freigegeben"), null);
  assert.equal(releaseGate("  ", "freigegeben"), null);
  assert.equal(released({ fields: { freigabe: "intern" } }, null), true);
});

test("only the listed values leave; intern, zurückgezogen and nothing stay inside", () => {
  assert.equal(released({ fields: { freigabe: "freigegeben" } }, gate), true);
  assert.equal(released({ fields: { freigabe: "intern" } }, gate), false);
  assert.equal(released({ fields: { freigabe: "zurückgezogen" } }, gate), false);
  assert.equal(released({ fields: {} }, gate), false);
  assert.equal(released({}, gate), false);
});

test("own value wins over inherited, as search reads it", () => {
  assert.equal(released({ inherited: { freigabe: "freigegeben" }, fields: {} }, gate), true);
  assert.equal(released({ inherited: { freigabe: "freigegeben" }, fields: { freigabe: "zurückgezogen" } }, gate), false);
  assert.equal(released({ inherited: { freigabe: "intern" }, fields: { freigabe: "freigegeben" } }, gate), true);
});

test("values are a trimmed list; a field without values lets nothing out", () => {
  assert.deepEqual(releaseGate("freigabe", " freigegeben , extern ")?.values, ["freigegeben", "extern"]);
  assert.equal(released({ fields: { freigabe: "extern" } }, releaseGate("freigabe", "freigegeben,extern")), true);
  assert.equal(released({ fields: { freigabe: "freigegeben" } }, releaseGate("freigabe", "")), false);
});

test("the use check: unreleased is inside only, released goes anywhere", () => {
  assert.equal(releaseReason({ fields: { freigabe: "freigegeben" } }, gate, "paid-social"), null);
  assert.equal(releaseReason({ fields: { freigabe: "intern" } }, gate, "intern"), null);
  assert.equal(releaseReason({ fields: { freigabe: "intern" } }, gate, "Internal"), null);
  const out = releaseReason({ fields: { freigabe: "intern" } }, gate, "web");
  assert.equal(out?.code, "not_released");
  assert.equal(out?.blocking, true);
  assert.match(out!.message, /freigabe: intern/);
  const none = releaseReason({ inherited: { freigabe: "zurückgezogen" } }, gate, undefined);
  assert.equal(none?.blocking, false);
  assert.match(releaseReason({}, gate, "web")!.message, /not set/);
  assert.equal(releaseReason({ fields: { freigabe: "intern" } }, null, "web"), null);
});
