import { z } from "zod";
import { trustedProxies } from "@/lib/client-ip";
import { EMAIL_PROVIDERS } from "@/lib/email";
import { limitsFromEnv, organizationsFromEnv } from "@/lib/limits";
import { parseAnonymous } from "@/lib/scopes";
import { parseSsoJoinScope } from "@/lib/sso-join";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  /**
   * Seconds any one query may run before Postgres cancels it (lib/db), so a
   * slow one gives its connection back. Migrations and the sweep's long work
   * aren't bound by it. 0 sends no limit: for a pooler that refuses startup
   * parameters (PgBouncer), set statement_timeout on the role instead.
   */
  DATABASE_STATEMENT_TIMEOUT: z.coerce.number().int().nonnegative().default(15),
  S3_ENDPOINT: z.string().url(),
  /**
   * Where browsers reach storage, when that isn't where the server does:
   * in Docker Compose the app talks to http://s3:9000, a browser to a public
   * URL. Browser uploads are signed for this one. Unset: S3_ENDPOINT.
   */
  S3_PUBLIC_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: z
    .string()
    .default("true")
    .transform((v) => v === "true"),
  APP_URL: z.string().url().default("http://localhost:3000"),
  /**
   * Where the server reaches its own API while rendering a page. Unset:
   * APP_URL. Set it when the server can't reach its public address from
   * inside (a container behind a proxy): http://localhost:3000.
   */
  INTERNAL_URL: z.string().url().optional(),
  /**
   * A Chromium the server may run headless, to draw brand pages as pictures
   * (preview_page): /usr/bin/chromium-browser in the Docker image. Unset:
   * the machine's Google Chrome, or none, and previews say so.
   */
  CHROMIUM_PATH: z.string().min(1).optional(),
  /**
   * The host name an organization's own domain should CNAME to, shown beside
   * its TXT record: this server's, or a hosting provider's (Cloudflare for
   * SaaS's fallback origin). Unset: "point it at this server".
   */
  DOMAIN_TARGET: z.string().regex(/^[a-z0-9.-]+$/i, "A host name, e.g. domains.example.com").optional(),
  /**
   * Where an organization's admins manage the plan behind its limits: a
   * "Manage plan" link in Settings, Usage, and named when a limit refuses
   * something. Unset: limits are simply set by whoever runs this server.
   */
  BILLING_URL: z.string().url().optional(),
  /**
   * Where a brand gets kept in a Git repository too (brand as code): the page
   * of this server's Git integration that connects one, {brand} standing for
   * the brand's slug, and left empty to bring a new brand in from a
   * repository. New brand, the brand's setup and the builder link there.
   * Unset: no links; the API and the CLI still sync a brand with its files.
   */
  GIT_CONNECT_URL: z.string().url().optional(),
  FIX_ISSUE_URL: z.string().url().optional(),
  /**
   * Where a built site gets connected to a repository by this server's build
   * integration, {site} standing for the site's address: it builds the site
   * on each push and previews pull requests (PRD part 2, SITE-14). A built
   * site's Deployments link there. Unset: sites are pushed (`site push`, a
   * zip, a deploy hook) as they are everywhere.
   */
  SITE_BUILD_URL: z.string().url().optional(),
  /**
   * Shared with an edge in front of the server (a CDN Worker) that serves
   * public builds from storage itself: it asks GET /api/v1/sites/edge?host=
   * with it in X-Edge-Secret. Unset: that endpoint answers 404, and every
   * build is served through the server.
   */
  EDGE_SECRET: z.string().min(32).optional(),
  /**
   * An assistant this server offers beside the app: the address of its
   * endpoints, on the app's origin, which answer questions about the library
   * (through the API or MCP, as the person). The app draws it in a panel, by
   * an Ask button (components/assistant.tsx says what it calls). Unset: no
   * button.
   */
  ASSISTANT_URL: z.string().url().optional(),
  /**
   * A brand book importer this server offers: the address of its endpoints,
   * on the app's origin, which turn a brand's guidelines (a PDF) into a draft
   * brand, through the API as the person. New brand offers it as a fourth way
   * to start, and draws it (components/brand-import.tsx says what it calls).
   * Unset: no such choice.
   */
  BRAND_IMPORT_URL: z.string().url().optional(),
  /**
   * The server's own features, beside the core's (lib/features.ts): a JSON or
   * YAML file listing each with what it is, where it is switched (the
   * organization, each project, or both), the key and fields it needs, the
   * hook told when it is turned on or off, and its page. Admins turn them on
   * in Settings, Features. Unset: the core's own only.
   */
  FEATURES_FILE: z.string().min(1).optional(),
  /**
   * The same, the file's text itself (JSON or YAML): for a host whose
   * settings are variables (a fly.toml's [env], Render, Kubernetes) rather
   * than files. One of FEATURES and FEATURES_FILE, not both.
   */
  FEATURES: z.string().min(1).optional(),
  /**
   * A domain whose subdomains are portals: {slug}.PORTAL_DOMAIN serves that
   * portal, with no claim or TXT record, beside /p/{slug}. It takes a wildcard
   * DNS record and certificate. Unset: portals answer at /p/{slug} only.
   */
  PORTAL_DOMAIN: z
    .string()
    .regex(/^[a-z0-9.-]+$/i, "A domain, e.g. portals.example.com")
    .transform((v) => v.toLowerCase().replace(/\.$/, ""))
    .optional(),
  /**
   * A domain of their own for built sites (lib/core/sites.ts): {slug}.BUILD_DOMAIN
   * serves a site's builds, {name}--{slug}.BUILD_DOMAIN its previews, and
   * PORTAL_DOMAIN keeps the portals' own pages. A build runs its owner's
   * JavaScript: on another registrable domain it can't set cookies the
   * portals read. It takes a wildcard DNS record and certificate. Unset:
   * builds answer at {slug}.PORTAL_DOMAIN.
   */
  BUILD_DOMAIN: z
    .string()
    .regex(/^[a-z0-9.-]+$/i, "A domain, e.g. sites.example.com")
    .transform((v) => v.toLowerCase().replace(/\.$/, ""))
    .optional(),
  /**
   * Where BrandHub answers (lib/core/hub.ts): every published brand,
   * private to its project or public, for people and agents. A host of its
   * own (https://hub.artbucket.io) is served by src/proxy.ts and shows public
   * brands; the app's own /hub shows them too, and private ones to people
   * signed in. On APP_URL's host, it is /hub (http://localhost:3000/hub).
   * Unset: no hub.
   */
  HUB_URL: z
    .string()
    .url()
    .transform((v) => v.replace(/\/+$/, ""))
    .optional(),
  /**
   * The start of the session cookie's name (better-auth's cookiePrefix). Set
   * it when another install shares a parent domain whose cookie reaches this
   * one (staging.example.com beside app.example.com with a hub): two cookies
   * of one name, and the other's would win. Unset: better-auth.
   */
  COOKIE_PREFIX: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  /**
   * onemate fork (lib/release.ts): the custom field that decides what share
   * links and portals may hand out, and its values that may (comma-separated).
   * Unset: everything deliverable may, as upstream.
   */
  SHARE_RELEASE_FIELD: z.string().optional(),
  SHARE_RELEASE_VALUES: z.string().optional(),
  /**
   * onemate fork (lib/sso-join.ts): the role on the landing project of someone
   * the organization's single sign-on lets in for the first time: read,
   * propose or write, never admin. Unset: read, as upstream.
   */
  SSO_JOIN_SCOPE: z.string().optional().transform((v, ctx) => {
    try {
      return parseSsoJoinScope(v);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  }),
  /**
   * onemate fork: a sign-in button that goes straight to the organization's
   * own provider (single sign-on) of this email domain, without the address
   * typed first. It takes the place of the server's OIDC button, which makes
   * accounts outside every organization. The provider still vouches for its
   * own domain only. Unset: no button, as upstream.
   */
  SSO_BUTTON_DOMAIN: z.string().trim().toLowerCase().optional(),
  SSO_BUTTON_NAME: z.string().trim().optional(),
  /**
   * What a request without an API key or a session may do, once the first
   * account exists (before, nothing works). Unset: nothing. See lib/scopes.ts.
   */
  ANONYMOUS_SCOPE: z.string().optional().transform((v, ctx) => {
    try {
      return parseAnonymous(v);
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  }),
  /** Signs sessions. Required in production; `openssl rand -base64 32`. */
  BETTER_AUTH_SECRET: z
    .string()
    .min(32)
    .optional()
    .refine((v) => !!v || process.env.NODE_ENV !== "production", "Set BETTER_AUTH_SECRET in production")
    .transform((v) => v ?? "artbucket-development-secret-not-for-production"),
  /**
   * Who may make an account: `invite` (the default) takes an invitation,
   * `open` lets anyone in, each with an organization of their own.
   */
  SIGNUP: z.enum(["invite", "open"]).default("invite"),
  /**
   * Asked for by the first account on a fresh server, which is the admin of
   * everything: whoever reaches the sign-up page first can't take it without
   * this. Unset, they can, and the log says so at start until someone has.
   */
  SETUP_TOKEN: z.string().min(1).optional(),
  /**
   * The reverse proxies in front, whose X-Forwarded-For entries the server
   * believes (lib/client-ip.ts): addresses and ranges, comma-separated, or
   * `private` for every private range. The client is the last entry that
   * isn't one of them. Unset: the header is ignored, as a server reached
   * directly must, and every client shares one rate limit.
   */
  TRUSTED_PROXIES: z.string().optional().transform((v, ctx) => {
    try {
      return trustedProxies(v) ?? undefined;
    } catch (e) {
      ctx.addIssue({ code: "custom", message: (e as Error).message });
      return z.NEVER;
    }
  }),
  /** /api requests per minute per client (lib/rate.ts); 0 turns the limit off. */
  RATE_LIMIT: z.coerce.number().int().nonnegative().default(1200),
  /** Single sign-on with any OpenID Connect provider: all three, or none. */
  OIDC_ISSUER: z.string().url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  /** The sign-in button's label: "Sign in with {OIDC_NAME}". */
  OIDC_NAME: z.string().default("SSO"),
  /**
   * "Continue with Google": a Google Cloud OAuth client, both or neither.
   * Google vouches for the address, not for a place here: sign-up stays
   * closed to it as to a password (SIGNUP).
   */
  GOOGLE_CLIENT_ID: z.string().regex(/^[\w-]+\.apps\.googleusercontent\.com$/, "A Google client ID: 1234-abc.apps.googleusercontent.com").optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * A check on making an account with a password and on sending its email
   * code, against scripted sign-ups where SIGNUP=open (lib/auth.ts captchaAt).
   * TURNSTILE_*: a Cloudflare Turnstile widget's site key and secret key, both
   * or neither, for APP_URL's host; any other host (an organization's own
   * domain for the app) takes a proof of work instead (lib/pow.ts), as every
   * host does with SIGNUP_CAPTCHA=pow alone. Unset: no check.
   */
  SIGNUP_CAPTCHA: z.enum(["pow"]).optional(),
  TURNSTILE_SITE_KEY: z.string().min(1).optional(),
  TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
  /**
   * The server's email, for every organization that doesn't set its own in
   * Settings (lib/settings.ts). Unset: no email until an organization turns
   * it on.
   */
  EMAIL_PROVIDER: z.enum(EMAIL_PROVIDERS).optional(),
  EMAIL_FROM: z.string().optional(),
  EMAIL_REPLY_TO: z.email().optional(),
  EMAIL_API_KEY: z.string().optional(),
  /** Where a build held for review (LIMIT_SITE_REVIEW, lib/core/sites.ts) is reported, through the server's email. */
  SITE_REVIEW_EMAIL: z.email().optional(),
  /** The operator's terms and privacy policy: wherever an account is made, it says that going on agrees to them. The privacy policy is linked from portals, share links and BrandHub too. */
  TERMS_URL: z.url().optional(),
  PRIVACY_URL: z.url().optional(),
}).refine(
  (e) => [e.OIDC_ISSUER, e.OIDC_CLIENT_ID, e.OIDC_CLIENT_SECRET].filter(Boolean).length % 3 === 0,
  "Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET together, or none of them",
).refine((e) => !e.GOOGLE_CLIENT_ID === !e.GOOGLE_CLIENT_SECRET, "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET together, or neither")
  .refine((e) => !e.TURNSTILE_SITE_KEY === !e.TURNSTILE_SECRET_KEY, "Set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY together, or neither");

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  throw new Error(
    `Invalid environment. Copy .env.example to .env and fill it in.\n${z.prettifyError(parsed.error)}`,
  );
}

// LIMIT_* is read per organization (lib/settings.ts); a typo there should stop the server now, not every upload later.
try {
  limitsFromEnv(process.env);
  organizationsFromEnv(process.env);
} catch (e) {
  throw new Error(`Invalid LIMIT_* in the environment.\n${e instanceof z.ZodError ? z.prettifyError(e) : e}`);
}

export const env = parsed.data;
