import { NextResponse, type NextRequest } from "next/server";
import { answersFramed, ENTER_PATH, FRAMED_HEADER, servesBuild } from "@/lib/sites";
import { ipOf } from "@/lib/client-ip";
import { hostTarget, portalHome } from "@/lib/core/domains";
import { suspendedAt } from "@/lib/core/suspension";
import { portalRedirect, underDomain } from "@/lib/portal";
import { limiter } from "@/lib/rate";
import { suspendable, unavailable } from "@/lib/suspension";

/**
 * In front of every request: a rate limit on /api, the headers that depend
 * on how the server is configured, which next.config.ts can't know at build
 * time (one image runs anywhere), and brand portals on their own domains. The
 * static headers are in next.config.ts.
 *
 * Reads process.env itself rather than lib/env.ts: this runs on every
 * request, and needs three strings.
 */

const RATE = Number(process.env.RATE_LIMIT ?? 1200);
const api = limiter(RATE, 60_000);

const origin = (url: string | undefined) => {
  try {
    return url ? new URL(url).origin : "";
  } catch {
    return "";
  }
};
const https = process.env.APP_URL?.startsWith("https:");
const app = origin(process.env.APP_URL);
/** Where builds answer (BUILD_DOMAIN, else PORTAL_DOMAIN): the Components page frames a Storybook's stories from there. */
const buildHosts = (() => {
  const domain = process.env.BUILD_DOMAIN ?? process.env.PORTAL_DOMAIN;
  const at = app && domain ? new URL(app) : null;
  return at ? `${at.protocol}//*.${domain}${at.port ? `:${at.port}` : ""}` : "";
})();
const appHost = (() => {
  try {
    return new URL(process.env.APP_URL ?? "http://localhost:3000").host;
  } catch {
    return "";
  }
})();
/** BrandHub's host, when it has one of its own; on APP_URL's host it is only a path (app/hub). */
const hubHost = (() => {
  try {
    const h = process.env.HUB_URL ? new URL(process.env.HUB_URL).host : "";
    return h === appHost ? "" : h;
  } catch {
    return "";
  }
})();
const portalDomain = process.env.PORTAL_DOMAIN?.toLowerCase().replace(/\.$/, "");
const buildDomain = process.env.BUILD_DOMAIN?.toLowerCase().replace(/\.$/, "");
const s3 = origin(process.env.S3_PUBLIC_ENDPOINT || process.env.S3_ENDPOINT);
// Virtual-hosted buckets live at {bucket}.{host}: that is where a presigned PUT goes.
const bucket = s3 && process.env.S3_FORCE_PATH_STYLE === "false" ? s3.replace("://", `://${process.env.S3_BUCKET}.`) : "";

/** Cloudflare Turnstile's script and frame, on sign-up (lib/auth.ts), when TURNSTILE_* is set. */
const turnstile = process.env.TURNSTILE_SITE_KEY ? " https://challenges.cloudflare.com" : "";

/**
 * Scripts: only those carrying this response's nonce, and what they load
 * ('strict-dynamic'). Next puts the nonce on its own scripts when it sees it
 * here (every page is rendered per request anyway: the root layout reads the
 * brand), and app/layout.tsx hands it to next-themes. So text that got into a
 * page some other way runs nothing. The Lottie player's WebAssembly, fetched
 * from jsDelivr (components/media.tsx). Frames: the Figma and Google embeds
 * (lib/preview.ts), and an embed section's hosts (lib/pages.ts EMBED_HOSTS).
 * Turnstile's script and frame when it is on. Connections: browser uploads
 * go straight to storage. Fonts: this server's own, but for the previews of
 * Google Fonts a person picks from in the app (`picking`, the library and a
 * brand's screens): pages a portal or BrandHub visitor sees load from nowhere else.
 */
