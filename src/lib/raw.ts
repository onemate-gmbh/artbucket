/**
 * Camera RAW, told apart for its preview (lib/core/previews.ts): the JPEG a
 * camera embeds, read by LibRaw. onemate fork.
 *
 * Relative imports only: `pnpm test` runs this under plain Node.
 */

/** Camera RAW by its declared type, whatever the browser or a client calls it. */
const RAW_MIME =
  /^image\/(x-)?(adobe-dng|dng|canon-cr[23w]|nikon-nef|nikon-nrw|sony-arw|sony-sr2|sony-srf|fuji-raf|olympus-orf|panasonic-rw2|panasonic-raw|pentax-pef|samsung-srw|sigma-x3f|hasselblad-3fr|phaseone-iiq|leica-rwl|epson-erf|kodak-dcr|minolta-mrw|dcraw|raw)$/i;

/**
 * Camera RAW: by type, or by how it starts. Most are TIFF inside (DNG, CR2,
 * NEF, ARW, …: asked only of files that aren't web images, so a TIFF here is
 * a camera's), Olympus and Panasonic bend its header, Fuji and Canon's CR3
 * have their own. CR3 is ISO media like MP4: ask this before video.
 */
export function isRaw(bytes: Uint8Array, mime: string) {
  if (RAW_MIME.test(mime)) return true;
  const text = (from: number, to: number) => Buffer.from(bytes.subarray(from, to)).toString("latin1");
  const head = text(0, 4);
  return (
    ["II*\0", "MM\0*", "IIRO", "IIRS", "MMOR", "IIU\0"].includes(head) ||
    text(0, 15) === "FUJIFILMCCD-RAW" ||
    (text(4, 8) === "ftyp" && text(8, 12) === "crx ")
  );
}

/** LibRaw's flip (raw-identify's "Image flip"), as degrees to turn clockwise. */
export const flipDegrees = (flip: number) => ({ 3: 180, 5: 270, 6: 90 })[flip] ?? 0;
