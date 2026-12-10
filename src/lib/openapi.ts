import { z } from "zod";
import * as S from "./schemas.ts";
import { ASSET_TYPES } from "./filters.ts";
import { FONT_CATEGORIES } from "./font.ts";
import { ICON_GROUP_NAMES } from "./icons.ts";
import { CATALOG_TYPES, STATUSES as CATALOG_STATUSES } from "./catalog.ts";
import { STATES } from "./lifecycle.ts";
import { TOOL_INPUTS } from "./mcp-tools.ts";
import { Consent, GRANTABLE } from "./oauth.ts";
import type { Scope } from "./scopes.ts";
import { OFFICE_FORMAT_IDS } from "./office.ts";
import { TOKEN_FORMAT_IDS } from "./tokens.ts";

/**
 * The OpenAPI 3.1 document for /api/v1, built from the same Zod schemas the
 * handlers validate with. Served at /api/v1/openapi.json; openapi.test.ts
 * fails if a route exists that this does not describe.
 */

const schema = (s: z.ZodType, io: "input" | "output" = "output") => {
  const out = z.toJSONSchema(s, { io, unrepresentable: "any" });
  delete out.$schema;
  return out;
};

const json = (s: z.ZodType, io?: "input" | "output") => ({ "application/json": { schema: schema(s, io) } });
const data = (s: z.ZodType) => z.object({ data: s });

