import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { eq, sql } from "drizzle-orm";
import sharp, { type Sharp } from "sharp";
import { db } from "@/lib/db";
import { assets } from "@/lib/db/schema";
import { fetchPublic } from "@/lib/fetch-public";
import { parseLink, RENDERABLE } from "@/lib/preview";
import { gate } from "@/lib/pool";
import { MAX_BUFFER_BYTES } from "@/lib/filename";
import { flipDegrees, isRaw } from "@/lib/raw";
import { getHead, getObject, originalKey, presignGet, previewKey, putObject } from "@/lib/storage";
import { INFLATE_LIMIT, unzip } from "@/lib/zip";

/**
 * Stills for files sharp can't read, derived once at upload and stored by
 * their own hash. Renditions are then made from the still (lib/core/renditions.ts),
 * so a PSD or a PDF gets every size and format an image does.
 *
 *   PDF, AI (PDF-compatible)    first page, via mupdf
 *   PSD, PSB                    the flattened composite, via ag-psd
 *   HEIC                        via libheif (sharp's prebuilt binaries lack HEVC)
 *   Word, PowerPoint, Excel,    first page, via LibreOffice when it is installed
 *   OpenDocument
 *   Sketch, XD, Keynote, pptx,  the preview image the app zipped in with it
 *   .fig, Procreate
 *   EPS                         its TIFF preview header
 *   video                       one frame, via ffmpeg when it is installed;
 *                               past MAX_BUFFER_BYTES read by ffmpeg straight from storage
 *   camera RAW (DNG, CR2, CR3,  the JPEG the camera embedded, via LibRaw's
 *   NEF, ARW, RAF, ORF, RW2 …)  simple_dcraw when it is installed (libraw-tools)
 *   Figma, Google Docs,         the service's own thumbnail, for files shared
 *   Sheets, Slides, Drive       by link (they are kept as links)
 *   InDesign, AI, anything      a thumbnail in its XMP, the last resort
 *
 * Nothing can preview After Effects or Premiere projects: those show as their
 * type, next to the MP4 or Lottie rendered from them (parentAssetId).
 */

/**
 * What these extractors can do. Bump it when they learn a format, and the
 * backfill gives files looked at by an older version another look.
 */
const VERSION = 2;

/** What goes in `probe` for a file that isn't a web image. */
export type Probe = {
  /** The extractors' VERSION that looked at it. */
  previews: number;
  /** sha256 of the still, at previewKey(). */
  preview?: string;
  /** Plays as a Lottie animation. */
  lottie?: true;
  /** A link: shows as this iframe (lib/preview.ts parseLink). */
  embed?: string;
  /** A link's service: Figma, Docs, Sheets, Slides, Drawings, Drive. */
  service?: string;
  width?: number;
  height?: number;
};

/** The long edge of a stored still: enough for any rendition people ask for. */
const EDGE = 2048;

/**
 * Derive what the file can show as, storing the still. Never throws: a file
 * with no preview is still a perfectly good asset.
 */
export async function previewOf(bytes: Buffer, mime: string): Promise<Probe> {
  return { previews: VERSION, ...(await derive(bytes, mime)) };
}

/**
 * The same for a file too big to read whole (past MAX_BUFFER_BYTES), stored
 * at `key`, of which `head` is the start: a video's frame, which ffmpeg reads
 * from storage by range. Anything else that big goes without a preview.
 */
export async function previewOfStored(key: string, head: Buffer, mime: string): Promise<Probe> {
  return { previews: VERSION, ...(await derive(head, mime, key)) };
}

async function derive(bytes: Buffer, mime: string, key?: string): Promise<Omit<Probe, "previews">> {
  try {
    if (!key && mime === "text/uri-list") return await link(bytes.toString("utf8").trim());
    if (!key && isLottie(bytes, mime)) return { lottie: true };
    const found = key ? await storedStill(bytes, mime, key) : await still(bytes, mime);
    if (!found) return {};
    return { preview: await store(found.image), ...found.size };
  } catch (err) {
    console.warn(`[artbucket] No preview for a ${mime} file:`, err instanceof Error ? err.message : err);
    return {};
  }
}

