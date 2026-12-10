import { z } from "zod";

/**
 * Sending email through a third party, over its HTTP API: no SMTP client, no
 * SDK. A provider is a name, whether it needs an API key, and one function
 * from a message to a request. Adding one is adding an entry here.
 *
 * Relative imports only: `pnpm test` runs this under plain Node.
 */

export type Message = { to: string; subject: string; text: string; html: string };

export const EMAIL_PROVIDERS = ["resend", "postmark", "sendgrid", "ses", "console"] as const;
export type EmailProvider = (typeof EMAIL_PROVIDERS)[number];

/** How email goes out. Off until someone turns it on, here or with EMAIL_* in the environment. */
export const EmailSettings = z.object({
  enabled: z.boolean(),
  provider: z.enum(EMAIL_PROVIDERS),
  /** `Artbucket <hello@example.com>` or a bare address, on a domain the provider has verified. */
  from: z.string().trim().max(320),
  replyTo: z.email().max(320).nullable(),
  /** Secret: encrypted at rest, never sent back. */
  apiKey: z.string().trim().max(500).nullable(),
});
export type EmailSettings = z.infer<typeof EmailSettings>;

/** "Name <a@b.c>" to its parts; a bare address has no name. */
export function parseAddress(from: string) {
  const m = from.match(/^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, "") || null, email: m[2] } : { name: null, email: from.trim() };
}

/** A request, so it can be tested without sending anything. */
export type Outgoing = { url: string; headers: Record<string, string>; body: unknown } | { log: string };

type Provider = {
  label: string;
  site: string;
  needsKey: boolean;
  /** What the key field asks for, when it is more than one opaque token. */
  keyFormat?: string;
  request: (c: EmailSettings, m: Message) => Outgoing;
  /** Signs a request whose credentials can't simply ride along in a header. */
  sign?: (c: EmailSettings, out: Outgoing, now?: Date) => Promise<Outgoing>;
};

/** Amazon SES takes `region:accessKeyId:secretAccessKey` in the key field. */
export function sesKey(apiKey: string | null) {
  const parts = (apiKey ?? "").split(":");
  if (parts.length !== 3 || parts.some((x) => !x.trim())) return null;
  const [region, accessKeyId, secret] = parts.map((x) => x.trim());
  return /^[a-z]{2}(-[a-z]+)+-\d$/.test(region) ? { region, accessKeyId, secret } : null;
}

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hmac(key: ArrayBuffer | Uint8Array, s: string) {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(s));
}

/** AWS Signature Version 4 over a JSON POST: Web Crypto only, so it runs anywhere. */
export async function sigV4(out: { url: string; headers: Record<string, string>; body: unknown }, key: { region: string; accessKeyId: string; secret: string }, service: string, now = new Date()) {
  const url = new URL(out.url);
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payload = await sha256(JSON.stringify(out.body));
  const signed = { "content-type": out.headers["Content-Type"], host: url.host, "x-amz-date": amzDate };
  const names = Object.keys(signed).join(";");
  const canonical = ["POST", url.pathname, "", ...Object.entries(signed).map(([k, v]) => `${k}:${v}`), "", names, payload].join("\n");
  const scope = `${day}/${key.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256(canonical)].join("\n");
  let k = await hmac(enc.encode(`AWS4${key.secret}`), day);
  for (const part of [key.region, service, "aws4_request"]) k = await hmac(k, part);
  const signature = hex(await hmac(k, toSign));
  return {
    ...out,
    headers: {
      ...out.headers,
      "X-Amz-Date": amzDate,
      "X-Amz-Content-Sha256": payload,
      Authorization: `AWS4-HMAC-SHA256 Credential=${key.accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
    },
  };
}

const json = { "Content-Type": "application/json", Accept: "application/json" };

