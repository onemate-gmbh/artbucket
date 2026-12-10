import assert from "node:assert/strict";
import { test } from "node:test";
import { render } from "./branding.ts";
import { deliver, parseAddress, PROVIDERS, sesKey, sigV4, unusable, type EmailSettings } from "./email.ts";

const base: EmailSettings = { enabled: true, provider: "resend", from: "Artbucket <hi@brand.test>", replyTo: null, apiKey: "key" };
const msg = render(
  { to: "sam@x.test", subject: "Hi", lines: ["Line <one>"], action: { label: "Open", url: "https://a.test/x?y=1&z=2" } },
  { name: "Artbucket", accent: null, logo: null, emailFooter: null },
);

test("addresses with and without a name", () => {
  assert.deepEqual(parseAddress("Artbucket <hi@brand.test>"), { name: "Artbucket", email: "hi@brand.test" });
  assert.deepEqual(parseAddress("hi@brand.test"), { name: null, email: "hi@brand.test" });
});

test("settings that can't send say why", () => {
  assert.equal(unusable({ ...base, enabled: false }), "Email is off");
  assert.equal(unusable({ ...base, apiKey: null }), "Resend needs an API key");
  assert.equal(unusable({ ...base, from: "nobody" }), "Set a from address");
  assert.equal(unusable({ ...base, provider: "console", apiKey: null }), null);
  assert.equal(unusable(base), null);
});

test("each provider gets its own request shape", () => {
  const resend = PROVIDERS.resend.request(base, msg);
  assert.ok("url" in resend && resend.url === "https://api.resend.com/emails");
  assert.ok("headers" in resend && resend.headers.Authorization === "Bearer key");
  const pm = PROVIDERS.postmark.request(base, msg);
  assert.ok("headers" in pm && pm.headers["X-Postmark-Server-Token"] === "key");
  const sg = PROVIDERS.sendgrid.request(base, msg);
  assert.ok("body" in sg);
  assert.deepEqual((sg.body as { from: unknown }).from, { email: "hi@brand.test", name: "Artbucket" });
});

test("the html escapes what it is given; the text keeps the link", () => {
  assert.match(msg.html, /Line &#60;one&#62;/);
  assert.match(msg.html, /y=1&#38;z=2/);
  assert.match(msg.text, /Open: https:\/\/a\.test\/x\?y=1&z=2/);
});

test("deliver refuses unusable settings and reports a provider's refusal", async () => {
  await assert.rejects(deliver({ ...base, enabled: false }, msg), /off/);
  const refusing = (async () => new Response("domain not verified", { status: 403 })) as typeof fetch;
  await assert.rejects(deliver(base, msg, refusing), /Resend refused it \(403\): domain not verified/);
  let sent: RequestInit | undefined;
  const ok = (async (_u: unknown, init?: RequestInit) => ((sent = init), new Response("{}"))) as typeof fetch;
  await deliver(base, msg, ok);
  assert.equal(JSON.parse(String(sent?.body)).to[0], "sam@x.test");
});

test("amazon ses: key format, request shape, and a signature botocore agrees with", async () => {
  const ses: EmailSettings = { ...base, provider: "ses", apiKey: "eu-north-1:AKIDEXAMPLE:wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
  assert.deepEqual(sesKey(ses.apiKey), { region: "eu-north-1", accessKeyId: "AKIDEXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" });
  assert.equal(sesKey("AKIDEXAMPLE:secret"), null);
  assert.equal(unusable({ ...ses, apiKey: "nope" }), "Amazon SES needs region:accessKeyId:secretAccessKey");
  assert.equal(unusable(ses), null);
  const out = PROVIDERS.ses.request(ses, msg);
  assert.ok("url" in out && out.url === "https://email.eu-north-1.amazonaws.com/v2/email/outbound-emails");
  assert.deepEqual((out.body as { Destination: unknown }).Destination, { ToAddresses: ["sam@x.test"] });
  // Same request signed by botocore 1.40 (SigV4Auth) at the same moment.
  const signed = await sigV4(
    { url: out.url, headers: { "Content-Type": "application/json", Accept: "application/json" }, body: { a: "ü" } },
    sesKey(ses.apiKey)!,
    "ses",
    new Date("2026-12-10T09:10:28Z"),
  );
  assert.match(signed.headers.Authorization, /SignedHeaders=content-type;host;x-amz-date, Signature=88f1f2cc1a9a35ff5bba6c4145a680d5e78e46b946addd852a32d7d1b1a01e2c$/);
  let sent: RequestInit | undefined;
  const ok = (async (_u: unknown, init?: RequestInit) => ((sent = init), new Response("{}"))) as typeof fetch;
  await deliver(ses, msg, ok);
  assert.match(String((sent?.headers as Record<string, string>).Authorization), /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
});