/** A still for a file read only from storage: a video's frame, ffmpeg reading it by range. */
async function storedStill(head: Buffer, mime: string, key: string): Promise<Still | null> {
  if (!(mime.startsWith("video/") || isVideo(head))) return null;
  return frame(await presignGet(key));
}

/**
 * Previews for files that aren't web images and that no extractor of this
 * VERSION has looked at: uploaded before previews existed, or before the
 * extractors learned their format. In the background at boot (instrumentation.ts);
 * each file is looked at once per VERSION, so a restart repeats no work.
 */
export async function backfillPreviews() {
  const rows = await db
    .select({ id: assets.id, sha256: assets.sha256, mime: assets.mime, size: assets.size, probe: assets.probe })
    .from(assets)
    .where(
      sql`${assets.mime} !~ ${RENDERABLE.source} and coalesce((${assets.probe} ->> 'previews')::int, 0) < ${VERSION}`,
    );
  for (const r of rows) {
    // Marked looked at before it is: a file that takes the process down with it is not tried again on every boot.
    const mark = (version: number) => sql`jsonb_set(coalesce(${assets.probe}, '{}'::jsonb), '{previews}', to_jsonb(${version}::int))`;
    await db.update(assets).set({ probe: mark(VERSION) }).where(eq(assets.id, r.id));
    // One with a still keeps it: what an extractor learns is a format that had none (onemate fork).
    if (r.probe?.preview) continue;
    try {
      const key = originalKey(r.sha256);
      // Too big to read whole: its start, and ffmpeg reads the rest from storage (a video's frame).
      const found = r.size > MAX_BUFFER_BYTES ? await previewOfStored(key, await getHead(key, 64 * 1024), r.mime) : await previewOf(await getObject(key), r.mime);
      const probe = { ...r.probe, ...found };
      const size = probe.width && probe.height ? { width: probe.width, height: probe.height } : {};
      await db.update(assets).set({ probe, ...size }).where(eq(assets.id, r.id));
    } catch (err) {
      // Storage or the database failing is worth another look at the next boot.
      await db.update(assets).set({ probe: mark(Number(r.probe?.previews ?? 0)) }).where(eq(assets.id, r.id)).catch(() => {});
      console.warn(`[artbucket] No preview for asset ${r.id}:`, err instanceof Error ? err.message : err);
    }
  }
}

/** Previews apps embed are often a little off spec (Illustrator's EPS TIFFs): decode what's there. */
const LENIENT = { failOn: "none" } as const;

type Still = { image: Sharp; size?: { width: number; height: number } };

async function still(bytes: Buffer, mime: string): Promise<Still | null> {
  const magic = bytes.subarray(0, 4).toString("latin1");
  if (magic === "%PDF") return decode("pdf", bytes);
  // A decoder failing on a file is no reason to lose the thumbnail saved in it.
  if (magic === "8BPS") return (await decode("psd", bytes).catch(() => null)) ?? xmpThumbnail(bytes);
  // LibreOffice failing on a file is no reason to lose the thumbnail saved in it.
  if (magic === "PK\x03\x04") return (await office(bytes).catch(() => null)) ?? zipPreview(bytes);
  if (bytes.readUInt32BE(0) === 0xd0cf11e0) return office(bytes);
  if (bytes.readUInt32BE(0) === 0xc5d0d3c6) return eps(bytes) ?? xmpThumbnail(bytes);
  if (isHeic(bytes)) return decode("heic", bytes);
  // Not a web image, so a TIFF here is a camera's (DNG, CR2, NEF, ARW, …): what fails LibRaw may still carry XMP.
  if (isRaw(bytes, mime)) return (await raw(bytes).catch(() => null)) ?? xmpThumbnail(bytes);
  if (mime.startsWith("video/") || isVideo(bytes)) return video(bytes);
  return xmpThumbnail(bytes);
}

