import { fail, handle } from "@/lib/api";
import { featureOf, featureOnIn } from "@/lib/core/features";
import { callerFrom } from "@/lib/core/access";
import { signatureOf } from "@/lib/core/signing";
import { signerOpen } from "@/lib/core/signers";
import { suspendedIn } from "@/lib/core/suspension";
import { downloadAsset, findAsset, getAsset, shareGate } from "@/lib/core/assets";
import { AssetError } from "@/lib/core/errors";
import { renderAsset } from "@/lib/core/renditions";
import { countTraffic } from "@/lib/core/usage";
import { record, referrerOf, who } from "@/lib/core/events";
import type { Surface } from "@/lib/insights";
import { deliverable, maxAge, retired, STATE_LABEL } from "@/lib/lifecycle";
import { hasPreview } from "@/lib/preview";
import { released } from "@/lib/release";
import { getStream, originalKey } from "@/lib/storage";
import { disposition, savedName } from "@/lib/filename";
import { splitLink } from "@/lib/asset-url";
import { isDownloadable } from "@/lib/rights";
import { CONTENT_TYPE, parseTransform, shownSize } from "@/lib/transform";

type Ctx = { params: Promise<{ id: string; transform?: string[] }> };

/**
 * GET /a/{id}                  → the original bytes, exactly as uploaded
 *                                (a `Range` gets part of them: video seeks)
 * GET /a/{id}?download         → the original with current metadata written in
 * GET /a/{id}/w_800,f_webp     → a rendition, generated once and cached
 * GET /a/{id}/w_800,f_webp/summer-hero.webp
 * GET /a/{id}/summer-hero.jpg  → the same, named for whoever reads the link
 *                                (lib/asset-url.ts splitLink). The name serves
 *                                nothing: `?download` saves the file as the
 *                                asset's name now, whatever the link says,
 *                                a rendition's in its format.
 *
 * The URL is the whole API: an agent builds the URL it wants and fetches it,
 * with its key. The bytes are private: they go to whoever may see the asset
 * in the library, by session or key, following its permissions. Anyone else
 * needs a signed URL (?s=, lib/core/signing.ts), which share links and
 * portals hand out, or the asset made public, for embedding.
 *
 * Signed or public, only an approved, unexpired asset out of embargo leaves
 * (lib/lifecycle.ts). Expired or archived, the URL answers 410 and every
 * embed breaks on time; a draft, a proposal or an embargoed asset is not
 * there yet (404); its organization suspended, it is unavailable (451).
 * Someone who can see it in the library still gets it.
 *
 * A file people may see but not take (lib/rights.ts isDownloadable: a
 * licensed photo, a foundry's font) goes to them only drawn: its renditions
 * at a preview's size at most, its original only into a page of this app
 * that shows it (a portal's font, a video), never as a download (403).
 */