export const PROVIDERS: Record<EmailProvider, Provider> = {
  resend: {
    label: "Resend",
    site: "https://resend.com",
    needsKey: true,
    request: (c, m) => ({
      url: "https://api.resend.com/emails",
      headers: { ...json, Authorization: `Bearer ${c.apiKey}` },
      body: { from: c.from, to: [m.to], subject: m.subject, html: m.html, text: m.text, ...(c.replyTo && { reply_to: c.replyTo }) },
    }),
  },
  postmark: {
    label: "Postmark",
    site: "https://postmarkapp.com",
    needsKey: true,
    request: (c, m) => ({
      url: "https://api.postmarkapp.com/email",
      headers: { ...json, "X-Postmark-Server-Token": c.apiKey ?? "" },
      body: { From: c.from, To: m.to, Subject: m.subject, HtmlBody: m.html, TextBody: m.text, MessageStream: "outbound", ...(c.replyTo && { ReplyTo: c.replyTo }) },
    }),
  },
  sendgrid: {
    label: "SendGrid",
    site: "https://sendgrid.com",
    needsKey: true,
    request: (c, m) => {
      const from = parseAddress(c.from);
      return {
        url: "https://api.sendgrid.com/v3/mail/send",
        headers: { ...json, Authorization: `Bearer ${c.apiKey}` },
        body: {
          personalizations: [{ to: [{ email: m.to }] }],
          from: { email: from.email, ...(from.name && { name: from.name }) },
          ...(c.replyTo && { reply_to: { email: c.replyTo } }),
          subject: m.subject,
          content: [
            { type: "text/plain", value: m.text },
            { type: "text/html", value: m.html },
          ],
        },
      };
    },
  },
  /** Amazon SES v2 over its HTTP API, signed with an IAM user's access key. */
  ses: {
    label: "Amazon SES",
    site: "https://aws.amazon.com/ses/",
    needsKey: true,
    keyFormat: "region:accessKeyId:secretAccessKey",
    request: (c, m) => {
      const utf8 = (Data: string) => ({ Data, Charset: "UTF-8" });
      return {
        url: `https://email.${sesKey(c.apiKey)?.region ?? "us-east-1"}.amazonaws.com/v2/email/outbound-emails`,
        headers: { ...json },
        body: {
          FromEmailAddress: c.from,
          Destination: { ToAddresses: [m.to] },
          ...(c.replyTo && { ReplyToAddresses: [c.replyTo] }),
          Content: { Simple: { Subject: utf8(m.subject), Body: { Text: utf8(m.text), Html: utf8(m.html) } } },
        },
      };
    },
    sign: async (c, out, now) => {
      const key = sesKey(c.apiKey);
      if (!key || "log" in out) throw new Error("Amazon SES needs region:accessKeyId:secretAccessKey");
      return sigV4(out, key, "ses", now);
    },
  },
  /** Prints the message to the server's log: for trying it out, not for people. */
  console: {
    label: "Server log",
    site: "",
    needsKey: false,
    request: (c, m) => ({ log: `email to ${m.to} from ${c.from}: ${m.subject}\n${m.text}` }),
  },
};

/** Why these settings can't send, or null when they can. */
export function unusable(c: EmailSettings): string | null {
  if (!c.enabled) return "Email is off";
  if (!parseAddress(c.from).email.includes("@")) return "Set a from address";
  if (PROVIDERS[c.provider].needsKey && !c.apiKey) return `${PROVIDERS[c.provider].label} needs an API key`;
  if (c.provider === "ses" && !sesKey(c.apiKey)) return "Amazon SES needs region:accessKeyId:secretAccessKey";
  return null;
}

/** Send one message; throws with the provider's own words when it refuses. */
export async function deliver(c: EmailSettings, m: Message, fetcher: typeof fetch = fetch) {
  const no = unusable(c);
  if (no) throw new Error(no);
  const p = PROVIDERS[c.provider];
  const out = p.sign ? await p.sign(c, p.request(c, m)) : p.request(c, m);
  if ("log" in out) return void console.info(out.log);
  const res = await fetcher(out.url, { method: "POST", headers: out.headers, body: JSON.stringify(out.body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`${PROVIDERS[c.provider].label} refused it (${res.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`);
  }
}