/**
 * PDF, PSD and HEIC are decoded by WebAssembly and JavaScript that read
 * whatever an upload holds: in a child process of their own, never in the
 * server's, so a file that takes too long is killed at DECODE_MS, one that
 * wants too much memory fails alone (DECODE_MEMORY, and WebAssembly's capped
 * at 1 GB), and either yields no preview. At most two run at once.
 *
 * Plain JavaScript in a string: the child is `node -e`, which finds the
 * packages from the server's directory (its standalone build ships them,
 * next.config.ts). It prints a line of JSON, then the pixels: a PNG, or RGBA
 * at the size the line gives.
 */
const DECODE_MS = 30_000;
const DECODE_MEMORY = 256 * 1024 * 1024;
const decoding = gate(2);

const DECODER = String.raw`
const [, kind, path, edge, memory] = process.argv;
const { readFileSync } = await import("node:fs");
const bytes = readFileSync(path);
const send = (meta, data) => {
  process.stdout.write(JSON.stringify(meta) + "\n");
  if (data) process.stdout.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
};
if (kind === "pdf") {
  const mupdf = await import("mupdf");
  const page = mupdf.Document.openDocument(bytes, "application/pdf").loadPage(0);
  const [x0, y0, x1, y1] = page.getBounds();
  // Vector art renders at the size it will be shown at: no upscaled blur.
  const scale = Math.min(Number(edge) / Math.max(x1 - x0, y1 - y0), 8);
  // With alpha: a logo's transparent background stays transparent.
  send({ png: true }, page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, true, true).asPNG());
} else if (kind === "psd") {
  // Photoshop saves the composite unless "Maximize compatibility" was turned off.
  const { initializeCanvas, readPsd } = await import("ag-psd");
  // Pixels only, no canvas: ag-psd allocates its 8-bit buffers through this.
  initializeCanvas(
    () => { throw new Error("No canvas on the server"); },
    (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4), colorSpace: "srgb" }),
  );
  // A header can claim any size: past the limit ag-psd refuses before allocating it.
  const d = readPsd(bytes, { skipLayerImageData: true, skipThumbnail: true, useImageData: true, totalMemoryLimit: Number(memory) }).imageData;
  d?.data.length ? send({ width: d.width, height: d.height }, d.data) : send({});
} else if (kind === "heic") {
  const { default: decode } = await import("heic-decode");
  // The size first, from the header: the pixels are decoded only when they fit.
  const [image] = await decode.all({ buffer: bytes });
  if (image.width * image.height * 4 > Number(memory)) throw new Error(image.width + "x" + image.height + " is too big to decode");
  const { width, height, data } = await image.decode();
  send({ width, height }, data);
}
`;

/**
 * Never runs: these imports are where the standalone build's tracer finds the
 * decoders' packages, and what they import, to ship them for the child.
 * ponytail: an import the server never makes, kept for the tracer. A decoder
 * file of its own, traced as an entry, if the build ever offers that.
 */
if (process.env.ARTBUCKET_TRACE_DECODERS === "never set") void Promise.all([import("mupdf"), import("ag-psd"), import("heic-decode")]);