export async function GET(req: Request, { params }: Ctx) {
  try {
    const { id, transform: segments } = await params;
    // A link's name (lib/asset-url.ts) is dropped here: the bytes are the id's and the transform's.
    const link = splitLink(segments);
    if (!link) return fail(400, "invalid_transform", "Malformed transform");
    const transform = link.spec;

    const asset = await findAsset(id);
    if (!asset) return fail(404, "not_found", "No such asset");
    // Asked for a feature (the assistant's calls): nothing of a project where it is off, public or not.
    const feature = featureOf(req);
    if (feature && !(await featureOnIn(feature, asset.projectId))) return fail(404, "not_found", "No such asset", undefined, { "Cache-Control": "no-store" });
    const url = new URL(req.url);
    const s = url.searchParams.get("s");
    // A suspended organization's files go to its own people only, neither public nor signed (lib/suspension.ts).
    const off = await suspendedIn(asset.projectId);
    const open = deliverable(asset);
    const sig = open && !asset.public && !off ? signatureOf(asset.id, s) : null;
    // Handed out by a portal or a share link: only while it is open, and its feature on (lib/core/signers.ts).
    // onemate fork: what they hand out leaves only while released too (lib/release.ts), so a URL signed before it went `intern` stops here.
    const until = sig && (!sig.by || ((await signerOpen(sig.by)) && released(asset, shareGate))) ? sig.until : null;
    let cache: string;
    // Who it went to, for Insights (lib/core/events.ts): a kind, never a name or an address.
    let by: { surface: Surface } & ReturnType<typeof who> = { surface: "public", ...who(null) };
    if (open && asset.public && !off) cache = `public, max-age=${maxAge(asset)}`;
    // Cached with its query, so for no longer than the signature lasts.
    else if (until) {
      // A portal's or a link's: ten minutes at most, so a cache stops handing it out soon after it closes.
      cache = `public, max-age=${Math.min(maxAge(asset), Math.floor((until.getTime() - Date.now()) / 1000), sig?.by ? 600 : Infinity)}`;
      by = { surface: "link", ...who(null) };
    } else {
      // In the asset's project: someone in several sees each one's assets, whichever they have open.
      const caller = await callerFrom(req, asset.projectId);
      if (!(caller && (await getAsset(caller, id)))) {
        // Made public, unarchived, renewed or approved later, it is back: no cache may remember the refusal.
        const again = { "Cache-Control": "no-cache" };
        if (off) return fail(451, "suspended", "This content is unavailable", undefined, { "Cache-Control": "no-store" });
        if (retired(asset)) return fail(410, "gone", `${STATE_LABEL[asset.state]}: this asset is no longer in use`, undefined, again);
        if (open && s && Number(s.split(".")[0]) * 1000 <= Date.now()) return fail(410, "gone", "This link has expired", undefined, again);
        return fail(404, "not_found", "No such asset", undefined, again);
      }
      // ponytail: a session lookup per request, thumbnails included; the browser keeps them for maxAge.
      cache = open ? `private, max-age=${maxAge(asset)}` : "private, no-cache";
      by = { surface: caller.key ? "api" : "app", ...who(caller) };
    }
    // The bytes behind a URL never change, so the hash names them; whether they may be served does.
    const etag = `"${asset.sha256}"`;

    const download = !transform && url.searchParams.has("download");
    // Shown, not handed out, to anyone the URL alone let in. A member who opened such a URL is let through, as a member.
    const kept = (by.surface === "public" || by.surface === "link") && !isDownloadable(asset);
    if (kept && (download || (!transform && !drawn(req)))) {
      const caller = await callerFrom(req, asset.projectId);
      if (!(caller && (await getAsset(caller, id)))) {
        return fail(403, "shown_only", "This file is shown, not handed out: its owner hasn't made it downloadable", undefined, { "Cache-Control": "no-cache" });
      }
      by = { surface: caller.key ? "api" : "app", ...who(caller) };
    }
    // The answer depends on who asks, so no shared cache keeps it.
    if (kept && !transform) cache = cache.replace("public", "private");
    const referrer = referrerOf(req);
    const range = req.headers.get("range");
    // The app drawing its own pages (thumbnails, previews) answers nobody's question, and a video's later ranges are one play.
    const counts = !(by.surface === "app" && referrer === url.hostname && !download) && !(range && !/^bytes=0-/.test(range));
    const served = (bytes: number) => {
      countTraffic(asset.projectId, bytes);
      // Whether it was already replaced when it went out: release adoption counts what still loads an old version.
      const verdict = asset.supersededBy ? "superseded" : "current";
      if (counts) record({ projectId: asset.projectId, kind: "fetch", ...by, assetId: asset.id, version: asset.version, verdict, referrer });
    };

    if (download) {
      const { body, length, embedded } = await downloadAsset(asset);
      served(length);
      return new Response(body, {
        headers: {
          "Content-Type": asset.mime,
          "Content-Length": String(length),
          // Metadata is editable, so unlike every other byte here this changes.
          "Cache-Control": "private, no-cache",
          "Content-Disposition": disposition("attachment", savedName(asset)),
          "X-Metadata-Embedded": String(embedded),
        },
      });
    }

    if (req.headers.get("if-none-match") === etag) {
      served(0);
      return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": cache } });
    }

    if (!transform) {
      // Streamed from storage: a video is served without ever sitting in memory.
      if (range && /^bytes=(\d+-\d*|-\d+)$/.test(range)) {
        const part = await getStream(originalKey(asset.sha256), range).catch(() => null);
        if (!part) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${asset.size}` } });
        served(part.length);
        // Storage that ignores a range answers the whole file, which is a 200.
        return bytes(etag, cache, part.body, part.length, asset.mime, {
          saveAs: disposition("inline", savedName(asset)),
          ranges: true,
          part: part.contentRange ? { status: 206, range: part.contentRange } : undefined,
        });
      }
      const { body, length } = await getStream(originalKey(asset.sha256));
      served(length);
      return bytes(etag, cache, body, length, asset.mime, { saveAs: disposition("inline", savedName(asset)), ranges: true });
    }

    const parsed = parseTransform(transform);
    if (!parsed) return fail(400, "invalid_transform", "Malformed transform");
    if (!hasPreview(asset)) {
      return fail(415, "unsupported", `Cannot transform ${asset.mime}`);
    }

    const asked = kept ? shownSize(parsed) : parsed;
    // Made for someone the URL alone let in: kept uncounted and bounded per file (lib/core/renditions.ts).
    const outside = by.surface === "public" || by.surface === "link";
    const { body, length, contentType } = await renderAsset(asset, asked, { outside }).catch(async (err) => {
      // Past that bound, a member who opened such a URL makes what they like, as a member.
      if (!(outside && err instanceof AssetError && err.code === "forbidden")) throw err;
      const caller = await callerFrom(req, asset.projectId);
      if (!(caller && (await getAsset(caller, id)))) throw err;
      return renderAsset(asset, asked);
    });
    served(length);
    // Shown, its name the link's; `?download` saves it as the asset's name now, in its format.
    const ext = Object.entries(CONTENT_TYPE).find(([, type]) => type === contentType)?.[0].replace("jpeg", "jpg");
    const save = url.searchParams.has("download") ? disposition("attachment", savedName(asset, ext)) : undefined;
    return bytes(etag, cache, body, length, contentType, { saveAs: save });
  } catch (err) {
    return handle(err);
  }
}

/**
 * A page of this app drawing the file (a font, a video, an image), not someone opening or saving it. The
 * browser says so; pages can't make it say otherwise. ponytail: a script outside a browser can claim it,
 * as it can of any font a website serves; what it gets is what every visitor's browser already gets.
 */
const drawn = (req: Request) => req.headers.get("sec-fetch-site") === "same-origin" && req.headers.get("sec-fetch-mode") !== "navigate";

const SANDBOX = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; font-src 'self' data:";

function bytes(
  etag: string,
  cache: string,
  body: BodyInit,
  length: number,
  contentType: string,
  { saveAs, ranges, part }: { saveAs?: string; ranges?: boolean; part?: { status: 206; range: string } },
) {
  return new Response(body, {
    status: part?.status ?? 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(length),
      // Not immutable: an archive or an expiry has to reach caches (lib/lifecycle.ts maxAge).
      "Cache-Control": cache,
      ETag: etag,
      // Other sites may load what they are allowed, which fonts (@font-face from brand/tokens) require. No credentials cross.
      "Access-Control-Allow-Origin": "*",
      // Anyone's upload, on this origin: an SVG or an HTML file opened here runs no script and reaches
      // nothing. Not on PDFs, which browsers show with a viewer that the sandbox would stop.
      ...(contentType === "application/pdf" ? {} : { "Content-Security-Policy": SANDBOX }),
      ...(ranges ? { "Accept-Ranges": "bytes" } : {}),
      ...(part ? { "Content-Range": part.range } : {}),
      ...(saveAs ? { "Content-Disposition": saveAs } : {}),
    },
  });
}