const GOOGLE_FONTS = { style: " https://fonts.googleapis.com", font: " https://fonts.gstatic.com" };
const csp = (nonce: string, picking: boolean) => [
  "default-src 'self'",
  `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}${turnstile}`,
  `style-src 'self' 'unsafe-inline'${picking ? GOOGLE_FONTS.style : ""}`,
  `font-src 'self' data:${picking ? GOOGLE_FONTS.font : ""}`,
  // The app's own address too: on an organization's domain, asset URLs from the API still point at APP_URL.
  `img-src 'self' data: blob: ${app}`.trim(),
  `media-src 'self' blob: ${app}`.trim(),
  `connect-src 'self' ${s3} ${bucket} https://cdn.jsdelivr.net`.replace(/\s+/g, " ").trim(),
  "frame-src https://www.figma.com https://docs.google.com https://drive.google.com https://embed.figma.com https://www.youtube-nocookie.com https://player.vimeo.com https://www.loom.com" +
    (buildHosts ? ` ${buildHosts}` : "") +
    turnstile,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

type Target = Awaited<ReturnType<typeof hostTarget>>;

// Asset bytes, and the redirect to the current ones (app/a, app/c).
const bytes = (path: string) => path.startsWith("/a/") || path.startsWith("/c/");

// Per address (lib/client-ip.ts). Not per Authorization header: nothing here knows whether it holds a key, so a new made-up one each time would be a new count.
const who = (req: NextRequest) => ipOf(req.headers) ?? "unknown";

/**
 * A request to a portal's host, a verified domain or a subdomain of
 * PORTAL_DOMAIN (lib/core/domains.ts), sees that portal and nothing else of
 * the app: every path is one of the portal's (/logo is /p/{slug}/logo), and
 * only what the portal page calls, /api and /a (and /c, which points at /a),
 * and robots.txt and /.well-known/brand.json, which answer per host
 * (app/robots.ts, app/.well-known/brand.json), pass through as is.
 *
 * A portal asked for anywhere but its home goes there, for good: /p/{slug} to
 * its subdomain or domain of its own, an address from before a rename to the
 * current one. A members portal stays at /p/ on the host asked: its members
 * sign in there.
 */
/** Responses that are a build's files: they keep the headers sitefiles gives them, not the app's. */
const builds = new WeakSet<Response>();

async function portalRoute(req: NextRequest, target: Target, init?: { request: { headers: Headers } }) {
  const host = req.headers.get("host") ?? "";
  const { pathname, search } = req.nextUrl;
  const asked = target?.portal ?? null;
  // PORTAL_DOMAIN holds portals: at a name there that nothing holds, the domain itself too, nothing of the app answers.
  if (!target && host !== appHost && (underDomain(host, portalDomain) || underDomain(host, buildDomain))) return new NextResponse("There is no portal here", { status: 404 });
  if (pathname.startsWith("/api/") || bytes(pathname) || pathname === "/robots.txt" || pathname === "/.well-known/brand.json") return null;
  // A verified domain the organization uses neither for the app nor for a portal serves no page.
  if (target && !target.portal && !target.app) return new NextResponse("This domain isn't in use yet", { status: 404 });
  const onApp = asked ? null : pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
  const slug = asked ?? onApp?.[1];
  if (!slug) return null;
  const rest = onApp ? (onApp[2] ?? "") : pathname === "/" ? "" : pathname;
  // A preview's host (pr-12--acme-docs): every path is its build's, behind the site's own door. Never the app's host.
  if (asked && target?.preview) {
    const url = req.nextUrl.clone();
    url.pathname = `/sitefiles/${asked}~${target.preview}${rest || "/"}`;
    const res = NextResponse.rewrite(url, init);
    builds.add(res);
    return res;
  }
  const home = await portalHome(slug).catch(() => null);
  // BUILD_DOMAIN holds builds only: a path a build serves (and the members' door) answers here, at the site's current
  // address; any other is the site's own page, where it answers. Its owner's JavaScript never shares a domain with portals.
  if (asked && target?.builds) {
    if (!home) return new NextResponse("There is no site here", { status: 404 });
    if (servesBuild(home, rest) || rest === ENTER_PATH) {
      // At its own domain when it has one; but a public build the app frames answers here (lib/sites.ts answersFramed), uncached.
      const elsewhere = !!home.builds && new URL(home.builds).host !== host;
      const framed = elsewhere && answersFramed(home.access, req.headers.get("sec-fetch-dest"), req.headers.get("sec-fetch-site"));
      if (elsewhere && !framed) return new NextResponse(null, { status: 308, headers: { Location: `${home.builds}${rest}${search}` } });
      const url = req.nextUrl.clone();
      url.pathname = `/sitefiles/${home.slug}${rest || "/"}`;
      const headers = new Headers(init?.request.headers ?? req.headers);
      if (framed) headers.set(FRAMED_HEADER, "1");
      else headers.delete(FRAMED_HEADER);
      const res = NextResponse.rewrite(url, { request: { headers } });
      builds.add(res);
      return res;
    }
    if (new URL(home.url, req.nextUrl).host === host) return new NextResponse("Not found", { status: 404 });
    return new NextResponse(null, { status: 308, headers: { Location: `${new URL(home.url, req.nextUrl).href.replace(/\/$/, "")}${rest}${search}` } });
  }
  // A members site's builds, and the door its members come back through (lib/core/sites.ts enterSite), answer only where its builds
  // do, never at /p/ on the app's host. A brand portal's own pages stay at /p/, where its members sign in; a site that is all
  // build has none, so every path of it goes to its host.
  if (home?.access === "members" && home.builds && (servesBuild(home, rest) || rest === ENTER_PATH)) {
    const elsewhere = asked !== home.slug || new URL(home.builds).host !== host;
    const url = req.nextUrl.clone();
    url.pathname = `/sitefiles/${asked}${rest || "/"}`;
    // Either way the path goes as asked, its slash included: the build's folders keep theirs.
    const res = elsewhere ? new NextResponse(null, { status: 308, headers: { Location: `${home.builds}${rest}${search}` } }) : NextResponse.rewrite(url, init);
    builds.add(res);
    return res;
  }
  const where = home && portalRedirect(home, asked ? { host, slug } : { slug });
  // onemate fork: a renamed portal's old /p/ slug redirects to a path; a Location header must be absolute here.
  if (where) return new NextResponse(null, { status: 308, headers: { Location: new URL(`${where}${rest}${search}`, `${https ? "https" : "http"}://${host}`).href } });
  if (!asked) return null;
  const url = req.nextUrl.clone();
  // A path a live build holds is its files (lib/core/sites.ts); a site that is all build, every path. Only here, on the site's own host.
  const built = !!home && servesBuild(home, rest);
  // Builds that answer on a domain of their own (BUILD_DOMAIN) go there.
  if (built && home.builds && new URL(home.builds).host !== host) return new NextResponse(null, { status: 308, headers: { Location: `${home.builds}${rest}${search}` } });
  url.pathname = built ? `/sitefiles/${asked}${rest || "/"}` : `/p/${asked}${rest}`;
  const res = NextResponse.rewrite(url, init);
  if (built) builds.add(res);
  return res;
}

/**
 * BrandHub on its own host: every path is one of app/hub's (/rust-lang is
 * /hub/rust-lang), but what its pages call, /api and asset bytes. /hub on the
 * app's host stays: people signed in read their private brands there.
 */
function hubRoute(req: NextRequest, onHub: boolean, init?: { request: { headers: Headers } }) {
  const { pathname } = req.nextUrl;
  if (!onHub) return null;
  if (/^\/(api|a|c)\//.test(pathname) || pathname === "/robots.txt") return null;
  const url = req.nextUrl.clone();
  url.pathname = `/hub${pathname === "/" ? "" : pathname}`;
  return NextResponse.rewrite(url, init);
}

/**
 * The guidelines' old addresses, to the reader at /brands/{slug}/guidelines
 * with every other parameter: /brand?brand={slug}, the Guidelines tab's
 * /brands/{slug}/pages, and ?view=read (now ?focus=1). An HTTP redirect, so
 * a #rule- link keeps its hash, which a redirect made while the page streams
 * would drop. /brand alone, the default brand's, is app/(app)/brand's to
 * resolve; an editor's ?git= or ?panel= on the reader, the builder's
 * (app/(app)/brands/[slug]/guidelines).
 */
function movedGuidelines(req: NextRequest) {
  const { pathname, searchParams } = req.nextUrl;
  const slug = pathname === "/brand" && searchParams.get("brand");
  const tab = pathname.match(/^\/brands\/([^/]+)\/(pages|guidelines)$/);
  const reading = tab && (tab[2] === "pages" || searchParams.get("view") === "read");
  if (!slug && !reading) return null;
  const url = req.nextUrl.clone();
  url.pathname = `/brands/${slug ? encodeURIComponent(slug) : tab![1]}/guidelines`;
  url.searchParams.delete("brand");
  // The reader on its own, ?view=read on the builder's address, is ?focus=1 on the reader's.
  if (searchParams.get("view") === "read") {
    url.searchParams.delete("view");
    url.searchParams.set("focus", "1");
  }
  return NextResponse.redirect(url, 307);
}

/**
 * A link into the app that names a project (?project=, the floating Edit
 * on BrandHub and portals): it becomes the open one, the cookie
 * components/account.tsx pickProject writes, and the address goes on
 * without it. A preference, not access: lib/core/access.ts opens it only for
 * someone who may, else their first.
 */
function openProject(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("project");
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  const url = req.nextUrl.clone();
  url.searchParams.delete("project");
  const res = NextResponse.redirect(url, 307);
  res.cookies.set("ab_project", id, { path: "/", maxAge: 31536000, sameSite: "lax", secure: https });
  return res;
}

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  // A NUL names nothing here, and Postgres refuses it in text: every route, page and query alike, before any asks.
  if (/%00/.test(pathname + req.nextUrl.search)) return NextResponse.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  // A build's files are reached only by the rewrite on its site's own host (portalRoute), never asked for by path: customer JavaScript never runs on the app's host.
  if (pathname.startsWith("/sitefiles/") || pathname === "/sitefiles") return new NextResponse("Not found", { status: 404 });
  const onHub = !!hubHost && req.headers.get("host") === hubHost;
  // The hub's pages are its API too (brand.json, tokens, llms.txt), so they count as /api does.
  if (RATE > 0 && (pathname.startsWith("/api/") || onHub)) {
    const wait = api.hit(who(req));
    if (wait) {
      return NextResponse.json(
        { error: { code: "rate_limited", message: `Too many requests: at most ${RATE} a minute. Try again in ${wait}s` } },
        { status: 429, headers: { "Retry-After": String(wait) } },
      );
    }
  }
  const page = !pathname.startsWith("/api/") && !bytes(pathname);
  // A page learns its own address (lib/sidebar.ts whoami): someone signed out goes to sign in, then back to it.
  const init = page ? { request: { headers: new Headers(req.headers) } } : undefined;
  init?.request.headers.set("x-path", pathname + req.nextUrl.search);
  const host = req.headers.get("host") ?? "";
  const target = host && host !== appHost && !onHub ? await hostTarget(host).catch(() => null) : null;
  // The app's own screens where a person picks a Google font (components/font-preview.tsx), never a portal's host.
  const picking = page && !onHub && (host === appHost || !!target?.app) && !target?.portal && /^\/(library|brands(\/.*)?)?$/.test(pathname);
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const policy = csp(nonce, picking);
  init?.request.headers.set("x-nonce", nonce);
  init?.request.headers.set("Content-Security-Policy", policy);
  // A suspended organization's portals, links and listings, on every host (lib/suspension.ts). A host it uses for the app stays its people's.
  const off = await suspendedAt(target?.portal ? { organizationId: target.organizationId } : suspendable(pathname, onHub)).catch(() => false);
  const res =
    (off ? unavailable(!page) : null) ??
    hubRoute(req, onHub, init) ??
    (onHub ? null : await portalRoute(req, target, init)) ??
    movedGuidelines(req) ??
    (page && host === appHost ? openProject(req) : null) ??
    NextResponse.next(init);
  // Next's own trailing-slash redirect is off (next.config.ts) so a build's folders keep theirs; everything else loses it here, as before.
  if (!builds.has(res) && pathname.length > 1 && pathname.endsWith("/")) {
    // Not nextUrl, which puts back the slash it was asked with.
    return NextResponse.redirect(new URL(`${pathname.replace(/\/+$/, "") || "/"}${req.nextUrl.search}`, req.url), 308);
  }
  if (https) res.headers.set("Strict-Transport-Security", "max-age=63072000");
  // The API answers JSON and /a/ answers bytes with a policy of its own (/c/ only redirects there); pages get the app's. A build's
  // files keep sitefiles' own: the app's nonce would stop every script the build has.
  if (page && !builds.has(res)) res.headers.set("Content-Security-Policy", policy);
  return res;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg).*)"],
};
