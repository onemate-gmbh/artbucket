import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { signUp } from "@/test/db";
import { db } from "@/lib/db";
import { grants, ssoProviders } from "@/lib/db/schema";
import { joinAt } from "@/lib/core/email-domains";
import { joinThroughSso } from "@/lib/core/sso";
import { env } from "@/lib/env";

/**
 * onemate fork: the role a single sign-on join lands at (lib/sso-join.ts).
 * Read from the environment as the server starts; run both ways:
 *
 *   pnpm test:db                          (joins at read, as upstream)
 *   SSO_JOIN_SCOPE=write pnpm test:db     (joins at write)
 */
// Accounts first: once the provider holds example.com, a password sign-up there is refused.
const [ada, sam, eve] = [await signUp("Ada"), await signUp("Sam"), await signUp("Eve")];
const org = ada.caller.project.organizationId;
const ws = ada.caller.project.id;
await db.insert(ssoProviders).values({
  id: "sso-test",
  providerId: "sso-test",
  organizationId: org,
  issuer: "https://idp.example.com",
  oidcConfig: "{}",
  domain: "example.com",
  domainVerified: true,
  projectId: ws,
});
const held = (userId: string) =>
  db.select({ scope: grants.scope, resource: grants.resource, projectId: grants.projectId }).from(grants).where(and(eq(grants.userId, userId), eq(grants.organizationId, org)));

test("someone single sign-on lets in lands on the landing project at SSO_JOIN_SCOPE, never on the organization", async () => {
  await joinThroughSso(sam.user, "sso-test");
  assert.deepEqual(await held(sam.user.id), [{ scope: env.SSO_JOIN_SCOPE, resource: "project", projectId: ws }]);
  // A second sign-in changes nothing.
  await joinThroughSso(sam.user, "sso-test");
  assert.equal((await held(sam.user.id)).length, 1);
});

test("someone with a grant there already keeps it as an admin placed it", async () => {
  const before = await held(ada.user.id);
  await joinThroughSso(ada.user, "sso-test");
  assert.deepEqual(await held(ada.user.id), before);
});

test("joining by email domain stays at read", async () => {
  assert.equal(await joinAt(eve.user.id, org, ws), ws);
  assert.deepEqual(await held(eve.user.id), [{ scope: "read", resource: "project", projectId: ws }]);
});