async function decode(kind: "pdf" | "psd" | "heic", bytes: Buffer): Promise<Still | null> {
  const out = await decoding
    .run(1, () =>
      inTemp(bytes, kind, (input) =>
        run(
          [process.execPath],
          ["--input-type=module", "--max-old-space-size=512", "--wasm-max-mem-pages=16384", "-e", DECODER, kind, input, String(EDGE), String(DECODE_MEMORY)],
          "",
          DECODE_MS,
        ),
      ),
    )
    .catch((err: { killed?: boolean; stderr?: Buffer }) => {
      // Said in a line, not as the command line execFile puts in its message, which holds the whole decoder.
      const why = err.killed ? `took over ${DECODE_MS / 1000}s` : (err.stderr?.toString().match(/^\w*Error: .*$/m)?.[0] ?? "failed");
      throw new Error(`Decoding the ${kind} ${why}`);
    });
  const nl = out?.indexOf(0x0a) ?? -1;
  if (!out || nl === -1) return null;
  const meta = JSON.parse(out.toString("utf8", 0, nl)) as { png?: true; width?: number; height?: number };
  const data = out.subarray(nl + 1);
  if (meta.png) return { image: sharp(data) };
  if (!meta.width || !meta.height || !data.length) return null;
  const size = { width: meta.width, height: meta.height };
  return { image: sharp(data, { raw: { ...size, channels: 4 } }).toColourspace("srgb"), size };
}

/** The biggest preview or thumbnail image in the archive: Sketch, XD, Keynote, pptx, .fig, Procreate. */
async function zipPreview(bytes: Buffer): Promise<Still | null> {
  const [best] = unzip(bytes)
    .filter((e) => e.size <= INFLATE_LIMIT && /(^|\/)[^/]*(preview|thumbnail)[^/]*\.(png|jpe?g|webp)$/i.test(e.name))
    .sort((a, b) => b.size - a.size);
  return best ? { image: sharp(await best.read(), LENIENT) } : null;
}

/** A DOS EPS header points at an embedded TIFF preview, when the app wrote one. */
function eps(bytes: Buffer): Still | null {
  const at = bytes.readUInt32LE(20);
  const length = bytes.readUInt32LE(24);
  return length ? { image: sharp(bytes.subarray(at, at + length), LENIENT) } : null;
}

/**
 * Adobe apps write base64 JPEG thumbnails into XMP (xmpGImg:image): InDesign
 * always, Illustrator in AI and EPS. Small, but better than a file icon.
 */
