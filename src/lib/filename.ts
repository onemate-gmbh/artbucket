/**
 * Truncate a file name for display: shorten the stem, always keep the
 * extension. `fox_turnaround_v3_final.psd` must never render as `fox_tur…`,
 * because the extension is the part that tells you what the file is.
 */
export function truncateFilename(name: string, max = 24): string {
  // By code point, not UTF-16 unit: a cut through an emoji leaves half of it, which shows as �.
  if ([...name].length <= max) return name;

  const dot = name.lastIndexOf(".");
  // No extension, or a dot-file, or an extension longer than the budget: trim the end.
  const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : "";
  const stem = ext ? name.slice(0, dot) : name;

  const room = max - ext.length - 1; // 1 for the ellipsis
  if (room <= 0) return [...name].slice(0, Math.max(1, max - 1)).join("") + "…";

  const chars = [...stem];
  const head = Math.ceil(room / 2);
  const tail = room - head;
  return `${chars.slice(0, head).join("")}…${tail > 0 ? chars.slice(-tail).join("") : ""}${ext}`;
}

/**
 * A Content-Disposition naming the file, as RFC 6266 has it: `filename*` in
 * UTF-8, percent-encoded past what encodeURIComponent leaves, since a ' ( )
 * or * there is outside RFC 5987 and Chrome drops a value with a third quote.
 * Before it, `filename` in plain ASCII for what reads no `filename*` (curl -J):
 * anything else, a quote or a backslash, is an underscore.
 */
export const disposition = (kind: "inline" | "attachment", filename: string) =>
  `${kind}; filename="${filename.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** An asset as names go: what the app calls it is its title, else its file name. */
type Named = { filename: string; metadata?: { title?: string | null } | null };

/** The name without the file's own extension, and the extension the bytes have: `ext` (a rendition's), else that one. */
function nameParts(a: Named, ext?: string) {
  const own = a.filename.match(/\.([a-z0-9]{1,10})$/i)?.[1] ?? "";
  const name = a.metadata?.title || a.filename;
  const stem = own && name.toLowerCase().endsWith(`.${own.toLowerCase()}`) ? name.slice(0, -own.length - 1) : name;
  return { stem, ext: ext ?? own };
}

/** What the file is saved as: "Summer hero.jpg", or "Summer hero.webp" for its WebP rendition. */
export function savedName(a: Named, ext?: string) {
  const { stem, ext: e } = nameParts(a, ext);
  return e ? `${stem}.${e}` : stem;
}

/**
 * The same as a link's last segment: summer-hero.webp. ASCII letters and
 * digits only, so it reads the same pasted anywhere; null when nothing is
 * left of the name (all in another script) or the bytes have no extension,
 * since a link's name is the segment with a dot (lib/asset-url.ts).
 */
export function linkName(a: Named, ext?: string) {
  const { stem, ext: e } = nameParts(a, ext);
  const slug = stem
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "");
  return slug && e ? `${slug}.${e.toLowerCase()}` : null;
}

/** The uppercase file-type badge: PSD, PNG, JPG. */
export function fileTypeBadge(filename: string, mime: string, probe?: Record<string, unknown> | null): string {
  // A link is named by its title, whose dots say nothing about it: its service says what it is.
  if (mime === "text/uri-list") return typeof probe?.service === "string" ? probe.service.toUpperCase() : "LINK";
  const dot = filename.lastIndexOf(".");
  // Up to ten letters after the dot: .lottie and .procreate are extensions too; "v1.2 final" is no extension.
  if (dot > 0 && /^\.[a-z0-9]{1,10}$/i.test(filename.slice(dot))) return filename.slice(dot + 1).toUpperCase();
  // No extension: the type says it, but "octet-stream" says nothing and "x-" is no part of a name.
  const sub = mime.split("/")[1];
  return !sub || sub === "octet-stream" ? "FILE" : sub.replace(/^x-/, "").toUpperCase();
}

/**
 * Byte sizes for the meta row. One decimal above bytes while the number stays
 * under 100, matching the scale's own sample: `4096 × 2731 · 12.4 MB · 2 d ago`.
 */
export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i > 0 && n < 100 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

/**
 * The largest file one upload takes. Up to MAX_PUT_BYTES it goes up in one
 * signed PUT, past that in parts (lib/core/assets.ts createUploadTicket).
 * Finalize reads a file whole only up to MAX_BUFFER_BYTES; a bigger one is
 * hashed as a stream and copied in storage, never held in memory.
 */
export const MAX_UPLOAD_BYTES = 100 * 1024 ** 3;
/** One signed PUT: S3's own limit for a single write. A browser upload is one PUT, so this is its limit. */
export const MAX_PUT_BYTES = 5 * 1024 ** 3;
/** What finalize reads into memory to hash, probe and preview; past it, a file is streamed. */
export const MAX_BUFFER_BYTES = 512 * 1024 * 1024;

/**
 * The part size for a file past one PUT: 512 MiB, or more to stay within
 * S3's 10,000 parts. A client holds at most a part at a time, or streams it.
 */
export const partSize = (size: number) => Math.max(MAX_BUFFER_BYTES, Math.ceil(size / 10_000 / 1024 ** 2) * 1024 ** 2);

/** Why a file is too big to upload (by default in one PUT, as a browser does), in units a person reads; null when it isn't. */
export const tooLargeToUpload = (size: number, max = MAX_PUT_BYTES) =>
  size > max ? `Files up to ${formatBytes(max)}; this one is ${formatBytes(size)}` : null;