/** The catalog's shapes (lib/core/catalog.ts). */
const CatalogItem = z.object({
  id: z.uuid(),
  type: z.enum(CATALOG_TYPES),
  slug: z.string(),
  name: z.string(),
  address: z.string().describe("{org}/{project}/{type}/{slug}[@release]; a part after its object"),
  description: z.string().nullable(),
  status: z.enum(CATALOG_STATUSES),
  release: z.number().int().nullable(),
  expires: z.string().nullable(),
  expiring: z.boolean(),
  private: z.boolean(),
  tags: z.array(z.string()),
  project: z.object({ id: z.uuid(), slug: z.string(), name: z.string() }),
  parent: z.object({ id: z.uuid(), type: z.enum(CATALOG_TYPES), slug: z.string(), name: z.string() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const catalogRef = { name: "ref", in: "path", required: true, schema: { type: "string" }, description: "An id, or an address" } as const;

type Op = {
  summary: string;
  /** "any": anyone gets in; what they may do is checked on the thing itself. */
  scope: Scope | "public" | "any";
  description?: string;
  body?: z.ZodType;
  query?: Record<string, { schema: object; description: string }>;
  header?: Record<string, { schema: object; description: string }>;
  ok: [status: number, description: string, schema?: z.ZodType];
  extra?: Record<string, object>;
  /** Kept working, but on its way out: the description says what replaces it (docs/developers/stability.mdx). */
  deprecated?: true;
};

function op({ summary, scope, description, body, query, header, ok: [status, desc, res], extra, deprecated }: Op) {
  return {
    summary,
    ...(deprecated && { deprecated }),
    description: [
      description,
      scope === "public" ? "No key needed." : scope === "any" ? "Any caller; the scope needed is checked on what it acts on." : `Scope: \`${scope}\`.`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    ...(scope === "public" ? { security: [] } : scope === "any" ? {} : { "x-scope": scope }),
    ...(query || header
      ? {
          parameters: [
            ...Object.entries(query ?? {}).map(([name, p]) => ({ name, in: "query", ...p })),
            ...Object.entries(header ?? {}).map(([name, p]) => ({ name, in: "header", ...p })),
          ],
        }
      : {}),
    ...(body ? { requestBody: { required: true, content: json(body, "input") } } : {}),
    responses: {
      [status]: { description: desc, ...(res ? { content: json(res) } : {}) },
      ...extra,
      default: { description: "An error", content: json(S.ErrorBody) },
    },
  };
}

const path = (name: string, description: string) => ({
  name,
  in: "path",
  required: true,
  description,
  schema: { type: "string" },
});

const str = { type: "string" };

/** A page write made from a revision (lib/core/pages.ts revisionOf), and the answer when the page moved on. */
const ifMatch = {
  "If-Match": {
    schema: str,
    description:
      "The page's `revision` (also its ETag) the change was made from. When the page says something else now, nothing is " +
      "written: a 409 `conflict` with the revision it has in `detail.revision`. Left out, the write applies to the page as it is.",
  },
};
const stale = {
  description: "The page changed since the If-Match revision: read it again, redo the change on what it says now",
  content: json(S.ErrorBody),
};

/** The server docs/openapi.json names: a self-hosted install, where the docs' playground can reach one. */
export const DOCS_SERVER = "http://localhost:3000";

/** A site's deployment (lib/core/sites.ts), as the deployments endpoints give it. */
const Deployment = z.object({
  id: z.uuid(),
  path: z.string().describe("Where it is mounted"),
  kind: z.enum(["guidelines", "landing", "docs", "storybook", "external"]).describe("external: an external site's record of what it uses, no files"),
  state: z
    .enum(["checking", "live", "failed", "replaced", "held", "preview"])
    .describe("held: it looks like phishing or malware and waits for whoever runs the server; its files are kept, not served. preview: a pull request's build at its own address, never live"),
  preview: z.string().nullable().describe("A preview's name, such as pr-12; null for any other deployment"),
  url: z.string().nullable().optional().describe("Where a preview answers: {name}--{site}.{PORTAL_DOMAIN}, at its mount. Given for previews only"),
  files: z.number().int(),
  bytes: z.number().int(),
  commit: z.string().nullable(),
  ref: z.string().nullable(),
  error: z.string().nullable().describe("Why it failed, or why it is held"),
  manifest: z.record(z.string(), z.unknown()).nullable().describe("artbucket.site.json, when the zip held one"),
  uses: z
    .array(
      z.object({
        asset: z.uuid(),
        how: z.enum(["copy", "link", "current", "declared"]).describe("copy: a file is the asset's bytes; link: /a/{id}; current: /c/{id}, the version it served; declared: named by artbucket.site.json"),
        file: z.string().nullable().describe("The build's file it was found in"),
      }),
    )
    .describe("What it uses of the project's library, found in its files: its lineage"),
  componentUses: z.array(z.uuid()).describe("The component versions it is built with, as its artbucket.site.json names them (artbucket site scan adds them for an external site)"),
  problems: z.array(z.string()).describe("What of it may no longer be shown, as the daily re-check of live builds last found: a license ended or a logo replaced since it deployed. Empty when all is well"),
  flags: z.array(z.string()).describe("Signs it looks like phishing or malware (a page asking for a password, a card or a recovery phrase; a program to download), one line each"),
  checkedAt: z.string().nullable().describe("When it was last checked"),
  createdBy: z.string(),
  createdAt: z.string(),
});

export function openapi(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "artbucket",
      version: "1",
      description:
        "Agent-first asset management. The web UI is built on this API and nothing else, beside signing in at /api/auth. " +
        "Send `Authorization: Bearer <key>`: a key works in one project with one scope, and scopes are a ladder: " +
        "read < propose < write < admin. People signed in to the app carry a session cookie instead, and their scope is " +
        "what their grants add up to: on the organization, the project, or single collections and assets. A scope " +
        "shown as needed on the project is also enough on the one collection or asset a route acts on. Agents (MCP at " +
        "POST /api/v1/mcp) usually get `propose`: what they add waits for a human.",
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "An API key: ab_..." },
        session: { type: "apiKey", in: "cookie", name: "better-auth.session_token", description: "Signed in, at /api/auth" },
      },
    },
    security: [{ bearer: [] }, { session: [] }, {}],
    paths: {
      "/api/v1/uploads": {
        post: op({
          summary: "Create a presigned upload",
          scope: "propose",
          description: "PUT the bytes to `uploadUrl` (over 5 GB: each part to its URL in `parts`), then promote with POST /api/v1/assets.",
          body: S.CreateUpload,
          ok: [200, "An upload ticket", S.UploadTicket],
        }),
      },
      "/api/v1/assets": {
        get: op({
          summary: "Search and browse assets",
          scope: "read",
          description:
            "Newest first without `q`. Custom fields filter as `f.{key}={value}` (repeat to OR) and " +
            "`f.{key}.gte` / `f.{key}.lte` for numbers and dates. A filter on an unknown field is a 422. " +
            "Of a stack of versions, only the current approved one is listed; GET /api/v1/assets/{id}/versions has the rest.",
          query: {
            q: { schema: str, description: "Every word must match, each as a prefix" },
            tag: { schema: { type: "array", items: str }, description: "Repeat; assets carrying every tag" },
            type: {
              schema: { type: "array", items: { type: "string", enum: [...ASSET_TYPES] } },
              description: "Repeat; assets of any of these types",
            },
            collection: { schema: str, description: "Only this collection: its id, or its name" },
            status: {
              schema: { type: "array", items: { type: "string", enum: [...STATES] } },
              description: "Repeat; assets in any of these states. Without it, approved (active) and unexpired ones",
            },
            review: {
              schema: { type: "string", enum: ["true", "false"] },
              description: "true: proposed assets and assets with suggested tags, whatever `status` says",
            },
            uploadedSince: { schema: str, description: "Added on or after this time: a day (YYYY-MM-DD, from its start in UTC) or an ISO date-time" },
            uploadedBefore: { schema: str, description: "Added before this time, as uploadedSince" },
            expiresBefore: {
              schema: { type: "string", format: "date" },
              description: "Whose license's last day is before this one: by the end of 2026 is 2027-01-01. Expired ones only with `status=expired`",
            },
            untagged: { schema: { type: "string", enum: ["true", "false"] }, description: "true: only assets carrying no tags" },
            limit: { schema: { type: "integer", minimum: 1, maximum: 200, default: 100 }, description: "Page size" },
            offset: { schema: { type: "integer", minimum: 0, default: 0 }, description: "Skip this many" },
          },
          ok: [200, "Matching assets, with facet counts", S.Listing],
        }),
        post: op({
          summary: "Promote an upload, or ingest from a URL",
          scope: "propose",
          description:
            "With `token`: promote a staged upload. With `url`: the server fetches it (public addresses only). " +
            "Identical bytes dedupe to the existing asset (200). Without the write scope the new asset is `proposed`, " +
            "and required fields may be left for the person who approves it. C2PA Content Credentials in the file " +
            "are read into `c2pa`, and set `origin` and `generator` unless given. With `versionOf`, it is a new version " +
            "of that asset: filed where it is, with its tags and fields, and current once approved; public when the version " +
            "it takes over from is, if whoever uploads or approves it may share it.",
          body: S.Finalize,
          ok: [201, "Created", z.object({ data: S.Asset, deduped: z.boolean() })],
          extra: { 200: { description: "Deduped to an existing asset", content: json(z.object({ data: S.Asset, deduped: z.boolean() })) } },
        }),
      },
      "/api/v1/check": {
        post: op({
          summary: "May this asset be used like this?",
          scope: "read",
          description:
            "A verdict, not a lookup: `allowed`, the `reasons` (blocking, or worth knowing), and `suggest`, what to " +
            "use instead. Refuses an asset that isn't approved, one that was replaced (and names the replacement), " +
            "one outside its license window, territory or channel, one whose people have no model release outside " +
            "editorial use, and, with a `context`, a rule's default asset where the brand has a variant for that " +
            "context. A restriction the use says nothing about is a non-blocking reason: pass `territory` and " +
            "`channel` to settle it.",
          body: S.CheckInput,
          ok: [200, "The verdict", S.CheckResult],
        }),
      },
      "/api/v1/brand/templates": {
        get: op({
          summary: "Section templates",
          scope: "read",
          description:
            "What a brand page is built from: each template's use, what its keys may name, what its items are, its " +
            "layout defaults, its own props as JSON Schema and an example section. `common` says what every section " +
            "takes. The MCP tool list_templates serves the same.",
          ok: [200, "The templates", data(S.Templates)],
        }),
      },
      "/api/v1/brand/playbook": {
        get: op({
          summary: "The brand site playbook",
          scope: "read",
          description:
            "What a good brand site is, for an agent about to build one: research, assets before pages, a look that fits, " +
            "the overview as a landing page, varied blocks, titles as claims, review; with a worked example in calls. " +
            "Markdown. The MCP tool brand_playbook and the artbucket://playbook resource serve the same.",
          ok: [200, "The playbook", data(z.object({ markdown: z.string() }))],
        }),
      },
      "/api/v1/brands/{slug}/pages/{page}/preview": {
        get: op({
          summary: "A page as a picture",
          scope: "read",
          description:
            "The draft page as readers see it, drawn by the server's browser: a JPEG of the whole page, up to 10000px tall. " +
            "`width` is desktop (1280px, the default) or phone (390px); `context` draws it in a context. " +
            "503 when the server has no browser (CHROMIUM_PATH). The MCP tool preview_page serves the same, as an image.",
          ok: [200, "The page, as image/jpeg (binary)"],
        }),
      },
      "/api/v1/brand/tokens": {
        get: op({
          summary: "Export the brand as design tokens",
          scope: "read",
          description:
            "Colors, numbers, fonts and the type scale as code. `css`: custom properties on :root, with @font-face " +
            "for every font file. `scss`, `less`: the same as Sass or Less variables. `tailwind`: a Tailwind 4 @theme; " +
            "`tailwind3`: theme.extend for tailwind.config.js. `ts`: one typed object. `shadcn`: shadcn/ui's " +
            "variables; `mui`: a Material UI createTheme; `chakra`: a Chakra UI 3 system. `json`: W3C Design Tokens " +
            "(DTCG 2025.10), grouped by key, for Style Dictionary, Tokens Studio or a Figma importer; font files are " +
            "under `$extensions`. `designmd`: DESIGN.md for coding agents, the tokens as YAML front matter and the " +
            "guidance as prose. A rule set in one of the brand's fonts aliases it. Sentences and do/don't lists are " +
            "guidance, not tokens, and are left out of every format but `designmd`.",
          query: {
            format: { schema: { type: "string", enum: TOKEN_FORMAT_IDS, default: "css" }, description: "The output" },
            brand: { schema: str, description: "A brand's slug; the default brand without it" },
            context: { schema: str, description: "Resolve for this context, e.g. dark-background" },
            version: { schema: str, description: "live: the release readers see, as a site built from the brand shows it; a number: that release. The draft without it" },
            fonts: { schema: { type: "string", enum: ["none"] }, description: "none: leave out the @font-face rules, for a site that serves its own font files" },
          },
          ok: [200, "The tokens, as text: CSS, Sass, Less, JS, TypeScript or JSON"],
        }),
      },
      "/api/v1/brand/office": {
        get: op({
          summary: "Download the brand as an Office template",
          scope: "read",
          description:
            "A release as a PowerPoint template (`potx`) or a Word template (`dotx`). Both carry one Office theme: ink " +
            "and paper as dk1 and lt1, the dark and the panel as dk2 and lt2, the accent as accent1 and the palette's " +
            "other colors after it, and the heading and text families, named rather than embedded, with the kind of " +
            "face Office falls back to. The logo, when it may leave the team, sits on the slide master and the title " +
            "layout and in the page header. The deck has title, title and content, and section layouts; Google Slides " +
            "and LibreOffice open it too. One release is one file byte for byte: send its ETag back for a 304.",
          query: {
            format: { schema: { type: "string", enum: OFFICE_FORMAT_IDS, default: "potx" }, description: "potx: a PowerPoint template; dotx: a Word template" },
            brand: { schema: str, description: "A brand's slug; the default brand without it" },
            version: { schema: str, description: "A release's number; live, the release readers see, without it" },
          },
          ok: [200, "The template (binary)"],
        }),
      },
      "/api/v1/brand/office/templates": {
        get: op({
          summary: "The brand's own Office templates",
          scope: "read",
          description:
            "The PowerPoint, Word and Excel files (pptx, potx, docx, dotx, xlsx, xltx) on a release's rules, each at its " +
            "latest version, approved and usable now, that the caller may see. Put one on a rule (a `templates.slides` " +
            "rule, say) as a logo is. Each says what in it won't follow the brand: colors and faces written on shapes " +
            "and runs instead of taken from its theme, and images the library doesn't have.",
          query: {
            brand: { schema: str, description: "A brand's slug; the default brand without it" },
            version: { schema: str, description: "A release's number; live, the release readers see, without it" },
          },
          ok: [200, "The templates", data(z.array(S.OfficeTemplate))],
        }),
      },
      "/api/v1/brand/office/templates/{id}": {
        parameters: [path("id", "The template's asset id, as the list gives it")],
        get: op({
          summary: "Download one of the brand's own templates",
          scope: "read",
          description:
            "The file wearing the release: the theme's twelve colors and its heading and text families in every theme " +
            "part, and each image that is a library asset replaced by that asset's current version (drawn in the " +
            "image's format when the new one's differs). Layouts, placeholders, text and effects stay as the designer " +
            "made them. One release is one file byte for byte: send its ETag back for a 304.",
          query: {
            brand: { schema: str, description: "A brand's slug; the default brand without it" },
            version: { schema: str, description: "A release's number; live, the release readers see, without it" },
          },
          ok: [200, "The template (binary)"],
        }),
      },
      "/api/v1/brand/cards/{template}": {
        parameters: [path("template", "The card: og, the 1200x630 Open Graph image")],
        get: op({
          summary: "A share card",
          scope: "read",
          description:
            "The brand's latest release drawn as a picture: its paper, ink and accent, its logo and its faces, with the query's words. " +
            "`og` is a 1200x630 PNG for a page's og:image. A public brand's is on BrandHub too, keyless: {org}/{brand}/og.png. " +
            "Its ETag names everything it is drawn from; `If-None-Match` answers 304 without drawing it.",
          query: {
            title: { schema: str, description: "Required: the card's title, up to 140 characters" },
            eyebrow: { schema: str, description: "A short line above the title, up to 60 characters" },
            subtitle: { schema: str, description: "A line or two under the title, up to 200 characters" },
            image: { schema: { type: "string", format: "uuid" }, description: "An asset's id: its picture beside the text. The release's own, or one the caller may see" },
            theme: { schema: { type: "string", enum: ["light", "dark"], default: "light" }, description: "The card's ground" },
            brand: { schema: str, description: "A brand's slug; the default brand without it" },
            version: { schema: str, description: "live (the default): the release readers see; a number: that release" },
          },
          ok: [200, "The card, as image/png (binary)"],
        }),
      },
      "/api/v1/fonts/google": {
        get: op({
          summary: "Search Google Fonts",
          scope: "read",
          description: "The Google Fonts catalog, most popular first; names starting with `q` before names containing it.",
          query: {
            q: { schema: str, description: "Part of the family name, any case" },
            category: { schema: { type: "string", enum: [...FONT_CATEGORIES] }, description: "Only this category" },
            limit: { schema: { type: "integer", minimum: 1, maximum: 100, default: 30 }, description: "Page size" },
          },
          ok: [200, "Matching families", S.GoogleFamilies],
        }),
        post: op({
          summary: "Import a Google Fonts family",
          scope: "propose",
          description:
            "One asset per style the family has (up to 9 weights, roman and italic), as whole TTF files. Fetched once " +
            "and served from /a/{id} after, so nobody's browser calls Google. Styles already here dedupe.",
          body: S.GoogleFontImport,
          ok: [
            201,
            "The family's styles, lightest first, roman before italic",
            z.object({ family: z.string().describe("As Google names it"), data: z.array(S.Asset) }),
          ],
        }),
      },
      "/api/v1/icons": {
        get: op({
          summary: "Search open source icon sets",
          scope: "read",
          description:
            "Iconify's icon sets (Tabler, Lucide, Material Symbols, Simple Icons and some 200 more), the popular ones first, " +
            "each with its author, license and a few sample names. Sets their authors no longer maintain are left out.",
          query: {
            q: { schema: str, description: "Words in the set's name, author or license" },
            group: { schema: { type: "string", enum: [...ICON_GROUP_NAMES] }, description: "Only this kind of set" },
            limit: { schema: { type: "integer", minimum: 1, maximum: 300, default: 60 }, description: "Page size" },
          },
          ok: [200, "Matching sets", S.IconSets],
        }),
        post: op({
          summary: "Import icons from a set",
          scope: "propose",
          description:
            "One SVG asset per icon, at the size it is drawn at, titled from its name, credited to the set's author, " +
            "with the set's license in its rights and tagged `icon` and the set's name. Fetched once and served from " +
            "/a/{id} after, so nobody's browser calls Iconify. Icons already here dedupe.",
          body: S.IconImport,
          ok: [
            201,
            "The icons, in the order asked",
            z.object({
              set: S.IconSets.shape.data.element,
              data: z.array(S.Asset),
              missing: z.array(z.string()).describe("Names the set doesn't have"),
            }),
          ],
        }),
      },
      "/api/v1/icons/{prefix}": {
        parameters: [path("prefix", "The set, as Iconify names it: tabler, lucide, simple-icons")],
        get: op({
          summary: "Browse an icon set",
          scope: "read",
          description: "A page of the set's icons, each drawn as the SVG an import would store, and its categories to narrow by.",
          query: {
            q: { schema: str, description: "Words in the icon's name" },
            category: { schema: str, description: "One of the set's categories" },
            offset: { schema: { type: "integer", minimum: 0, default: 0 }, description: "Icons to skip" },
            limit: { schema: { type: "integer", minimum: 1, maximum: 200, default: 96 }, description: "Page size" },
          },
          ok: [200, "The set and a page of its icons", S.IconBrowse],
        }),
      },
      "/api/v1/icons/{prefix}/samples": {
        parameters: [path("prefix", "The set, as Iconify names it: tabler, lucide, simple-icons")],
        get: op({
          summary: "An icon set's samples",
          scope: "read",
          description: "The few icons a set is shown by (its `samples`), each drawn as the SVG an import would store.",
          ok: [200, "The set's samples", S.IconSamples],
        }),
      },
      "/api/v1/assets/{id}": {
        parameters: [path("id", "Asset id")],
        get: op({ summary: "Fetch one asset", scope: "read", ok: [200, "The asset", data(S.Asset)] }),
        patch: op({
          summary: "Edit an asset, or review what was proposed",
          scope: "write",
          description:
            "Also its rights (replaced whole), provenance (`origin`, `parentAssetId`, `generator`, `prompt`), and " +
            "`supersededBy`: the asset that replaces it, which /api/v1/check then names. `status` moves it through " +
            "its lifecycle: draft, proposed (in review), active (approved), archived, rejected. Submitting or reworking " +
            "a draft takes write; any other move takes write with the approve ability. Whoever proposed an asset " +
            "(`proposedBy`, the same key or person) can't approve it: 403, someone else does.",
          body: S.AssetPatch,
          ok: [200, "The updated asset", data(S.Asset)],
        }),
        delete: op({
          summary: "Delete an asset",
          scope: "write",
          description:
            "It leaves the library, its links and its stack at once, reads `state: \"deleted\"` and answers 410 at /a/{id}. " +
            "Restorable for 30 days, then purged, with its bytes when nothing else holds them.",
          ok: [200, "Deleted", S.Deleted],
        }),
      },
      "/api/v1/assets/{id}/restore": {
        parameters: [path("id", "Asset id")],
        post: op({
          summary: "Restore a deleted asset",
          scope: "write",
          description: "Within 30 days of its deletion. It comes back as it was, but not as its stack's current version.",
          ok: [200, "The asset", data(S.Asset)],
        }),
      },
      "/api/v1/assets/{id}/cut": {
        parameters: [path("id", "A PDF asset's id")],
        post: op({
          summary: "Cut an area of a PDF's page into an asset",
          scope: "propose",
          description:
            "A logo or a figure drawn in a brand book, as an asset of its own: what is mostly inside `box` (fractions of the page) comes out as an SVG of its vectors, the page's background and neighbours left out, or as a PNG when nothing there is drawn as vectors. Its parent is the PDF. The same bytes as an asset already here dedupe.",
          body: S.PdfCut,
          ok: [201, "The new asset", data(S.Asset)],
        }),
      },
      "/api/v1/assets/{id}/versions": {
        parameters: [path("id", "Asset id: any version of it")],
        get: op({
          summary: "Its versions",
          scope: "read",
          description: "Newest first. `current` marks the one the library shows and share links serve. An asset with one version lists itself.",
          ok: [200, "The versions", data(z.array(S.Asset))],
        }),
      },
      "/api/v1/assets/{id}/insights": {
        parameters: [path("id", "Asset id")],
        get: op({
          summary: "Where it is used",
          scope: "write",
          description:
            "The brand rules that point at it, the brand pages that show it, the open public portals it is on, and its fetches over the last 30 days by surface and by referrer host.",
          ok: [200, "Where it is used", data(S.AssetInsights)],
        }),
      },
      "/api/v1/assets/{id}/versions/{number}/current": {
        parameters: [path("id", "Asset id: any version of it"), path("number", "Version number")],
        post: op({
          summary: "Make a version current",
          scope: "write",
          description: "Roll back, or forward. It must be approved and unexpired; the others are superseded by it.",
          ok: [200, "The versions", data(z.array(S.Asset))],
        }),
      },
      "/api/v1/assets/{id}/proposed-tags": {
        parameters: [path("id", "Asset id")],
        post: op({
          summary: "Suggest tags",
          scope: "propose",
          description: "They wait in `proposedTags` for someone with the write scope. Tags it already has are dropped.",
          body: S.ProposeTags,
          ok: [200, "The asset, with its suggestions", data(S.Asset)],
        }),
      },
      "/api/v1/assets/{id}/working": {
        parameters: [path("id", "Asset id")],
        put: op({
          summary: "Say an agent is at work on it",
          scope: "propose",
          description:
            "For an agent that takes a while (suggesting tags, describing an image): the app shows `working` on the asset, " +
            "after the agent's name, and looks again until it ends. Its proposals end it, so does DELETE, so does `seconds`.",
          body: S.SetWorking,
          ok: [200, "The asset, with `working`", data(S.Asset)],
        }),
        delete: op({
          summary: "Say the agent is done",
          scope: "propose",
          description: "Nothing is shown at work on it any more, whoever said it was.",
          ok: [200, "The asset, without `working`", data(S.Asset)],
        }),
      },
      "/api/v1/assets/{id}/proposed-fields": {
        parameters: [path("id", "Asset id")],
        post: op({
          summary: "Suggest custom field values",
          scope: "propose",
          description:
            "They wait in `proposedFields` for someone with the write scope, who accepts one by setting it in `fields`, " +
            "or dismisses it through `proposedFields`. Each is checked against its field; one the asset already has is dropped.",
          body: S.ProposeFields,
          ok: [200, "The asset, with its suggestions", data(S.Asset)],
        }),
      },
      "/api/v1/assets/{id}/description": {
        parameters: [path("id", "Asset id")],
        get: op({
          summary: "What an asset is and may be used for",
          scope: "read",
          description:
            "Title, credit, tags, effective field values, rights, provenance, what supersedes it, its URLs, the " +
            "transforms it allows and ready-made rendition URLs. Whether a particular use is allowed: POST /api/v1/check.",
          ok: [200, "The description", S.Description],
        }),
      },
      "/api/v1/assets/{id}/signed-url": {
        parameters: [path("id", "Asset id")],
        post: op({
          summary: "A signed URL to an asset",
          scope: "write",
          description:
            "Asset bytes are private: /a/{id} serves people who can see the asset. A signed URL lets anyone who holds " +
            "it in until it expires, originals, renditions and downloads alike, while the asset may be used. Takes " +
            "share on it; only an approved, unexpired asset out of embargo. To serve it to anyone for good, PATCH it " +
            "`public: true` instead.",
          body: S.SignedUrlInput,
          ok: [200, "The URL", data(S.SignedUrl)],
        }),
      },
      "/api/v1/collections": {
        get: op({ summary: "List collections", scope: "read", ok: [200, "Collections", data(z.array(S.Collection))] }),
        post: op({
          summary: "Create a collection",
          scope: "write",
          body: S.CollectionCreate,
          ok: [201, "Created", data(S.Collection)],
        }),
      },
      "/api/v1/collections/{id}": {
        parameters: [path("id", "Collection id")],
        get: op({ summary: "Fetch a collection", scope: "read", ok: [200, "The collection", data(S.Collection)] }),
        patch: op({
          summary: "Edit a collection",
          scope: "write",
          body: S.CollectionPatch,
          ok: [200, "The collection", data(S.Collection)],
        }),
        delete: op({ summary: "Delete a collection; its assets stay", scope: "write", ok: [200, "Deleted", S.Deleted] }),
      },
      "/api/v1/collections/{id}/assets": {
        parameters: [path("id", "Collection id")],
        post: op({
          summary: "Add and remove members",
          scope: "write",
          body: S.MembersChange,
          ok: [200, "Done", data(z.object({ ok: z.literal(true) }))],
        }),
      },
      "/api/v1/fields": {
        get: op({ summary: "The custom field schema", scope: "read", ok: [200, "Fields", data(z.array(S.FieldDef))] }),
        post: op({ summary: "Define a field", scope: "write", body: S.FieldDefInput, ok: [201, "Created", data(S.FieldDef)] }),
      },
      "/api/v1/fields/{key}": {
        parameters: [path("key", "Field key")],
        patch: op({ summary: "Edit a field", scope: "write", body: S.FieldDefPatch, ok: [200, "The field", data(S.FieldDef)] }),
        delete: op({
          summary: "Delete a field and every value stored under it",
          scope: "write",
          ok: [200, "Deleted", S.Deleted],
        }),
      },
      "/api/v1/activity": {
        get: op({
          summary: "Who did what",
          scope: "read",
          description:
            "Newest first: assets added, suggested, approved, rejected and deleted, tags suggested, and brand rule " +
            "changes (one per brand version). An actor is an API key's name, or `web` for the app.",
          query: {
            before: { schema: { type: "string", format: "date-time" }, description: "Only before this time: the previous page's `next`" },
            limit: { schema: { type: "integer", minimum: 1, maximum: 100, default: 50 }, description: "Page size" },
          },
          ok: [200, "Activity", S.Activity],
        }),
      },
      "/api/v1/catalog": {
        get: op({
          summary: "Search the catalog",
          scope: "read",
          description:
            "Every type at once, in every project of the organization you reach: assets, collections, brands, portals, " +
            "and brands' rules and pages. `q` takes free words and the filters inline (`logo status:current type:asset`); " +
            "each filter is also a parameter. Counts per type and project; replaced, archived and expired matches are " +
            "counted in `hidden` unless `status` asks for them.",
          query: {
            q: { schema: str, description: "Free words and inline filters" },
            type: { schema: { type: "string", enum: [...CATALOG_TYPES] }, description: "Repeat for several" },
            project: { schema: str, description: "A project's slug" },
            status: { schema: { type: "string", enum: [...CATALOG_STATUSES] }, description: "Repeat for several" },
            tag: { schema: str, description: "Carrying this tag" },
            uses: { schema: str, description: "Only what is downstream of this address or id" },
            usedby: { schema: str, description: "Only what is upstream of this address or id" },
            admin: { schema: str, description: "`me`: what you hold Admin on directly" },
            limit: { schema: { type: "integer", minimum: 1, maximum: 100, default: 30 }, description: "Page size" },
            cursor: { schema: { type: "integer", minimum: 0 }, description: "The previous page's `next`" },
          },
          ok: [
            200,
            "Results",
            z.object({
              query: z.string(),
              total: z.number().int(),
              counts: z.record(z.string(), z.number().int()),
              projects: z.array(z.object({ slug: z.string(), name: z.string(), count: z.number().int() })),
              items: z.array(CatalogItem),
              hidden: z.object({ count: z.number().int(), example: z.string().nullable() }),
              next: z.number().int().nullable(),
            }),
          ],
        }),
      },
      "/api/v1/catalog/tree": {
        get: op({
          summary: "The catalog's tree",
          scope: "read",
          description: "Every project you reach, its objects and their parts (a part names its object in `parent`), replaced versions aside: what the explorer lists.",
          ok: [200, "Projects", z.object({ projects: z.array(z.object({ id: z.uuid(), slug: z.string(), name: z.string(), role: z.string().nullable(), objects: z.array(CatalogItem) })) })],
        }),
      },
      "/api/v1/catalog/shared": {
        get: op({
          summary: "What is shared into this project",
          scope: "read",
          description: "Brands, collections and assets other projects of the organization shared into this one: each as it is at home, `sharedFrom` naming it.",
          ok: [200, "Shared objects", data(z.array(CatalogItem.extend({ sharedFrom: z.object({ id: z.uuid(), name: z.string() }) })))],
        }),
      },
      "/api/v1/catalog/{ref}": {
        parameters: [catalogRef],
        get: op({
          summary: "Describe a catalog object",
          scope: "read",
          ok: [
            200,
            "The object",
            CatalogItem.extend({
              usedBy: z.array(CatalogItem),
              usedByCount: z.number().int(),
              lineage: z.object({ up: z.number().int(), down: z.number().int() }),
              sharedWith: z.array(z.object({ grant: z.uuid(), project: z.object({ id: z.uuid(), slug: z.string(), name: z.string() }), role: z.string() })),
              open: z.string().describe("Where the app shows it"),
            }),
          ],
        }),
      },
      "/api/v1/catalog/{ref}/lineage": {
        parameters: [catalogRef],
        get: op({
          summary: "What it comes from and what uses it",
          scope: "read",
          description:
            "Hop by hop, through what you can reach only: `unseen` counts what you can't. Each node says how many edges " +
            "it has each way (`up`, `down`), so a client can expand it. `impact` is what changing it reaches.",
          query: {
            direction: { schema: str, description: "up, down, or up,down (the default)" },
            depth: { schema: { type: "integer", minimum: 1, maximum: 6, default: 3 }, description: "Hops each way" },
          },
          ok: [
            200,
            "Lineage",
            z.object({
              root: z.uuid(),
              nodes: z.array(
                CatalogItem.extend({
                  up: z.number().int(),
                  down: z.number().int(),
                  license: z.string().nullable().optional().describe("An asset's license (rights.license); absent on other types"),
                  versions: z.number().int().optional().describe("How many versions an asset's stack holds; `release` is which one this is"),
                }),
              ),
              edges: z.array(z.object({ from: z.uuid(), to: z.uuid(), kind: z.string(), via: z.string().nullable() })),
              unseen: z.number().int(),
              impact: z.object({ things: z.number().int(), projects: z.number().int(), line: z.string() }),
            }),
          ],
        }),
      },
      "/api/v1/catalog/{ref}/access": {
        parameters: [catalogRef],
        get: op({
          summary: "Who can reach it, and why",
          scope: "read",
          query: { who: { schema: str, description: "One person, by id or email" } },
          ok: [
            200,
            "Holders",
            z.object({
              id: z.uuid(),
              name: z.string(),
              private: z.boolean(),
              holders: z.array(z.object({ kind: z.string(), who: z.string(), role: z.string(), scope: z.string().nullable(), via: z.string() })),
              on: z
                .object({ type: z.enum(["asset", "brand", "collection"]), id: z.uuid(), name: z.string() })
                .nullable()
                .describe("What takes a grant here (a rule's or a page's brand); POST /api/v1/grants with it. Null for a portal"),
              granted: z
                .array(z.object({ grant: z.uuid(), kind: z.enum(["person", "group"]), id: z.string(), who: z.string(), scope: z.string() }))
                .describe("The grants made on it, each changed with POST /api/v1/grants or taken back with DELETE /api/v1/grants/{grant}"),
            }),
          ],
        }),
      },
      "/api/v1/catalog/{ref}/activity": {
        parameters: [catalogRef],
        get: op({
          summary: "What happened to it",
          scope: "read",
          ok: [200, "Activity", data(z.array(z.object({ at: z.string(), who: z.string(), what: z.string(), agent: z.boolean() })))],
        }),
      },
      "/api/v1/sites/{id}/uses": {
        parameters: [path("id", "An external site's id")],
        post: {
          ...op({
            summary: "Record what an external site uses",
            scope: "write",
            description:
              "For a site of kind external, hosted elsewhere: its files as a zip (`Content-Type: application/zip`), read as a deployment's " +
              "are and not stored, and the components its artbucket.site.json names (`components`: addresses, or { component, fingerprint } " +
              "to name the version whose code it has). Kept as the site's live record: in lineage, in Fixes, and re-checked daily. `problems` " +
              "says what of it may no longer be used. artbucket site scan does all of it from CI.",
            query: {
              commit: { schema: str, description: "The commit scanned, when CI says" },
              ref: { schema: str, description: "The branch or tag of that commit" },
            },
            ok: [200, "Recorded", data(Deployment)],
          }),
          requestBody: { required: true, content: { "application/zip": { schema: { type: "string", format: "binary" } } } },
        },
      },
      "/api/v1/components": {
        get: op({
          summary: "Components",
          scope: "read",
          description:
            "Every component the project's Storybooks show now, at its current version: one per Storybook title, read from the index.json of each " +
            "Storybook deployed to a site, with a new version whenever a deploy changes it.",
          ok: [200, "Components", data(z.array(S.ComponentRow))],
        }),
      },
      "/api/v1/components/{ref}": {
        parameters: [catalogRef],
        get: op({
          summary: "A component's versions",
          scope: "read",
          description:
            "Every version of a component at its mount, newest first, each with its story's preview while a kept build holds it and the sites " +
            "whose artbucket.site.json names it in `components`.",
          ok: [200, "Component", data(S.ComponentDetail)],
        }),
      },
      "/api/v1/searches": {
        get: op({ summary: "Saved searches", scope: "read", ok: [200, "Saved searches", data(z.array(S.SavedSearch))] }),
        post: op({ summary: "Save a search", scope: "write", body: S.SaveSearch, ok: [201, "Saved", data(S.SavedSearch)] }),
      },
      "/api/v1/searches/{id}": {
        parameters: [path("id", "Saved search id")],
        delete: op({ summary: "Forget a saved search", scope: "write", ok: [200, "Deleted", S.Deleted] }),
      },
      "/api/v1/brand/rules": {
        get: op({
          summary: "Brand rules",
          scope: "read",
          description:
            "The canon, as structured records: `color.primary`, `logo.neverDo`, `type.scale`. Without `context`, " +
            "every rule and its context variants. With one, one rule per key: the context's own where it has one, " +
            "the default otherwise.",
          query: {
            brand: { schema: str, description: "A brand's slug; the default brand when left out" },
            context: { schema: str, description: "A slug, e.g. instagram-story or dark-background" },
            asset: { schema: { type: "string", format: "uuid" }, description: "Only the rules that point at this asset" },
            version: { schema: str, description: "live: the release readers see, with only the files that may leave the team; a number: that release. The draft without it" },
          },
          ok: [200, "Rules, and the contexts in use", S.BrandRules],
        }),
        post: op({
          summary: "Add a brand rule",
          scope: "write",
          description:
            "One per key and context; 409 when it exists. `value` must match `type`. `?brand=` picks the brand; " +
            "the default otherwise. Every change to rules lands in the brand's history.",
          query: { brand: { schema: str, description: "A brand's slug" } },
          body: S.RuleInput,
          ok: [201, "Created", data(S.BrandRule)],
        }),
        patch: op({
          summary: "Set brand rules in one go",
          scope: "write",
          description:
            "The MCP tool set_rules. Each of `set` is made, or changes the rule with its key and context (its type " +
            "can't change: remove it first); each of `remove` goes, a key without a context with every context " +
            "version. All or none, checked together, so a gradient and the colors it names can arrive at once: a 422 " +
            "lists every problem with its path, e.g. `set[0].spec: ...`. One change in the brand's history.",
          query: { brand: { schema: str, description: "A brand's slug; the default brand when left out" } },
          body: S.RuleBatch,
          ok: [
            200,
            "What changed, each as key (context)",
            data(z.object({ brand: z.string(), created: z.array(z.string()), updated: z.array(z.string()), removed: z.array(z.string()) })),
          ],
        }),
      },
      "/api/v1/brand/rules/order": {
        put: op({
          summary: "Reorder brand rules",
          scope: "write",
          description: "Rules appear in this order within their section. A key's context versions move with it.",
          query: { brand: { schema: str, description: "A brand's slug" } },
          body: S.RuleOrder,
          ok: [200, "Done", data(z.object({ ok: z.literal(true) }))],
        }),
      },
      "/api/v1/brand/rules/{id}": {
        parameters: [path("id", "Rule id")],
        patch: op({
          summary: "Edit a brand rule",
          scope: "write",
          description: "A new `key` renames the rule and its context versions. The type never changes: delete and recreate.",
          body: S.RulePatch,
          ok: [200, "The rule", data(S.BrandRule)],
        }),
        delete: op({ summary: "Delete a brand rule", scope: "write", ok: [200, "Deleted", S.Deleted] }),
      },
      "/api/v1/brands": {
        get: op({ summary: "Brands, the default first", scope: "read", ok: [200, "Brands", data(z.array(S.Brand))] }),
        post: op({
          summary: "Create a brand",
          scope: "write",
          description:
            "Empty, or `from` another brand's current rules, a public BrandHub brand's release, a `template`, or an AdCP " +
            "brand.json: a `domain`'s (https://{domain}/.well-known/brand.json, following its authoritative_location and a " +
            "house portfolio's brand_refs, https only) or a `brandJson` document. From a brand.json, its colors, type, " +
            "logos, voice and more become rules, its logos and font files are ingested from their URLs, and the brand " +
            "keeps its domain (a template's too); `skipped` and `dropped` say what was left out. `publish` releases it and `visibility: " +
            "public` lists it on BrandHub in the same call (both take share on the project); if either fails, no brand " +
            "is made. Its history starts at version 1.",
          body: S.BrandCreate,
          ok: [201, "Created", data(S.BrandMade)],
        }),
      },
      "/.well-known/brand.json": {
        get: op({
          summary: "A verified domain's brand.json",
          scope: "public",
          description:
            "On an organization's verified domain, where AdCP's agents look: an Authoritative Location Redirect to its brand's " +
            "brand.json on BrandHub. Its public brands (on a portal's domain, those the portal shows): the one whose domain " +
            "the host proves, else the only one, else the default one; with several and none of those, a House Portfolio of " +
            "them, inline. 404 on any other host, or with nothing public.",
          ok: [200, "An AdCP brand.json", z.record(z.string(), z.unknown())],
        }),
      },
      "/api/v1/brand-json": {
        get: op({
          summary: "Read a domain's brand.json",
          scope: "write",
          description:
            "What POST /brands with `domain` would make, before making it: each brand the domain's AdCP brand.json holds " +
            "(a house portfolio's, its brand_refs read at their own domains), with its colors, faces, logo count and what " +
            "has no place in the rules, and the one `pick`ed when no `brand` is named.",
          query: { domain: { schema: str, description: "A domain, e.g. acme.com" } },
          ok: [200, "What it holds", data(S.BrandJsonPreview)],
        }),
      },
      "/api/v1/brands/{slug}": {
        parameters: [path("slug", "Brand slug")],
        get: op({ summary: "Fetch a brand", scope: "read", ok: [200, "The brand", data(S.Brand)] }),
        patch: op({
          summary: "Rename a brand, or make it the default",
          scope: "write",
          body: S.BrandPatch,
          ok: [200, "The brand", data(S.Brand.omit({ rules: true }))],
        }),
        delete: op({
          summary: "Delete a brand with its rules and history",
          scope: "write",
          description: "Not the default: make another brand the default first.",
          ok: [200, "Deleted", S.Deleted],
        }),
      },
      "/api/v1/brands/{slug}/status": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "A brand's launch checklist and Brand Agent Score",
          scope: "read",
          description:
            "The steps every brand takes before it is worth sharing, in order: colors, typefaces, logo and voice in " +
            "the rules, pages worth reading, a publish readers see, and a portal. `next` is the first step not done. " +
            "`score` is the Brand Agent Score, 0 to 100, and each step's `points` what it adds once done.",
          ok: [200, "The checklist", data(S.BrandStatus)],
        }),
      },
      "/api/v1/brands/{slug}/insights": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "A brand's signals",
          scope: "write",
          description:
            "Over the last 30 days: reads of its BrandHub files (brand.json, llms.txt, tokens), and views of its pages on portals. " +
            "Fetches and checks name a file, so the brand's are the files its rules held in its recent releases: from them, this " +
            "week's answers and refusals, and release adoption, the fetches since the latest release on it or on an older one.",
          ok: [200, "The signals", data(S.BrandInsights)],
        }),
      },
      "/api/v1/brands/{slug}/assets": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "The files a brand uses",
          scope: "read",
          description:
            "Its rules' files, in the rules' order, then the ones its pages show (a cover, an image, a video, a file), " +
            "each with the rules and pages it is in. Only what the caller may see.",
          ok: [200, "Its files", data(z.array(S.BrandAsset))],
        }),
      },
      "/api/v1/brands/{slug}/versions": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "A brand's history",
          scope: "read",
          description:
            "Newest first. Every change is recorded; changes by the same actor within ten minutes extend one " +
            "version, as in a shared doc, unless it has been named.",
          ok: [200, "Versions, without their rules", data(z.array(S.VersionMeta))],
        }),
      },
      "/api/v1/brands/{slug}/versions/{number}": {
        parameters: [path("slug", "Brand slug"), path("number", "Version number")],
        get: op({
          summary: "One version, and what changed",
          scope: "read",
          description:
            "The rules as they were. `diff` goes from the version before (or `against`) to this one; with " +
            "`against=current`, from this one to now.",
          query: { against: { schema: str, description: 'A version number, or "current"' } },
          ok: [200, "The version", data(S.Version)],
        }),
        patch: op({
          summary: "Name a version",
          scope: "write",
          description: "A named version is a checkpoint: later edits start a new version instead of extending it.",
          body: S.VersionPatch,
          ok: [200, "The version", data(S.VersionMeta)],
        }),
      },
      "/api/v1/brands/{slug}/versions/{number}/restore": {
        parameters: [path("slug", "Brand slug"), path("number", "Version number")],
        post: op({
          summary: "Restore a version",
          scope: "write",
          description: "Replaces the brand's rules with the version's. The restore is a new version, so it can be undone.",
          ok: [200, "Restored", data(S.Restored)],
        }),
      },
      "/api/v1/brands/{slug}/pages": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "A brand's pages",
          scope: "read",
          description: "In order, with their tree fields, how many sections each has and the keys of the rules they show. GET one for its sections.",
          ok: [200, "Pages", data(z.array(S.PageSummary))],
        }),
        post: {
          ...op({
            summary: "Lay out pages from the rules",
            scope: "write",
            description:
              "For a brand with no pages: an overview, then a page per group of rules, each in the templates it fits. " +
              "A start to edit from; 409 when the brand has pages. With `set`, one topic's pages (Our X, Using X, In " +
              "product, In marketing, Best practices, Showcase) go in beside the pages there are, under `parent`; 409 " +
              "only when one of their slugs is taken.",
            ok: [
              201,
              "The pages made",
              data(z.object({ brand: z.string(), pages: z.array(z.object({ slug: z.string(), title: z.string(), sections: z.number().int() })) })),
            ],
          }),
          // `set` is optional, so the body may be left out.
          requestBody: { required: false, content: json(S.GeneratePagesInput, "input") },
        },
      },
      "/api/v1/brands/{slug}/pages/{page}": {
        parameters: [path("slug", "Brand slug"), path("page", "The page's slug, e.g. logo")],
        get: op({
          summary: "A brand page",
          scope: "read",
          description:
            "The page, the rules its sections show resolved for `context`, the keys whose rule has gone (`missing`), " +
            "what a reader would trip on (`warnings`), the page as Markdown, and `url`, where a member reads it in the " +
            "app. A slug it had before a rename finds it too.",
          query: { context: { schema: str, description: "Resolve its rules for this context, e.g. dark-background" } },
          ok: [200, "The page", data(S.PageRead)],
        }),
        put: op({
          summary: "Save a page whole",
          scope: "write",
          description:
            "Makes the page, or replaces its title and every section, top to bottom. A page field left out keeps its " +
            "value; null clears it. Sections keep their ids; new ones get one. Each section is checked against its own " +
            "template (GET /api/v1/brand/templates), its keys against the rules and its assets against the library: a " +
            "422 lists every problem with its path, e.g. `sections[1].props.chanel: Unrecognized key`. A slug that " +
            "isn't one is a 422 too. A draft until the brand is published.",
          body: S.PageInput,
          header: ifMatch,
          ok: [201, "Made", data(S.PageSaved)],
          extra: { 200: { description: "Replaced", content: json(data(S.PageSaved)) }, 409: stale },
        }),
        patch: op({
          summary: "Edit a page an operation at a time",
          scope: "write",
          description:
            "`ops` apply in order: `add`, `update`, `move` and `remove` sections, and `page` for its own fields. " +
            "`page` with `slug` renames it: the old slug becomes an alias that still finds it, and the pages under it " +
            "follow. All or none: a 422 lists every problem with its path, e.g. `ops[0].section.props.chanel: Unrecognized key`.",
          body: S.PageEdit,
          header: ifMatch,
          ok: [200, "The page", data(S.PageSaved.omit({ created: true }))],
          extra: { 409: stale },
        }),
        delete: op({ summary: "Delete a page", scope: "write", description: "409 while pages sit under it: move or delete them first.", ok: [200, "Deleted", S.Deleted] }),
      },
      "/api/v1/brands/{slug}/theme": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "A brand's theme",
          scope: "read",
          description:
            "How its pages look beyond what the rules say: which rule plays which part (accent, surface, ink, faces, " +
            "logo) and the page's measure, rhythm and chrome, with the look they give. Every ink is graded on its " +
            "ground in `checks`: a pair under its need (4.5:1 for text, 3:1 for marks) falls back to a color that " +
            "reads and is a warning. So is a setting whose rule has gone since, and the default is used.",
          ok: [200, "The theme", data(S.ThemeView)],
        }),
        patch: op({
          summary: "Change a brand's theme",
          scope: "write",
          description:
            "Merges: a key left out keeps its value, null clears it. A color setting names a color rule, a font setting " +
            "a font rule, `logo` a rule with a picture and `device` an image asset: a 422 names each that doesn't, with " +
            "its path. Answers with the look and its `checks`, as GET does. A draft in the brand's history until it is published.",
          body: S.ThemePatch,
          ok: [200, "The theme", data(S.ThemeView)],
        }),
      },
      "/api/v1/brands/{slug}/view": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "A brand page, ready to read",
          scope: "read",
          description:
            "A page of the draft as readers with every door open see it: the nav (pages above a reader's level listed " +
            "with a lock), the page's sections, every context version of the rules they show, the assets they name " +
            "that may be used, and each collection section's assets. No `page`: the first. A slug it had before a " +
            "rename gives the page with `redirect` set. `theme` is the look, derived and graded, as GET theme gives it. " +
            "`edit=1` takes write, and adds hidden pages and sections, `warnings` (theme pairs that fell back among " +
            "them) and `missing`. `version=live` reads the release readers see instead, with `version` set; 404 before the first.",
          query: {
            page: { schema: str, description: "The page's slug; the first page when left out" },
            context: { schema: str, description: "The context the reader starts in, e.g. dark-background" },
            lang: { schema: str, description: "The reader's language" },
            edit: { schema: { type: "string", enum: ["1"] }, description: "1: as the builder sees it" },
            version: { schema: { type: "string", enum: ["draft", "live"] }, description: "live: the released brand; the draft when left out" },
            in: { schema: str, description: "A collection section's id, whose assets `find` narrows" },
            find: { schema: str, description: "Words a reader searches that collection section for" },
          },
          ok: [200, "The page", data(S.PageView)],
        }),
      },
      "/api/v1/brands/{slug}/comments": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "Review comments on a brand's pages",
          scope: "read",
          description:
            "Threads, each a first comment with its replies (oldest first): open ones first, the one that moved last on " +
            "top, then resolved ones, the last resolved first. A comment is on a page, or on one section of it by the " +
            "section's id; `page` is the page's slug now, so comments follow a rename. A section deleted since leaves its " +
            "comments on the page. Comments are never published and never in the brand's history. `mine`: the caller wrote it.",
          query: { page: { schema: str, description: "That page's only; a slug it had before a rename finds it too" } },
          ok: [200, "Threads", data(z.array(S.CommentThread))],
        }),
        post: op({
          summary: "Comment on a brand page, or reply",
          scope: "propose",
          description:
            "`page` (and `section`, a section's id on it) starts a thread; a page or section that isn't there is a 404. " +
            "`parent` replies in a thread instead, on its page and section; a reply to a reply joins its thread, and a " +
            "reply to a resolved thread reopens it. Takes propose on the project.",
          body: S.CommentCreate,
          ok: [201, "The comment", data(S.Comment)],
        }),
      },
      "/api/v1/brands/{slug}/comments/{id}": {
        parameters: [path("slug", "Brand slug"), path("id", "The comment's id")],
        patch: op({
          summary: "Edit a comment, or resolve its thread",
          scope: "propose",
          description:
            "`body` changes the text, of your own comment only, and sets `editedAt`. `resolved` resolves the thread or " +
            "reopens it, on a thread's first comment (a reply is a 422); anyone who may comment may. Resolving a " +
            "resolved thread keeps who resolved it first.",
          body: S.CommentPatch,
          ok: [200, "The comment", data(S.Comment)],
        }),
        delete: op({
          summary: "Delete a comment",
          scope: "propose",
          description: "Your own, or anyone's with write on the project. A thread's first comment takes its replies with it.",
          ok: [200, "Deleted", S.Deleted],
        }),
      },
      "/api/v1/brands/{slug}/updates": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "What's new in a brand",
          scope: "read",
          description:
            "Its latest publishes, newest first, up to 20: each one's note and picture, and what it changed for readers " +
            "since the publish before it (edits between two publishes are passed over): rules by key, and pages readers " +
            "can reach, a hidden one left out.",
          ok: [200, "Its publishes", data(z.array(S.Update))],
        }),
      },
      "/api/v1/brands/{slug}/publish": {
        parameters: [path("slug", "Brand slug")],
        post: {
          ...op({
            summary: "Publish a brand",
            scope: "write",
            description:
              "Its latest version, rules, pages and theme, becomes the published one, and the next edit starts a new " +
              "version. `note` says what changed, for readers, with `image` beside it. With nothing changed since the " +
              "last publish, it answers `unchanged: true` and publishes nothing. Takes share on the project.",
            ok: [200, "The published version", data(S.Published)],
          }),
          // Everything in it is optional, so the body may be left out.
          requestBody: { required: false, content: json(S.PublishInput, "input") },
        },
      },
      "/api/v1/brands/{slug}/hub": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "A brand on BrandHub",
          scope: "read",
          description:
            "Every published brand is on BrandHub at {org}/{brand}, private by default: its project's people see it, " +
            "signed in. Public, anyone and any agent reads its latest publish, as a page, llms.txt, brand.json and design " +
            "tokens. `portals`: the portals it could link as its guidelines; null without the right to manage portals.",
          ok: [200, "The brand on BrandHub", data(S.BrandHubView)],
        }),
        patch: op({
          summary: "Make a brand public or private",
          scope: "write",
          description:
            "`visibility: public` shows its latest publish on BrandHub to anyone; it takes a publish, and a slug no other " +
            "public brand of the organization has. `portal` picks the portal linked as its guidelines. Takes share on the project.",
          body: S.HubPatch,
          ok: [200, "The brand on BrandHub", data(S.BrandHub)],
        }),
      },
      "/api/v1/brands/{slug}/files": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "A brand as files",
          scope: "read",
          description:
            "Brand as code: the brand as YAML for a Git repository. `brand.yaml` (slug, name, theme, the order of `rules/`, " +
            "the page tree), `rules/{group}.yaml` (the rules whose key starts with the group), `pages/{slug}.yaml` " +
            "(a page's fields and sections). Every default is left out, so the same brand is always the same bytes. " +
            "Assets the repository holds are named by path under `assets/`, the rest by id; `assets=files` gives " +
            "every asset a path, to fetch from `assets[path].url` and add beside the files.",
          query: { assets: { schema: { type: "string", enum: ["ids", "files"] }, description: "files: every asset as a file under assets/" } },
          ok: [200, "The files", data(S.BrandExport)],
        }),
      },
      "/api/v1/brands/{slug}/files/export": {
        parameters: [path("slug", "Brand slug")],
        post: op({
          summary: "A brand as files, keeping the repository's",
          scope: "read",
          description:
            "As GET .../files, given the repository's files as they are in `previous`: a file that says the same as " +
            "what would be written is answered as it was written, comments and all, so a sync commits only what changed.",
          body: S.BrandExportInput,
          ok: [200, "The files", data(S.BrandExport)],
        }),
      },
      "/api/v1/brands/{slug}/files/import": {
        parameters: [path("slug", "Brand slug")],
        post: op({
          summary: "Take a brand from its files",
          scope: "write",
          description:
            "The brand's rules, pages, theme and name as the files say them, in one version of its history. With a " +
            "source that remembers what both sides last agreed, what changed here since is kept: the files win only " +
            "where both changed the same rule, page or setting, and `conflicts` names each. Files under `assets/` are " +
            "named in `assets` by id or by the SHA-256 of their bytes; a 422 lists every problem at its file and line " +
            "(`detail.errors`) and the files to upload first (`detail.missing`); a `brand.yaml` whose `slug` names another " +
            "brand is one. `dryRun` answers what would change. " +
            "`pending`: the brand still holds changes the files lack, to export back. Takes setup on the project.",
          body: S.BrandImportInput,
          ok: [200, "What changed", data(S.BrandImport)],
          extra: { 422: { description: "Problems in the files", content: json(z.object({ error: z.object({ code: z.string(), message: z.string(), detail: S.FileProblems }) })) } },
        }),
      },
      "/api/v1/brands/{slug}/source": {
        parameters: [path("slug", "Brand slug")],
        get: op({
          summary: "Where a brand's files live",
          scope: "read",
          description:
            "The repository, branch and folder, the commit both sides last agreed at, and `pending` when the brand changed " +
            "here since; `source` is null when it lives here alone. `connect`: where this server connects a repository.",
          ok: [200, "The source", data(S.BrandSourceView)],
        }),
        put: op({
          summary: "Say where a brand's files live",
          scope: "write",
          description:
            "Moving it to another repository, branch or folder forgets what was agreed: the next import takes the files " +
            "whole. After pushing an export, send the files pushed as `synced` with their commit: they become what both " +
            "sides agree on. Takes setup on the project.",
          body: S.BrandSourceInput,
          ok: [200, "The source", data(S.BrandSource)],
        }),
        delete: op({ summary: "Keep a brand here alone", scope: "write", description: "Its repository is left as it is.", ok: [204, "Done"] }),
      },
      "/api/v1/brands/{slug}/previews": {
        parameters: [path("slug", "Brand slug")],
        post: op({
          summary: "Preview a proposed change",
          scope: "write",
          description:
            "A pull request's files as the brand's site, at a link that needs no account, and what they would change " +
            "of the brand as it stands. Checked as an import is. One preview per `ref`: saving again keeps its link. " +
            "It opens for 30 days after its last save.",
          body: S.BrandPreviewInput,
          ok: [200, "The preview", data(S.BrandPreview)],
        }),
        delete: op({
          summary: "Close a preview",
          scope: "write",
          query: { ref: { schema: { type: "string" }, description: "The preview's ref, e.g. pull/12" } },
          ok: [204, "Done"],
        }),
      },
      "/api/v1/previews/{token}": {
        parameters: [path("token", "The preview's token, from its link")],
        get: op({
          summary: "A page of a preview",
          scope: "public",
          description:
            "What a preview's link shows (POST .../previews): a page of the brand as a proposed change's files say it, " +
            "as GET .../view gives a page of the draft, every page open, assets signed. A 404 once it has closed.",
          query: {
            page: { schema: str, description: "The page's slug; the first page when left out" },
            context: { schema: str, description: "The context the reader starts in" },
            lang: { schema: str, description: "The reader's language" },
          },
          ok: [200, "The page", data(z.object({ preview: S.PreviewMeta, view: S.PageView }))],
        }),
      },
      "/api/v1/me": {
        get: op({
          summary: "Who is calling",
          scope: "any",
          description:
            "The person or key, the project this request acts in (a key's own; for a person, the one in the " +
            "`ab_project` cookie if they can open it), the scope there and on its organization, every project " +
            "they can switch to, and how one signs in here.",
          ok: [200, "You", data(S.Me)],
        }),
      },
      "/api/v1/me/digest": {
        get: op({
          summary: "Your weekly digest",
          scope: "any",
          description: "Whether you get the weekly digest: a person signed in, not a key. On unless you turned it off; it goes to a project's editors and admins only.",
          ok: [200, "Your setting", data(S.DigestSetting)],
        }),
        patch: op({ summary: "Turn your weekly digest on or off", scope: "any", description: "A person signed in, not a key.", body: S.DigestSetting, ok: [200, "Saved", data(S.DigestSetting)] }),
      },
      "/api/v1/unsubscribe/{token}": {
        parameters: [path("token", "The token in the weekly digest's unsubscribe link")],
        post: op({
          summary: "Unsubscribe from the weekly digest",
          scope: "public",
          description: "What the digest's own link does, without signing in: the token names the person. A 404 when it isn't a token of this server's.",
          ok: [200, "Turned off", data(S.DigestSetting)],
        }),
      },
      "/api/v1/organizations": {
        get: op({ summary: "Your organizations", scope: "any", ok: [200, "Organizations you have a grant in", data(z.array(S.Organization))] }),
        post: op({
          summary: "Make an organization",
          scope: "any",
          description: "With a first project, My First Project. Needs a signed-in person, who becomes its admin.",
          body: S.CreateOrganization,
          ok: [201, "Made", data(S.OrganizationCreated)],
        }),
      },
      "/api/v1/organizations/{id}": {
        parameters: [path("id", "Organization id")],
        patch: op({ summary: "Rename the organization", scope: "any", description: "Admin on the organization.", body: S.OrganizationPatch, ok: [200, "Renamed", data(S.Organization)] }),
        delete: op({
          summary: "Delete the organization",
          scope: "any",
          description:
            "With its projects and everything in them, its grants, invitations and settings; its files go with the next " +
            "sweep. Admin on the organization. Not the server's only one.",
          ok: [200, "Deleted", S.Deleted],
        }),
      },
      "/api/v1/usage": {
        get: op({
          summary: "Usage and limits",
          scope: "any",
          description: "What the organization uses, the limits its server's operator set, and 30 days of delivery traffic. Admin on the organization.",
          ok: [200, "Usage", data(S.Usage)],
        }),
      },
      "/api/v1/insights": {
        get: op({
          summary: "Insights",
          scope: "write",
          description:
            "What the project's events say: brand answers per week, release adoption and who still loads a replaced version, " +
            "the most fetched assets by surface, searches that found nothing, the use-check log (refusals by reason, what was offered and whether it was taken), " +
            "delivery traffic and portal page views. " +
            "Events never hold an IP address, a person's name or a full URL, and never leave this server.",
          ok: [200, "Insights", data(S.Insights)],
        }),
      },
      "/api/v1/fixes": {
        get: op({
          summary: "Fixes: what needs doing",
          scope: "write",
          description:
            "One list of what to act on in the project, from what Insights and the library know: places still loading a replaced version " +
            "(tell them with POST /api/v1/insights/notices), searches that found nothing (ask for the file with an upload link, POST /api/v1/shares) " +
            "and approved assets whose license ends within 30 days, with what replaced them. Each says whether it was done; `open` counts the rest.",
          ok: [200, "Fixes", data(S.Fixes)],
        }),
      },
      "/api/v1/insights/notices": {
        post: op({
          summary: "Tell a place it uses an old version",
          scope: "write",
          description:
            "Email whoever answers for a place in Insights' `stale` list (a host, or an agent's key name) where the current versions are, " +
            "at /c/ links that keep following them. It reaches the people this server knows answer for it (a site of this project's admins, " +
            "the person who connected the agent) and `emails`. Each version and place is told once: a second time is a 409. " +
            "A 422 says why when nobody could be emailed.",
          body: S.InsightNotice,
          ok: [201, "Who it reached, and what it told about", data(S.InsightNoticeSent)],
        }),
      },
      "/api/v1/insights/connections": {
        get: op({
          summary: "Connections: what each agent asked for",
          scope: "write",
          description:
            "Per agent (an API key or OAuth client, by name), over the last 30 days: the MCP tools it called and how many failed, " +
            "the brand contexts it asked for, the uses it was refused and why, and the files it fetched and searches it made. " +
            "A tool call keeps its name and outcome, never its arguments.",
          ok: [200, "Connections", data(S.Connections)],
        }),
      },
      "/api/v1/projects": {
        get: op({
          summary: "Projects in this organization",
          scope: "any",
          description: "Those you can open, with your scope on each; null where a grant inside it is all you have.",
          ok: [200, "Projects", data(z.array(S.ProjectItem))],
        }),
        post: op({
          summary: "Make a project",
          scope: "any",
          description: "A library of its own in the current organization, with a default brand. Admin on the organization.",
          body: S.CreateProject,
          ok: [201, "Made", data(S.ProjectItem)],
        }),
      },
      "/api/v1/projects/{id}": {
        parameters: [path("id", "Project id")],
        patch: op({ summary: "Rename a project", scope: "any", description: "Admin there.", body: S.ProjectPatch, ok: [200, "Renamed", data(S.ProjectItem.omit({ scope: true }))] }),
        delete: op({
          summary: "Delete a project",
          scope: "any",
          description:
            "With its assets, collections, fields, brands, keys and links, at once; its files go with the next sweep, when " +
            "no other project holds the same bytes. Admin on the organization. Not its last project.",
          ok: [200, "Deleted", S.Deleted],
        }),
      },
      "/api/v1/members": {
        get: op({
          summary: "People and their access",
          scope: "admin",
          query: { in: { schema: { type: "string", enum: ["project"] }, description: "Only who can open this project, and invitations into it" } },
          description:
            "Everyone with a grant in the organization, with the grants you may see, and invitations still waiting. " +
            "An organization admin sees every project's grants; a project admin, the organization's and their project's.",
          ok: [200, "Members", S.Members],
        }),
      },
      "/api/v1/grants": {
        post: op({
          summary: "Give a member access, or change it",
          scope: "any",
          description:
            "A scope on the organization (its admins only), a project, a collection or one asset (admins of the " +
            "project), held by a member (`user`) or a group (`group`). Grants add up and reach down. Only for people " +
            "already in the organization; invite anyone else. With `project`, a share: another project of the organization " +
            "reads a brand, collection or asset where it is (admin on it shares it).",
          body: S.GrantInput,
          ok: [
            200,
            "The grant, or the share",
            data(
              z.union([
                S.Grant,
                z.object({ id: z.uuid().nullable(), object: z.string(), project: z.object({ id: z.uuid(), slug: z.string(), name: z.string() }), role: z.literal("Viewer") }),
              ]),
            ),
          ],
        }),
      },
      "/api/v1/grants/{id}": {
        parameters: [path("id", "Grant id")],
        delete: op({ summary: "Take access away", scope: "any", description: "An organization keeps at least one admin.", ok: [200, "Removed", S.Deleted] }),
      },
      "/api/v1/groups": {
        get: op({
          summary: "The organization's groups",
          scope: "any",
          description: "Each with its members and its grants. A grant held by a group is each member's. Admins of the project.",
          ok: [200, "Groups", data(z.array(S.GroupInfo))],
        }),
        post: op({ summary: "Make a group", scope: "any", description: "The organization's admins.", body: S.GroupInput, ok: [201, "Created", data(S.GroupInfo)] }),
      },
      "/api/v1/groups/{id}": {
        parameters: [path("id", "Group id")],
        patch: op({ summary: "Rename a group", scope: "any", body: S.GroupInput, ok: [200, "Renamed", data(z.object({ id: z.uuid(), name: z.string() }))] }),
        delete: op({ summary: "Delete a group", scope: "any", description: "Its grants go with it: members keep what they hold themselves.", ok: [200, "Deleted", S.Deleted] }),
      },
      "/api/v1/groups/{id}/members": {
        parameters: [path("id", "Group id")],
        post: op({
          summary: "Add and remove members",
          scope: "any",
          description: "People of the organization only. Joining a group whose grants make an editor takes a seat.",
          body: S.GroupMembersChange,
          ok: [200, "The group", data(S.GroupInfo)],
        }),
      },
      "/api/v1/automations": {
        get: op({
          summary: "The project's automations",
          scope: "write",
          description:
            "What is sent, by email or a signed webhook, when a brand is released, an asset's license is about to end, governance changes, " +
            "the use check keeps refusing an asset, Fixes finds something new, or a proposal waits in review: those the caller may manage. " +
            "An editor of a brand manages its release automations; every other trigger, and any brand's releases, take admin on the project.",
          ok: [200, "Automations", data(z.array(S.Automation))],
        }),
        post: op({
          summary: "Make an automation",
          scope: "write",
          description:
            "brand.released fires when a brand (`brand`, or any) is released; asset.expiring once per approved asset, " +
            "`days` before its last day of use, and again for a new date. governance fires on each entry of the project's audit log " +
            "and each asset decision (`asset.approved`, `asset.rejected`, `asset.archived`...) that `actions` names, exact or by prefix " +
            "(`share.*`), every one when empty; never on entries outside a project or a private asset's. check.refused fires once per " +
            "asset and window when the use check refused it `times` times within `days` (7 unless said). fix.opened fires once for " +
            "each new thing Fixes lists, of `kind` (stale or gap, or both), first seen since the automation was made. review.waiting " +
            "fires once for each proposal in review `days` or more. email sends to `emails`; webhook POSTs to `url` the run's payload " +
            "(`format` json), a Slack incoming webhook's message (slack) or a Teams workflow's Adaptive Card (teams), signed as " +
            '`Artbucket-Signature: t={unix seconds},v1={hex HMAC-SHA256 of "{t}.{body}"}` with `secret`, which is in this answer ' +
            "only. A delivery that fails is tried again 5 minutes, then an hour later: 3 attempts in all.",
          body: S.AutomationInput,
          ok: [201, "Created, with the webhook's secret", data(S.Automation)],
        }),
      },
      "/api/v1/automations/{id}": {
        parameters: [path("id", "Automation id")],
        patch: op({
          summary: "Change an automation",
          scope: "write",
          description: "What is left out stays. Made a webhook, it gets a secret, in this answer only.",
          body: S.AutomationPatch,
          ok: [200, "Changed", data(S.Automation)],
        }),
        delete: op({ summary: "Delete an automation", scope: "write", description: "Its run log goes with it.", ok: [200, "Deleted", S.Deleted] }),
      },
      "/api/v1/automations/{id}/runs": {
        parameters: [path("id", "Automation id")],
        get: op({
          summary: "An automation's run log",
          scope: "write",
          description: "Its latest 50 runs, newest first: what set each off, and every attempt at delivering it, with the webhook's status or the error.",
          ok: [200, "Runs", data(z.array(S.AutomationRun))],
        }),
      },
      "/api/v1/automations/{id}/test": {
        parameters: [path("id", "Automation id")],
        post: op({
          summary: "Send a test",
          scope: "write",
          description:
            "Send it now, on or off, with a sample event: for brand.released its brand's latest release (the default brand's for any brand), " +
            "for asset.expiring the approved asset whose license ends soonest, else the newest; for governance the latest audit entry it takes, " +
            "else one made up; for check.refused that asset; for fix.opened the first open Fix of its kind, else a made-up search; for " +
            "review.waiting the oldest proposal, else the oldest asset. What it sends says `test: true`. " +
            "One attempt, never tried again, kept in the run log marked as a test. A 422 when there is nothing to make a sample from.",
          ok: [201, "The run, delivered or failed", data(S.AutomationRun)],
        }),
      },
      "/api/v1/invitations": {
        post: op({
          summary: "Invite someone",
          scope: "any",
          description:
            "A grant waiting for whoever holds the link: they make an account or sign in, and have it. The `url` is " +
            "in this response only. It works once, for seven days. Same rules as giving a grant.",
          body: S.InvitationInput,
          ok: [201, "The invitation, with its link", data(S.InvitationCreated)],
        }),
      },
      "/api/v1/invitations/{id}/resend": {
        parameters: [path("id", "Invitation id")],
        post: op({
          summary: "Send an invitation again",
          scope: "any",
          description: "A new link and a new week; the old link stops working. Emailed when the organization can send email. The `url` is in this response only.",
          ok: [200, "The invitation, with its new link", data(S.InvitationCreated)],
        }),
      },
      "/api/v1/invitations/{id}": {
        parameters: [path("id", "Invitation id")],
        delete: op({ summary: "Withdraw an invitation", scope: "any", ok: [200, "Withdrawn", S.Deleted] }),
      },
      "/api/v1/invite/{token}": {
        parameters: [path("token", "From the invitation link")],
        get: op({ summary: "What an invitation offers", scope: "public", ok: [200, "The invitation", data(S.InvitationInfo)] }),
        post: op({ summary: "Accept an invitation", scope: "any", description: "As the signed-in person.", ok: [200, "Accepted", data(S.Accepted)] }),
      },
      "/api/v1/shares": {
        get: op({ summary: "Share links", scope: "write", description: "The project's, on what you may share.", ok: [200, "Links", data(z.array(S.Share))] }),
        post: op({
          summary: "Make a share link",
          scope: "write",
          description:
            "For people without an account. `view`: a collection's approved assets, or one asset, to see and download. " +
            "`upload`: files sent in land `proposed`, in the collection (or the project), for review. Either can " +
            "expire and ask for a password. Needs write on what it shares.",
          body: S.ShareCreate,
          ok: [201, "The link, and how many of `emails` it was sent to", data(S.Share.extend({ emailed: z.number().int() }))],
        }),
      },
      "/api/v1/shares/{id}/send": {
        parameters: [path("id", "Share link id")],
        post: op({
          summary: "Email a share link",
          scope: "write",
          description: "To up to 20 people, through the organization's email. A 422 says why when none could be sent.",
          body: S.ShareSend,
          ok: [200, "How many it reached", data(z.object({ emailed: z.number().int() }))],
        }),
      },
      "/api/v1/shares/{id}": {
        parameters: [path("id", "Share link id")],
        delete: op({ summary: "Revoke a share link", scope: "write", description: "It stops working at once.", ok: [200, "Revoked", S.Deleted] }),
      },
      "/api/v1/shared/{token}": {
        parameters: [path("token", "From the share link")],
        get: op({
          summary: "Open a share link",
          scope: "public",
          description:
            "What the link is, and for a view link its approved assets with download URLs. A password goes in " +
            "`X-Share-Password`: 401 `password` without it or with a wrong one, 410 `gone` once expired.",
          query: {
            limit: { schema: { type: "integer", minimum: 1, maximum: 200, default: 100 }, description: "Page size" },
            offset: { schema: { type: "integer", minimum: 0, default: 0 }, description: "Skip this many" },
          },
          ok: [200, "The link's contents", S.Shared],
        }),
      },
      "/api/v1/shared/{token}/uploads": {
        parameters: [path("token", "From an upload link")],
        post: op({
          summary: "Start an upload through a link",
          scope: "public",
          description: "Like POST /api/v1/uploads: PUT the bytes to `uploadUrl`, then hand them in.",
          body: S.CreateUpload,
          ok: [200, "An upload ticket", S.UploadTicket],
        }),
      },
      "/api/v1/shared/{token}/assets": {
        parameters: [path("token", "From an upload link")],
        post: op({
          summary: "Hand in an upload through a link",
          scope: "public",
          description: "It lands proposed, in the link's collection. The guest learns it arrived, nothing about the library.",
          body: S.ShareFinalize,
          ok: [201, "Received", data(z.object({ received: z.literal(true), deduped: z.boolean() }))],
        }),
      },
      "/api/v1/sites": {
        get: op({ summary: "Sites", scope: "write", description: "The project's sites: brand portals Artbucket renders, and sites of static files deployed to them.", ok: [200, "Sites", data(z.array(S.Portal))] }),
        post: op({
          summary: "Make a site",
          scope: "write",
          description:
            "A curated, themed front door onto chosen collections, for press, partners or retailers, at /p/{slug} or " +
            "a domain of its own. It shows only approved, unexpired, current assets, and offers images as renditions " +
            "made for a purpose (`presets`) rather than raw originals. `access`: `public`, `password`, or `members` " +
            "(people with access to the project); the last two take access requests. Needs sharing rights on each " +
            "collection. `domain` is one of the organization's verified domains (/api/v1/domains), not its default.",
          body: S.PortalInput,
          ok: [201, "The site", data(S.Portal)],
        }),
      },
      "/api/v1/sites/{id}": {
        parameters: [path("id", "Site id")],
        get: op({ summary: "A site", scope: "write", ok: [200, "The site", data(S.Portal)] }),
        patch: op({
          summary: "Change a site",
          scope: "write",
          description: "Only what is given changes. A new `slug` keeps the old one leading here, and nobody else may take it while the portal stands: the last five. `domain` picks another of the organization's verified domains; null gives it back to the app. A left-out `password` stays.",
          body: S.PortalPatch,
          ok: [200, "The portal", data(S.Portal)],
        }),
        delete: op({ summary: "Delete a site", scope: "write", description: "Its address and domain stop answering at once.", ok: [200, "Deleted", S.Deleted] }),
      },
      "/api/v1/sites/address": {
        get: op({
          summary: "Is a portal address free?",
          scope: "write",
          description: "Whether a portal may take this address, why not (taken, or kept for the service), and the URL it would answer at.",
          query: {
            slug: { schema: str, description: "The address, e.g. press-kit" },
            portal: { schema: str, description: "The portal being renamed, by id: its own address counts as free" },
            subdomain: { schema: str, description: "0 for a portal on a domain of its own, or a members one: it never answers at a subdomain, so the names kept for the service are free to it" },
          },
          ok: [200, "The address", data(S.PortalAddress)],
        }),
      },
      "/api/v1/sites/look": {
        get: op({
          summary: "The look a portal borrows from its brand",
          scope: "write",
          description:
            "A portal's empty logo or accent is its first brand's when served, from the brand's live release: this is that logo and accent, for a form to show before the portal is saved. A portal sets its own to override them (white-label).",
          query: { brand: { schema: str, description: "The brand the portal shows first, by slug" } },
          ok: [200, "The look", data(S.PortalLook)],
        }),
      },
      "/api/v1/sites/domains": {
        get: op({
          summary: "Domains a portal can be served at",
          scope: "write",
          description: "The organization's verified domains, and the portal each serves. They are added and verified in Settings, Domains (/api/v1/domains).",
          ok: [200, "Domains", data(z.array(S.PortalDomain))],
        }),
      },
      "/api/v1/sites/{id}/close": {
        parameters: [path("id", "Portal id")],
        post: op({
          summary: "Take a portal offline now",
          scope: "write",
          description: "It closes as a portal past its `expiresAt` does. PATCH `expiresAt: null` opens it again, as it was.",
          ok: [200, "The portal", data(S.Portal)],
        }),
      },
      "/api/v1/sites/{id}/domain": {
        parameters: [path("id", "Portal id")],
        post: op({
          summary: "Verify a portal's domain",
          scope: "write",
          description: "Looks up the TXT record named in `domain.record`, and the CNAME in `domain.cname`, now. Found, the portal is served at its domain; a 422 says what was missing.",
          ok: [200, "The portal", data(S.Portal)],
        }),
      },
      "/api/v1/sites/{id}/requests": {
        parameters: [path("id", "Portal id")],
        get: op({ summary: "Access requests", scope: "write", description: "Who asked in, newest first, and what became of it.", ok: [200, "Requests", data(z.array(S.PortalRequest))] }),
      },
      "/api/v1/sites/{id}/deployments": {
        parameters: [path("id", "Site id")],
        get: op({
          summary: "A site's deployments",
          scope: "write",
          description: "Newest first: where each is mounted, its state (checking, live, failed, replaced, held, preview), its files and why one failed or is held; a preview's address.",
          ok: [200, "Deployments", data(z.array(Deployment))],
        }),
        post: {
          ...op({
            summary: "Deploy to a site",
            scope: "write",
            description:
              "The body is a zip of static files (`Content-Type: application/zip`): a built site with index.html at its root, or in " +
              "the one folder it wraps. It is unpacked, checked and stored, then live at `path`, the deployment there before kept as " +
              "replaced. A brand portal's root is drawn by Artbucket: mount a build beside it, at a path such as /docs. When the zip " +
              "holds artbucket.site.json, every asset it names is checked too. Every file is matched against the project's library, by its " +
              "bytes and by the /a/ and /c/ addresses in its HTML, CSS and JS: a copy or a pinned link of a replaced, unapproved or expired " +
              "asset fails the deployment, naming the file and the replacement. Served on the site's own address only.",
            query: {
              path: { schema: str, description: "Where it is mounted: / (the default) or a path such as /docs" },
              kind: { schema: { type: "string", enum: ["guidelines", "landing", "docs", "storybook"] }, description: "What it is; the site's own kind when left out" },
              commit: { schema: str, description: "The commit it was built from, when a build says" },
              ref: { schema: str, description: "The branch or tag of that commit" },
              preview: {
                schema: str,
                description:
                  "A preview's name, such as pr-12: the build is checked as any deployment is, then served at {name}--{site}.{PORTAL_DOMAIN} behind the site's own door, never live. A later build of the same preview replaces it; previews go 30 days after they were made",
              },
            },
            ok: [201, "The deployment", data(Deployment)],
          }),
          requestBody: { required: true, content: { "application/zip": { schema: { type: "string", format: "binary" } } } },
        },
      },
      "/api/v1/sites/check": {
        post: {
          ...op({
            summary: "Check a build hosted anywhere",
            scope: "read",
            description:
              "The body is a zip of a built site (`Content-Type: application/zip`), from a CI job that deploys it somewhere else: " +
              "Vercel, Netlify, GitHub Pages. It is checked as a deployment would be, and nothing is stored: every file matched " +
              "against the project's library by its bytes, every /a/ and /c/ address in its HTML, CSS and JS read, and the ids " +
              "artbucket.site.json names. `allowed` is false when any of it may not be shown, with the reasons in `problems`.",
            ok: [
              200,
              "The verdict",
              data(
                z.object({
                  allowed: z.boolean(),
                  files: z.number().int(),
                  uses: Deployment.shape.uses,
                  problems: z.array(z.string()).describe("Why what it uses may not be shown, each naming the file and, for a replaced asset, its replacement"),
                  flags: Deployment.shape.flags,
                }),
              ),
            ],
          }),
          requestBody: { required: true, content: { "application/zip": { schema: { type: "string", format: "binary" } } } },
        },
      },
      "/api/v1/sites/{id}/deployments/{deployment}/restore": {
        parameters: [path("id", "Site id"), path("deployment", "Deployment id")],
        post: op({
          summary: "Restore a deployment",
          scope: "write",
          description: "A replaced deployment live again at its path, the one live there now replaced in turn: undoing a bad deploy without building again. Not a failed one.",
          ok: [200, "The deployment, live", data(Deployment)],
        }),
      },
      "/api/v1/sites/{id}/views": {
        parameters: [path("id", "Portal id")],
        get: op({
          summary: "Page views",
          scope: "write",
          description: "How often its pages were read over the last 30 days, per brand and page, most read first. Asset downloads aren't counted here.",
          ok: [200, "Views", data(S.PortalViews)],
        }),
      },
      "/api/v1/sites/{id}/requests/{request}": {
        parameters: [path("id", "Portal id"), path("request", "Request id")],
        patch: op({
          summary: "Answer a request",
          scope: "write",
          description:
            `An access request approved gets a link of their own for ${90} days (or until the portal closes), emailed when the organization's email works, and in \`url\` to copy. ` +
            "A request section's ask (asset, review, question) approved is marked done, and denied dismissed; it makes no link.",
          body: S.PortalDecision,
          ok: [200, "The request, and whether it was emailed", S.Decided],
        }),
        delete: op({ summary: "Remove an access request", scope: "write", description: "An approved link stops working.", ok: [200, "Removed", S.Deleted] }),
      },
      "/api/v1/portal/{slug}": {
        parameters: [path("slug", "The portal's address")],
        get: op({
          summary: "Open a brand portal",
          scope: "public",
          description:
            "What a visitor sees: the portal, themed, its collections with how many usable assets each has, its brands, and a page " +
            "of them with their downloads. URLs are relative to the host asked, so a portal on its own domain loads " +
            "from there. A password goes in `X-Portal-Password`, an approved request's key in `X-Portal-Key`; a " +
            "`members` portal reads the session. 401 `password` names how to get in (see PortalGate), 410 `gone` once closed.",
          query: {
            q: { schema: str, description: "Every word must match, each as a prefix" },
            collection: { schema: str, description: "Only this one of its collections" },
            limit: { schema: { type: "integer", minimum: 1, maximum: 200, default: 60 }, description: "Page size" },
            offset: { schema: { type: "integer", minimum: 0, default: 0 }, description: "Skip this many" },
          },
          ok: [200, "The portal's contents", S.PortalView],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/brands/{brand}": {
        parameters: [path("slug", "The portal's address"), path("brand", "One of its brands, by slug")],
        get: op({
          summary: "A brand's guidelines, in a portal",
          scope: "public",
          description:
            "The rules of one of the portal's brands as its latest publish has them, read-only, behind the same door " +
            "as the portal (see GET /api/v1/portal/{slug}); a brand never published is a 404. A rule's assets are listed " +
            "only when they may be used, and load from /a/{id} with the signature in `signed`; images in a rule's text " +
            "come signed. `updatedAt` is when it was published.",
          query: { context: { schema: str, description: "Resolve for one context, e.g. dark-background" } },
          ok: [200, "The guidelines", S.PortalBrand],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/brands/{brand}/office": {
        parameters: [path("slug", "The portal's address"), path("brand", "One of its brands, by slug")],
        get: op({
          summary: "A brand's Office template, in a portal",
          scope: "public",
          description:
            "One of the portal's brands as a PowerPoint (`potx`) or Word (`dotx`) template, from its latest publish, " +
            "behind the same door as the portal (see GET /api/v1/portal/{slug}); a brand never published is a 404. " +
            "What it carries: GET /api/v1/brand/office.",
          query: { format: { schema: { type: "string", enum: OFFICE_FORMAT_IDS, default: "potx" }, description: "potx: a PowerPoint template; dotx: a Word template" } },
          ok: [200, "The template (binary)"],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/brands/{brand}/office/templates": {
        parameters: [path("slug", "The portal's address"), path("brand", "One of its brands, by slug")],
        get: op({
          summary: "A brand's own Office templates, in a portal",
          scope: "public",
          description:
            "The PowerPoint, Word and Excel files on the brand's latest publish, behind the portal's door, only those " +
            "that may leave the team, each with its check: GET /api/v1/brand/office/templates.",
          ok: [200, "The templates", data(z.array(S.OfficeTemplate))],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/brands/{brand}/office/templates/{id}": {
        parameters: [path("slug", "The portal's address"), path("brand", "One of its brands, by slug"), path("id", "The template's asset id, or the one a rule names it by")],
        get: op({
          summary: "Download one of a brand's own templates, in a portal",
          scope: "public",
          description: "The file wearing the brand's latest publish, behind the portal's door: GET /api/v1/brand/office/templates/{id}.",
          ok: [200, "The template (binary)"],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/site": {
        parameters: [path("slug", "The portal's address")],
        get: op({
          summary: "A page of a portal's brand book",
          scope: "public",
          description:
            "A page of one of the portal's brands, from its latest publish (never the draft), as this visitor may read " +
            "it, behind the same door as the portal. `path` is what follows /p/{slug}: nothing for the first brand's " +
            "first page, `{page}` for a page of the first brand (else another brand's first page), `{brand}/{page}`. " +
            "Pages above the visitor (`portal.level`) are listed with a lock and carry nothing; sections above them and " +
            "hidden ones are left out. Every asset URL comes signed. `redirect`: the path was an old slug or a long " +
            "form, so send the reader to `canonical`. A portal showing no brand answers `view: null`.",
          query: {
            path: { schema: str, description: "The portal path, e.g. logo or other-brand/logo" },
            context: { schema: str, description: "The context the reader starts in, e.g. dark-background" },
            lang: { schema: str, description: "The reader's language, a lowercase tag: ar, en-gb" },
            in: { schema: str, description: "A collection section's id, whose assets `find` narrows" },
            find: { schema: str, description: "Words a reader searches that collection section for" },
          },
          ok: [200, "The page", data(S.PortalSiteView)],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/search": {
        parameters: [path("slug", "The portal's address")],
        get: op({
          summary: "Search a portal",
          scope: "public",
          description:
            "The pages, sections and rules of every brand it shows, from their latest publish, as far as this visitor " +
            "may read: nothing hidden or locked is found. Every word must match, each as a prefix; each brand's best " +
            "first, 20 at most. Beside them, up to 12 of its collections' assets.",
          query: {
            q: { schema: str, description: "Words to find" },
            lang: { schema: str, description: "Search the pages in this language" },
          },
          ok: [200, "Hits and assets", data(z.object({ hits: z.array(S.Hit), assets: z.array(S.Media) }))],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/check": {
        parameters: [path("slug", "The portal's address")],
        post: op({
          summary: "May this portal file be used like this?",
          scope: "public",
          description:
            "POST /api/v1/check for a portal's visitor, behind the same door as the portal (see GET /api/v1/portal/{slug}): " +
            "one of the files it shows, weighed for a use against its license window, territories, channels and model " +
            "release. A file the portal doesn't show is a 404. It never suggests another file.",
          body: S.PortalCheckInput,
          ok: [200, "The verdict", S.PortalCheckResult],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/updates": {
        parameters: [path("slug", "The portal's address")],
        get: op({
          summary: "What's new in a portal's brand",
          scope: "public",
          description:
            "One of its brands' latest publishes, newest first, up to 20, with what each changed for readers. A " +
            "publish's picture is in `media`, signed, while it may be used.",
          query: { brand: { schema: str, description: "One of its brands, by slug; the first when left out" } },
          ok: [200, "Its publishes", z.object({ data: z.array(S.Update), media: z.record(z.string(), S.Media) })],
          extra: { 401: { description: "Not in yet: how to get in", content: json(S.PortalGate) } },
        }),
      },
      "/api/v1/portal/{slug}/requests": {
        parameters: [path("slug", "The portal's address")],
        post: op({
          summary: "Ask for access to a portal, or ask its brand team",
          scope: "public",
          description:
            "Access (`kind` access, the default) is for a `password` or `members` portal. The project's admins hear about it. It answers the same whoever asks, and asking twice while one waits is one request. " +
            "A request section's ask (`kind` asset, review or question) works on any portal, says the `page` and `section` it came from, and needs what reading " +
            "that page needs (X-Portal-Password or X-Portal-Key, or a member's session), else 401. The `page` must be one the visitor can read and `section` a " +
            "request section on it; access takes neither.",
          body: S.PortalRequestInput,
          ok: [202, "Received", data(z.object({ received: z.literal(true) }))],
        }),
      },
      "/api/v1/branding": {
        get: op({
          summary: "The brand this request sees",
          scope: "public",
          description:
            "What the product is called and how it looks: the organization whose domain this is, else whoever is signed " +
            "in or holds the key, else the only organization, else the server's (BRAND_*). An organization sets its own " +
            "with PATCH /api/v1/settings/branding.",
          ok: [200, "The brand", data(S.Branding)],
        }),
      },
      "/api/v1/domains": {
        get: op({ summary: "The organization's domains", scope: "admin", description: "Its app's and its portals'. Organization admin.", ok: [200, "Domains", data(z.array(S.Domain))] }),
        post: op({
          summary: "Add a domain",
          scope: "admin",
          description:
            "An address of the organization's own: the app's, or a portal's once the portal picks it. Add the TXT record " +
            "in `record`, point it at the server (`cname`), then POST /api/v1/domains/{host}/verify. The first verified " +
            "one becomes the default, where links in email point. Counts against the `domains` limit.",
          body: S.DomainInput,
          ok: [201, "The domain, not verified yet", data(S.Domain)],
        }),
      },
      "/api/v1/domains/{host}": {
        parameters: [path("host", "e.g. assets.example.com")],
        patch: op({
          summary: "Use a domain for the app, or make it the default",
          scope: "admin",
          description: "`app`: the whole app answers there, or stops; off when verified, any number of them, never one a portal serves. `primary`: of those, the one links in email point at.",
          body: S.DomainPatch,
          ok: [200, "The domain", data(S.Domain)],
        }),
        delete: op({ summary: "Remove a domain", scope: "admin", description: "It stops answering at once; a portal served there goes back to /p/{slug}.", ok: [200, "Removed", S.Deleted] }),
      },
      "/api/v1/domains/{host}/verify": {
        parameters: [path("host", "e.g. assets.example.com")],
        post: op({ summary: "Verify a domain", scope: "admin", description: "Looks up its TXT record, and its CNAME when the server names a target, now; a 422 names what is missing and what was found.", ok: [200, "The domain", data(S.Domain)] }),
      },
      "/api/v1/email-domains": {
        get: op({ summary: "The organization's email domains", scope: "admin", description: "The domains its people have their email at, proved or not. Organization admin.", ok: [200, "Email domains", data(z.array(S.EmailDomain))] }),
        post: op({
          summary: "Add an email domain",
          scope: "admin",
          description:
            "A domain the organization's people have their email at. Add the TXT record in `record`, then POST " +
            "/api/v1/email-domains/{domain}/verify. Proved, single sign-on may use it, and so may joining by domain. A public " +
            "suffix is refused, and so is a domain another organization holds. Not a custom domain: it serves nothing, and no limit counts it.",
          body: S.EmailDomainInput,
          ok: [201, "The email domain, not verified yet", data(S.EmailDomain)],
        }),
      },
      "/api/v1/email-domains/{domain}": {
        parameters: [path("domain", "e.g. acme.com")],
        patch: op({
          summary: "Open an email domain to joining",
          scope: "admin",
          description:
            "With `join`, anyone who signs up or signs in with an address at exactly this domain is offered to join the " +
            "organization, able to read one project, once the server's own email has confirmed the address (me.joinable, POST /api/v1/join). " +
            "They land in `projectId`, or the organization's oldest project when it is null, never the whole organization. " +
            "Refused for a domain not proved yet, one that gives addresses to the public (gmail.com, orange.fr), one single " +
            "sign-on covers, and on a server that sends no email of its own.",
          body: S.EmailDomainPatch,
          ok: [200, "The email domain", data(S.EmailDomain)],
        }),
        delete: op({ summary: "Remove an email domain", scope: "admin", description: "Not while single sign-on uses it: change its domain, or turn it off, first.", ok: [200, "Removed", S.Deleted] }),
      },
      "/api/v1/email-domains/{domain}/verify": {
        parameters: [path("domain", "e.g. acme.com")],
        post: op({ summary: "Verify an email domain", scope: "admin", description: "Looks up its TXT record now; a 422 names what is missing and what was found. Proves it for single sign-on too.", ok: [200, "The email domain", data(S.EmailDomain)] }),
      },
      "/api/v1/join": {
        post: op({
          summary: "Join by email domain",
          scope: "any",
          description: "Join the organization that opened your address's domain (me.joinable), able to read the project it lands people in. 404 when there is none to join.",
          ok: [200, "Joined", data(S.JoinOffer)],
        }),
        delete: op({ summary: "Turn down joining by email domain", scope: "any", description: "Not now: the offer isn't made again.", ok: [200, "Turned down", data(S.JoinOffer)] }),
      },
      "/api/v1/github-orgs": {
        get: op({ summary: "The organization's GitHub accounts", scope: "admin", description: "Named as its own, proved or not. Organization admin.", ok: [200, "GitHub accounts", data(z.array(S.GithubAccount))] }),
        post: op({
          summary: "Name a GitHub account",
          scope: "admin",
          description:
            "A GitHub organization (or account) of the organization's. Put the file in `file` in its `.github` repository, " +
            "holding `file.token`, then POST /api/v1/github-orgs/{login}/verify. Once proved, the organization's BrandHub " +
            "listings are verified, as github.com/{login}, like a verified domain.",
          body: S.GithubInput,
          ok: [201, "The account, not verified yet", data(S.GithubAccount)],
        }),
      },
      "/api/v1/github-orgs/{login}": {
        parameters: [path("login", "e.g. rust-lang")],
        delete: op({ summary: "Remove a GitHub account", scope: "admin", description: "It proves nothing for the organization from then on.", ok: [200, "Removed", S.Deleted] }),
      },
      "/api/v1/github-orgs/{login}/verify": {
        parameters: [path("login", "e.g. rust-lang")],
        post: op({
          summary: "Verify a GitHub account",
          scope: "admin",
          description: "Reads the proof file from the account's `.github` repository, on its default branch, now; a 422 says what is missing.",
          ok: [200, "The account", data(S.GithubAccount)],
        }),
      },
      "/api/v1/hub/{org}/{brand}/reports": {
        parameters: [path("org", "The listing's organization"), path("brand", "The listing's brand")],
        post: op({
          summary: "Report a BrandHub listing",
          scope: "public",
          description:
            "Tell a public listing's owner, and this server's operator, what is wrong with it. Nothing about it is public. " +
            "Anyone may report; a few an hour from one address, and the address is never kept.",
          body: S.HubReportInput,
          ok: [202, "Received", data(z.object({ received: z.literal(true) }))],
        }),
      },
      "/api/v1/hub/{org}/{brand}/claims": {
        parameters: [path("org", "The listing's organization"), path("brand", "The listing's brand")],
        post: op({
          summary: "Claim a BrandHub listing",
          scope: "admin",
          description:
            "Say a public listing is your organization's brand. It takes an organization admin, signed in, whose organization " +
            "proved a domain or a GitHub account: the claim names it, with your email, for the listing's owner and this " +
            "server's operator, who hand it over or take it down.",
          body: S.HubClaimInput,
          ok: [202, "Received", data(z.object({ received: z.literal(true), proof: z.string().describe("What the claim names you as holding") }))],
        }),
      },
      "/api/v1/hub/{org}/{brand}/star": {
        parameters: [path("org", "The listing's organization"), path("brand", "The listing's brand")],
        put: op({
          summary: "Star a BrandHub listing",
          scope: "any",
          description: "A person, signed in: the public listing shows in their Starred tab on BrandHub, and counts on its Star button. Starring one already starred changes nothing.",
          ok: [200, "Starred", data(z.object({ starred: z.literal(true) }))],
        }),
        delete: op({ summary: "Unstar a BrandHub listing", scope: "any", description: "A person, signed in.", ok: [200, "Not starred", data(z.object({ starred: z.literal(false) }))] }),
      },
      "/api/v1/hub/{org}/{brand}/follow": {
        parameters: [path("org", "The listing's organization"), path("brand", "The listing's brand")],
        put: op({
          summary: "Follow a BrandHub listing",
          scope: "any",
          deprecated: true,
          description: "Deprecated: use PUT /api/v1/hub/{org}/{brand}/star, which this does. A person, signed in.",
          ok: [200, "Following", data(z.object({ following: z.literal(true) }))],
        }),
        delete: op({
          summary: "Stop following a BrandHub listing",
          scope: "any",
          deprecated: true,
          description: "Deprecated: use DELETE /api/v1/hub/{org}/{brand}/star, which this does. A person, signed in.",
          ok: [200, "Not following", data(z.object({ following: z.literal(false) }))],
        }),
      },
      "/api/v1/hub/{org}/follow": {
        parameters: [path("org", "The organization, as its BrandHub address names it")],
        put: op({
          summary: "Follow a BrandHub organization",
          scope: "any",
          description:
            "A person, signed in, and an organization with something public on BrandHub: its brands, out now and to come, show in " +
            "their Following tab. Following one already followed changes nothing.",
          ok: [200, "Following", data(z.object({ following: z.literal(true) }))],
        }),
        delete: op({ summary: "Stop following a BrandHub organization", scope: "any", description: "A person, signed in.", ok: [200, "Not following", data(z.object({ following: z.literal(false) }))] }),
      },
      "/api/v1/hub/reports": {
        get: op({
          summary: "Reports and claims about your listings",
          scope: "admin",
          description: "About the organization's BrandHub listings, open first, newest first, 200 at most. Organization admin.",
          ok: [200, "Reports and claims", data(z.array(S.HubReport))],
        }),
      },
      "/api/v1/hub/offers": {
        get: op({
          summary: "Listings your domain claims",
          scope: "admin",
          description:
            "Public BrandHub listings of other organizations whose domain one of your verified domains proves (the domain, a " +
            "name under it or above it), whose own organization proved none of it, and that you haven't refused. Organization admin.",
          ok: [200, "The offers", data(z.array(S.HubOffer))],
        }),
      },
      "/api/v1/hub/offers/{org}/{brand}": {
        parameters: [path("org", "The listing's organization"), path("brand", "The listing's brand")],
        post: {
          ...op({
            summary: "Make a listing yours",
            scope: "admin",
            description:
              "Take an offer: a brand in your project from the listing's release (as Start from this brand), with its domain, " +
              "released and public on BrandHub. The listing goes private, its address leads to yours for good, and its " +
              "organization's admins find a resolved claim and an audit entry. No brand moves between organizations. " +
              "Organization admin, signed in.",
            ok: [201, "Your brand, and where it is on BrandHub", data(S.Brand.extend({ hub: S.BrandHub }))],
          }),
          requestBody: { required: false, content: json(S.HubOfferAccept, "input") },
        },
        delete: op({
          summary: "Refuse a listing's offer",
          scope: "admin",
          description: "It isn't your brand: it is offered no more. Organization admin.",
          ok: [200, "Refused", data(z.object({ refused: z.literal(true) }))],
        }),
      },
      "/api/v1/hub/reports/{id}": {
        parameters: [path("id", "The report's id")],
        patch: op({
          summary: "Act on a report or a claim",
          scope: "admin",
          description: "Mark it resolved, or open again; `delist` takes its listing off BrandHub (the brand goes private).",
          body: S.HubReportPatch,
          ok: [
            200,
            "The report",
            data(z.object({ id: z.uuid(), status: z.enum(["open", "resolved"]), brand: z.object({ slug: z.string(), visibility: z.enum(["private", "public"]) }) })),
          ],
        }),
      },
      "/api/v1/sso": {
        get: op({
          summary: "The organization's single sign-on",
          scope: "admin",
          description:
            "Its OpenID Connect provider, or null, and the redirect URIs to register with the provider before setting it up: " +
            "`redirectUri` for APP_URL, and in `redirectUris` one more for each domain the organization uses for the app, " +
            "since signing in there comes back there. Never the client secret. Organization admin.",
          ok: [200, "Single sign-on", z.object({ data: S.Sso.nullable(), redirectUri: z.url(), redirectUris: z.array(z.url()) })],
        }),
        put: op({
          summary: "Set up single sign-on",
          scope: "admin",
          description:
            "One OpenID Connect provider (Okta, Entra ID, Google Workspace...) for the people at one email domain. Register " +
            "`redirectUri` with the provider first, then save its issuer and client here: the endpoints are read from the " +
            "issuer's discovery document now, and a 422 says what was wrong with it. Add the TXT record in `record`, then " +
            "POST /api/v1/sso/verify. From then on anyone at the domain signs in through the provider and joins the " +
            "organization able to read `projectId` (the oldest project when null). A new domain is proved again; one another organization proved is refused.",
          body: S.SsoInput,
          ok: [200, "Single sign-on", data(S.Sso)],
        }),
        patch: op({
          summary: "Require single sign-on",
          scope: "admin",
          description:
            "With `required`, addresses at the verified domain sign in only through the provider: password sign-in answers " +
            "SSO_REQUIRED and no reset email goes out. The organization's admins keep their password, so a provider that " +
            "breaks never locks the organization out. Requiring it signs out everyone else at the domain.",
          body: S.SsoRequiredInput,
          ok: [200, "Single sign-on", data(S.Sso)],
        }),
        delete: op({
          summary: "Turn off single sign-on",
          scope: "admin",
          description: "Its people keep their accounts and access, and sign in with a password (reset by email) from then on.",
          ok: [200, "Removed", S.Deleted],
        }),
      },
      "/api/v1/sso/verify": {
        post: op({
          summary: "Verify the single sign-on domain",
          scope: "admin",
          description: "Looks up its TXT record now; a 422 names what is missing and what was found.",
          ok: [200, "Single sign-on", data(S.Sso)],
        }),
      },
      "/api/v1/domains/check": {
        get: op({
          summary: "Does this server serve a domain?",
          scope: "public",
          description: "200 for a verified domain, an organization's or a portal's, or a portal's subdomain of PORTAL_DOMAIN, 404 otherwise. For a reverse proxy issuing TLS certificates on demand, e.g. Caddy's `on_demand_tls { ask }`.",
          query: { domain: { schema: str, description: "A host name, e.g. press.example.com" } },
          ok: [200, "Served", data(z.object({ domain: z.string(), served: z.literal(true) }))],
        }),
      },
      "/api/v1/audit": {
        get: op({
          summary: "The audit log",
          scope: "admin",
          description:
            "Who changed who may do what, newest first: sign-ins, members and grants, invitations, keys, share links, " +
            "projects. An organization admin reads the organization's (with their own sign-ins); a project " +
            "admin, the project's.",
          query: {
            before: { schema: { type: "string", format: "date-time" }, description: "The `next` of the previous page" },
            limit: { schema: { type: "integer", minimum: 1, maximum: 200, default: 50 }, description: "Page size" },
          },
          ok: [200, "Entries", S.Audit],
        }),
      },
      "/api/v1/settings": {
        get: op({
          summary: "Settings",
          scope: "any",
          description:
            "Every setting that can be set in `context` (organization or project), as it applies there, and its " +
            "`source`: set here, inherited from the organization, the server's environment (config files), or the " +
            "default. Secret properties come back null, with whether each is set in `secrets`. Admin on that place.",
          query: { context: { schema: { type: "string", enum: ["organization", "project"], default: "organization" }, description: "Where" } },
          ok: [200, "Settings", data(z.array(S.SettingItem))],
        }),
      },
      "/api/v1/settings/{key}": {
        parameters: [path("key", "e.g. email")],
        patch: op({
          summary: "Change a setting",
          scope: "any",
          description: "Starts from what applies now. A blank secret keeps the stored one; null clears it. Admin on that place.",
          query: { context: { schema: { type: "string", enum: ["organization", "project"], default: "organization" }, description: "Where" } },
          body: S.SettingPatch,
          ok: [200, "The setting", data(S.SettingItem)],
        }),
        delete: op({
          summary: "Reset a setting",
          scope: "any",
          description: "Forget this place's own value, so the one above it (or the server's) applies again.",
          query: { context: { schema: { type: "string", enum: ["organization", "project"], default: "organization" }, description: "Where" } },
          ok: [200, "The setting, as it now applies", data(S.SettingItem)],
        }),
      },
      "/api/v1/features": {
        get: op({
          summary: "Features",
          scope: "any",
          description:
            "Every feature that can be turned on or off: the core's own (agents and API keys, share and upload links, portals " +
            "and sites, BrandHub where the server runs it, usage insights) and " +
            "the server's (FEATURES_FILE). At the organization, its `rule` (on or off in every project, or each project " +
            "decides) and in how many projects it is on; in the project, whether it is on and what decides it. Admin there.",
          query: { context: { schema: { type: "string", enum: ["organization", "project"], default: "organization" }, description: "Where" } },
          ok: [200, "Features", data(z.array(S.FeatureItem))],
        }),
      },
      "/api/v1/features/{id}": {
        parameters: [path("id", "e.g. agents")],
        put: op({
          summary: "Switch a feature",
          scope: "any",
          description:
            "On or off, for every project of the organization or (`projects`) left to each; in a project, only while the " +
            "organization lets each decide. Off means off everywhere at once: what it does is refused with `feature_off`, " +
            "and nothing is deleted. A feature of the server's is told by its hook and may refuse being turned on, with a " +
            "reason (403); then nothing changes. Admin there.",
          query: { context: { schema: { type: "string", enum: ["organization", "project"], default: "organization" }, description: "Where" } },
          body: S.FeatureSwitch,
          ok: [200, "The feature, as it now is", data(S.FeatureItem)],
        }),
      },
      "/api/v1/features/{id}/impact": {
        parameters: [path("id", "e.g. portals")],
        get: op({
          summary: "What switching a feature would do",
          scope: "any",
          description:
            "A dry run of PUT /api/v1/features/{id}: the projects it would turn on or off and, for what reaches outside the " +
            "admin's view (API keys in use, share links, portals and sites, public BrandHub listings, counting that can't be " +
            "made up later, the server's own warning), what will happen, counted. Nothing changes. Admin there.",
          query: {
            context: { schema: { type: "string", enum: ["organization", "project"], default: "organization" }, description: "Where" },
            state: { schema: { type: "string", enum: ["on", "off", "projects"] }, description: "The change to weigh (required)" },
          },
          ok: [200, "What it would do", data(S.FeatureImpact)],
        }),
      },
      "/api/v1/email/test": {
        post: op({
          summary: "Send a test email",
          scope: "any",
          description: "Through the organization's email settings, to your own address only. A 422 carries the provider's reason, a 429 says the organization's emails for the day are spent. Organization admin.",
          body: S.EmailTest,
          ok: [200, "Sent", data(z.object({ sent: z.literal(true), to: z.string() }))],
        }),
      },
      "/api/v1/keys": {
        get: op({
          summary: "Connected agents",
          scope: "read",
          description: "API keys, without secrets, with when each last called and what it left in Review: every key in the project for an admin, the agents you connected for anyone else.",
          ok: [200, "Keys, without secrets", data(z.array(S.ApiKey))],
        }),
        post: op({
          summary: "Mint an API key",
          scope: "admin",
          body: S.CreateKey,
          ok: [201, "The key, with its secret, shown this once", data(S.ApiKeyCreated)],
        }),
      },
      "/api/v1/job-tokens": {
        post: op({
          summary: "A token for a feature's background job, done as you",
          scope: "any",
          description:
            "For a feature that carries on after you leave the page (a brand import's Apply): made from your session only, for the feature `Artbucket-Feature` names, on in this project. It acts with exactly your access here, in this project only, until `minutes` pass, the job revokes it, or the feature is turned off. History names it after you. Connections doesn't list it.",
          body: S.CreateJobToken,
          ok: [201, "The token, shown this once", data(S.JobToken)],
        }),
        delete: op({
          summary: "Revoke the job token sending this",
          scope: "any",
          description: "A job done: its token revoked. Sent with any other credential, 404.",
          ok: [200, "Revoked", z.object({ revoked: z.literal(true) })],
        }),
      },
      "/api/v1/keys/{id}": {
        parameters: [path("id", "Key id")],
        get: op({
          summary: "An agent you connected",
          scope: "read",
          description: "Where it works, each project with its scope, and every project you could give it. Only your own agents.",
          ok: [200, "The agent", data(S.Connection)],
        }),
        patch: op({
          summary: "Change where an agent you connected works",
          scope: "read",
          description:
            "Its projects and its scope, as the consent screen gives them: the scope is brought down, in each project, to the most you may give there. It keeps its secret, so the agent doesn't sign in again. Only your own agents.",
          body: S.Regrant,
          ok: [200, "The agent, as it is now", data(S.Connection)],
        }),
        delete: op({
          summary: "Revoke an API key",
          scope: "read",
          description: "Any key, for an admin; the agents you connected, for anyone. An agent connected to several projects stops working in this one and keeps the others.",
          ok: [200, "Revoked", S.Deleted],
        }),
      },
      "/api/v1/oauth/server": {
        get: op({ summary: "OAuth authorization server metadata", scope: "public", description: "RFC 8414. Also at /.well-known/oauth-authorization-server.", ok: [200, "Metadata"] }),
      },
      "/api/v1/oauth/resource": {
        get: op({
          summary: "OAuth protected resource metadata",
          scope: "public",
          description: "RFC 9728, for /api/v1/mcp. Also at /.well-known/oauth-protected-resource; a 401 names it in `WWW-Authenticate`.",
          ok: [200, "Metadata"],
        }),
      },
      "/api/v1/oauth/register": {
        post: op({
          summary: "Register an OAuth client",
          scope: "public",
          description: "RFC 7591 dynamic registration. Public clients: no secret, PKCE (S256) instead. Redirects: https, http to loopback, or an app scheme.",
          body: z.object({ client_name: z.string().optional(), redirect_uris: z.array(z.string()).optional(), grant_types: z.array(z.string()).optional() }),
          ok: [201, "The client", z.object({ client_id: z.string(), client_name: z.string(), redirect_uris: z.array(z.string()) })],
        }),
      },
      "/api/v1/oauth/token": {
        post: op({
          summary: "Trade a code for a token",
          scope: "public",
          description:
            "Form-encoded (or JSON). `authorization_code` with `code_verifier`, the device code grant, or `refresh_token` with the " +
            "`client_id` it was issued to. The token is an API key bound to the person who consented: at most the scope they picked, never " +
            "more than they can do. It works for `expires_in` seconds, an hour, and `refresh_token` renews it: each renewal answers a new " +
            "pair and ends the old one, for as long as the agent renews within 90 days. A client that registered without the " +
            "`refresh_token` grant gets a token for 30 days and no refresh token. `resource`, when sent, must be this server's API " +
            "(`/api/v1/mcp`), else `invalid_target`. Revoking it in Connections ends both.",
          ok: [
            200,
            "The token",
            z.object({
              access_token: z.string(),
              token_type: z.literal("Bearer"),
              scope: z.enum(GRANTABLE),
              expires_in: z.number().int().optional(),
              refresh_token: z.string().optional(),
            }),
          ],
        }),
      },
      "/api/v1/oauth/device": {
        post: op({
          summary: "Start the device flow",
          scope: "public",
          description:
            "RFC 8628, with a registered `client_id`, form-encoded (or JSON). A person approves `user_code` at `verification_uri`; poll the token " +
            "endpoint meanwhile. `scope` (read, propose or write) is what the consent screen offers first, never more than the person may give; " +
            "without it, propose. `artbucket login` asks for propose unless `--scope` says otherwise.",
          ok: [200, "Codes", z.object({ device_code: z.string(), user_code: z.string(), verification_uri: z.string(), verification_uri_complete: z.string(), expires_in: z.number(), interval: z.number() })],
        }),
      },
      "/api/v1/oauth/device/{code}": {
        parameters: [path("code", "The user code, e.g. WDJB-MJHT")],
        get: op({ summary: "What a device code asks for", scope: "any", description: "Signed in: the client, and the projects and scopes you can give it.", ok: [200, "The request"] }),
        post: op({ summary: "Approve or turn down a device code", scope: "any", description: "Signed in.", body: Consent, ok: [200, "Decided", data(z.object({ allowed: z.boolean() }))] }),
      },
      "/api/v1/oauth/authorize": {
        get: op({
          summary: "What an authorization request asks for",
          scope: "any",
          description: "Signed in, with the client's query (response_type=code, client_id, redirect_uri, code_challenge, S256, state). For the consent screen.",
          ok: [200, "The request"],
        }),
        post: op({
          summary: "Decide an authorization request",
          scope: "any",
          description: "Signed in: the decision and the `request` query it answers. Returns the URL to send the browser to, with a code or `error=access_denied`.",
          body: z.object({ request: z.record(z.string(), z.string()) }).and(Consent),
          ok: [200, "Where to go", data(z.object({ redirect: z.string() }))],
        }),
      },
      "/api/v1/mcp": {
        post: op({
          summary: "MCP (Streamable HTTP, stateless)",
          scope: "read",
          description:
            `JSON-RPC 2.0 for Model Context Protocol clients. Tools: ${Object.keys(TOOL_INPUTS).join(", ")}. ` +
            "Each tool checks its own scope. Resources: a brand's rules (artbucket://brand/rules for the default " +
            "brand, artbucket://brands/{slug}/rules for any, and /{context} after either for one context) and its " +
            "pages as Markdown (artbucket://brands/{slug}/pages/{page}).",
          body: z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]).optional(), method: z.string(), params: z.unknown().optional() }),
          ok: [200, "A JSON-RPC response", z.object({ jsonrpc: z.literal("2.0"), id: z.unknown(), result: z.unknown().optional(), error: z.unknown().optional() })],
          extra: { 202: { description: "A notification was accepted" } },
        }),
        get: { summary: "No server-initiated stream", security: [], responses: { 405: { description: "POST only" } } },
      },
      "/api/v1/openapi.json": {
        get: { summary: "This document", security: [], responses: { 200: { description: "OpenAPI 3.1" } } },
      },
      "/api/health": {
        get: {
          summary: "Whether the server is up",
          description:
            "200 `{ ok: true }` when the server answers and reaches its database within a second, else 503 " +
            "`{ ok: false }`: for a load balancer's readiness check, or a smoke test after a deploy. Never cached; it " +
            "says nothing about what the server holds.",
          security: [],
          responses: { 200: { description: "Up" }, 503: { description: "The database didn't answer within a second" } },
        },
      },
      "/a/{id}": {
        parameters: [path("id", "Asset id")],
        get: op({
          summary: "The original",
          scope: "public",
          description:
            "Bytes, exactly as uploaded, Content Credentials included; `?download` writes current metadata in, except " +
            "into a file with Content Credentials, which it leaves as signed. What the asset is: " +
            "GET /api/v1/assets/{id}/description. Private: served to whoever can see the asset in the library, by " +
            "session or key. Anyone else needs `s`, a signature from POST /api/v1/assets/{id}/signed-url, a share " +
            "link or a portal, or the asset made public. Signed or public, only while approved, unexpired and out of " +
            "embargo, and cached for an hour at most, never past the last day of use. Expired or archived: 410. " +
            "Not there for this caller: 404. A name may follow the id, or a transform, for people reading the link " +
            "(/a/{id}/summer-hero.jpg, /a/{id}/w_800,f_webp/summer-hero.webp): any segment with a dot, never read.",
          query: {
            download: { schema: { type: "string" }, description: "Present: attach, saved as the asset's name, with metadata embedded (a rendition: in its format)" },
            s: { schema: { type: "string" }, description: "A signature: lets whoever holds the URL in until it expires. Renditions take it too" },
          },
          ok: [200, "The file"],
          extra: { 410: { description: "Expired or archived", content: json(S.ErrorBody) } },
        }),
      },
      "/c/{id}": {
        parameters: [path("id", "Asset id, any version of it")],
        get: {
          summary: "The current version",
          description:
            "302 to /a/{current id}, with whatever follows the id (a transform, a name) and `?download` carried over: the " +
            "stack's current version, or the asset a person replaced it with. For embedding: a new version reaches " +
            "the page without editing it. Cached for a minute. Public when the asset is, else for whoever can see it " +
            "in the library; /a/ then answers as it always does. Not there for this caller: 404.",
          security: [],
          responses: { 302: { description: "To /a/{current id}" }, 404: { description: "Not there for this caller", content: json(S.ErrorBody) } },
        },
      },
      "/c/{id}/{transform}": {
        parameters: [path("id", "Asset id, any version of it"), path("transform", "As /a/{id}/{transform}")],
        get: {
          summary: "A rendition of the current version",
          security: [],
          responses: { 302: { description: "To /a/{current id}/{transform}" }, 404: { description: "Not there for this caller", content: json(S.ErrorBody) } },
        },
      },
      "/a/{id}/{transform}": {
        parameters: [
          path("id", "Asset id"),
          path("transform", "e.g. w_800,f_webp. Keys: w, h (1-8000, each up to the next of a fixed ladder of sizes), fit (with both w and h), q (1-100, to a multiple of 5), f (jpeg, png, webp, avif)"),
        ],
        get: {
          summary: "A rendition, generated once and cached",
          description: "A name may follow, for people reading the link (/a/{id}/w_800,f_webp/summer-hero.webp), never read. `?download` attaches it, saved as the asset's name in its format.",
          security: [],
          responses: { 200: { description: "Image bytes" }, 429: { description: "Busy making renditions: try again", content: json(S.ErrorBody) }, default: { description: "An error", content: json(S.ErrorBody) } },
        },
      },
    },
  };
}