function xmpThumbnail(bytes: Buffer): Still | null {
  let best: Buffer | null = null;
  // On from the end tag, not the start: a file of start tags and one end would read it all once per tag.
  for (let at = bytes.indexOf("<xmpGImg:image>"), end = 0; at !== -1; at = bytes.indexOf("<xmpGImg:image>", end)) {
    end = bytes.indexOf("</xmpGImg:image>", at);
    if (end === -1) break;
    const b64 = bytes.subarray(at + 15, end).toString("latin1").replace(/&#xA;|\s/g, "");
    const jpeg = Buffer.from(b64, "base64");
    if (jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg.length > (best?.length ?? 0)) best = jpeg;
  }
  return best && { image: sharp(best, LENIENT) };
}

const ftyp = (bytes: Buffer) => (bytes.toString("latin1", 4, 8) === "ftyp" ? bytes.toString("latin1", 8, 12) : null);
const isHeic = (bytes: Buffer) => /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(ftyp(bytes) ?? "");
/** MP4 and MOV (ftyp), WebM and MKV (EBML), AVI (RIFF). */
const isVideo = (bytes: Buffer) =>
  ftyp(bytes) !== null || bytes.readUInt32BE(0) === 0x1a45dfa3 || bytes.toString("latin1", 8, 12) === "AVI ";

/**
 * A representative frame (ffmpeg's thumbnail filter, over the first few
 * seconds). Optional: without ffmpeg, video shows as its type.
 */
async function video(bytes: Buffer): Promise<Still | null> {
  // A file, not a pipe: an MP4 whose index is at the end can't be read from a stream.
  return inTemp(bytes, "video", frame);
}

/** The frame, from a path or a URL ffmpeg can seek in by range (a file too big to read whole, in storage). */
async function frame(input: string): Promise<Still | null> {
  const png = await run(
    ["ffmpeg"],
    ["-v", "error", "-i", input, "-vf", "thumbnail", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"],
    "videos will have no thumbnails",
  );
  if (!png?.length) return null;
  const { width = 0, height = 0 } = await sharp(png).metadata();
  return { image: sharp(png), size: { width, height } };
}

/**
 * The JPEG (or bitmap) a camera embeds in its RAW, full size on most bodies,
 * turned as the camera was held. Optional: without libraw-tools, RAW shows as
 * its type. Demosaicing the sensor data itself is left out: slow, and the
 * camera's own rendering is what the photographer saw.
 */
async function raw(bytes: Buffer): Promise<Still | null> {
  return inTemp(bytes, "photo.raw", async (input, dir) => {
    const done = await run(["simple_dcraw"], ["-e", input], "camera RAW will show as its type");
    if (done === null) return null;
    const names = (await readdir(dir)).filter((n) => n.startsWith("photo.raw.thumb."));
    if (!names.length) return null;
    const thumb = await readFile(join(dir, names[0]));
    const info = (await run(["raw-identify"], ["-v", input], "camera RAW previews keep the camera's orientation").catch(() => null))?.toString("latin1") ?? "";
    const turn = flipDegrees(Number(/Image flip:\s*(\d+)/.exec(info)?.[1] ?? 0));
    // Turned into new pixels: store() turns by EXIF again, and the bitmap carries none.
    const image = await sharp(thumb, LENIENT).rotate(turn).png().toBuffer();
    return { image: sharp(image) };
  });
}

/**
 * Word, PowerPoint and Excel (and OpenDocument, and their pre-2007 binary
 * formats): the first page, as LibreOffice prints it to PDF. Optional: without
 * LibreOffice, a file shows the thumbnail its app saved in it, if any.
 *
 * ponytail: a LibreOffice start per upload, a few seconds each. Keep one
 * running (unoserver) if bulk imports of documents wait on it.
 */
async function office(bytes: Buffer): Promise<Still | null> {
  const ext = officeType(bytes);
  if (ext === null) return null;
  return inTemp(bytes, `document${ext}`, async (input, dir) => {
    const done = await run(
      ["soffice", "libreoffice", "/Applications/LibreOffice.app/Contents/MacOS/soffice"],
      // Its own profile: two conversions at once would otherwise fight over one lock.
      ["--headless", `-env:UserInstallation=file://${dir}/profile`, "--convert-to", "pdf", "--outdir", dir, input],
      "Office documents will show only the thumbnail saved in them",
    );
    if (!done) return null;
    const page = await decode("pdf", await readFile(join(dir, "document.pdf")));
    // A page is paper: LibreOffice leaves it transparent, which a tile would show through.
    return page && { image: page.image.flatten({ background: "#ffffff" }) };
  });
}

/** The extension LibreOffice should see, "" for a legacy binary file it sniffs itself, null for no document. */
function officeType(bytes: Buffer): string | null {
  if (bytes.readUInt32BE(0) === 0xd0cf11e0) return "";
  const names = new Set(unzip(bytes).map((e) => e.name));
  if (names.has("word/document.xml")) return ".docx";
  if (names.has("ppt/presentation.xml")) return ".pptx";
  if (names.has("xl/workbook.xml")) return ".xlsx";
  // OpenDocument says what it is in its first entry, stored uncompressed: "mimetype".
  const odf = /application\/vnd\.oasis\.opendocument\.(text|presentation|spreadsheet|graphics)/.exec(bytes.toString("latin1", 30, 120));
  return odf ? { text: ".odt", presentation: ".odp", spreadsheet: ".ods", graphics: ".odg" }[odf[1]]! : null;
}

/** Write the bytes to a temp file for a tool that wants a path, and clean up after. */
async function inTemp<T>(bytes: Buffer, name: string, work: (path: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "artbucket-"));
  try {
    const path = join(dir, name);
    await writeFile(path, bytes);
    return await work(path, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const missing = new Set<string>();

/**
 * What a converter sees of the server's environment: enough to find itself and
 * read text, none of the server's secrets (it reads untrusted files). Its home
 * is the temp dir, so nothing it writes there outlives the upload.
 */
const childEnv = () => ({
  ...Object.fromEntries(["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ"].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
  NODE_ENV: process.env.NODE_ENV,
  HOME: tmpdir(),
  TMPDIR: tmpdir(),
});

/**
 * Run the first of `names` that is installed and return what it printed; null
 * when none is, said once in the log, with what goes without it.
 */
async function run(names: string[], args: string[], without: string, timeout = 120_000): Promise<Buffer | null> {
  for (const name of names) {
    if (missing.has(name)) continue;
    try {
      const { stdout } = await promisify(execFile)(name, args, {
        encoding: "buffer",
        maxBuffer: 256 * 1024 * 1024,
        timeout,
        env: childEnv(),
      });
      return stdout;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      missing.add(name);
      if (names.every((n) => missing.has(n))) console.warn(`[artbucket] ${names[0]} is not installed: ${without}.`);
    }
  }
  return null;
}

/** Lottie JSON (a version, a frame rate and layers), or a dotLottie zip (a manifest and animations). */
function isLottie(bytes: Buffer, mime: string) {
  if (bytes.subarray(0, 4).toString("latin1") === "PK\x03\x04") {
    const names = unzip(bytes).map((e) => e.name);
    return names.includes("manifest.json") && names.some((n) => n.startsWith("animations/"));
  }
  if (mime !== "application/json" || bytes.length > 64 * 1024 * 1024) return false;
  try {
    const j = JSON.parse(bytes.toString("utf8"));
    return typeof j?.v === "string" && typeof j.fr === "number" && Array.isArray(j.layers);
  } catch {
    return false;
  }
}

/**
 * A link: its service, an iframe to show it in, and a still where the service
 * gives one out (Figma's oEmbed, Google Drive's thumbnails), which both do only
 * for files shared by link. Private ones still embed for people signed in with access.
 */
async function link(url: string): Promise<Omit<Probe, "previews">> {
  const found = parseLink(url);
  if (!found) return {};
  const shown = { service: found.service, embed: found.embed };
  const thumbnail = found.drive
    ? `https://drive.google.com/thumbnail?id=${found.drive}&sz=w${EDGE}`
    : (await oembed(url))?.thumbnail_url;
  if (typeof thumbnail !== "string") return shown;
  try {
    const { bytes } = await fetchPublic(thumbnail, { maxBytes: 32 * 1024 * 1024 });
    return { ...shown, preview: await store(sharp(bytes)) };
  } catch {
    // A private Google file answers with a sign-in page, which isn't an image.
    return shown;
  }
}

/** The title a link's service gives it, to name the asset by. */
export async function linkTitle(url: string): Promise<string | null> {
  const found = parseLink(url);
  if (!found) return null;
  try {
    if (found.service === "Figma") {
      const title = (await oembed(url))?.title;
      return typeof title === "string" && title ? title : null;
    }
    // Shared by link, Google answers with a page titled "Name - Google Docs" (a no-break space in "Google Docs"); private, with a sign-in page.
    const { bytes } = await fetchPublic(found.embed, { maxBytes: 16 * 1024 * 1024 });
    const title = /<title>([^<]+?) - Google\s(?:Docs|Sheets|Slides|Drawings|Drive)<\/title>/.exec(bytes.toString("utf8"))?.[1];
    return title ? unescapeHtml(title) : null;
  } catch {
    return null;
  }
}

const unescapeHtml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e as string]!);

async function oembed(url: string): Promise<Record<string, unknown> | null> {
  try {
    const { bytes } = await fetchPublic(`https://www.figma.com/api/oembed?url=${encodeURIComponent(url)}`, {
      maxBytes: 64 * 1024,
    });
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

/** Store a still as PNG, by its own hash. */
async function store(image: Sharp) {
  const png = await image.rotate().resize(EDGE, EDGE, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
  const sha = createHash("sha256").update(png).digest("hex");
  await putObject(previewKey(sha), png, "image/png");
  return sha;
}
