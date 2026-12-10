import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSsoJoinScope } from "./sso-join.ts";

test("unset or blank joins at read, as upstream", () => {
  assert.equal(parseSsoJoinScope(undefined), "read");
  assert.equal(parseSsoJoinScope(""), "read");
  assert.equal(parseSsoJoinScope("  "), "read");
});

test("read, propose and write are taken as they are", () => {
  assert.equal(parseSsoJoinScope("read"), "read");
  assert.equal(parseSsoJoinScope("propose"), "propose");
  assert.equal(parseSsoJoinScope(" write "), "write");
});

test("admin, and anything else, is refused", () => {
  assert.throws(() => parseSsoJoinScope("admin"), /SSO_JOIN_SCOPE/);
  assert.throws(() => parseSsoJoinScope("editor"), /SSO_JOIN_SCOPE/);
});
