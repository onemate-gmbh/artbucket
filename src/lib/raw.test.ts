import assert from "node:assert/strict";
import { test } from "node:test";
import { flipDegrees, isRaw } from "./raw.ts";

const bytes = (s: string) => Buffer.from(s.padEnd(32, "\0"), "latin1");

test("camera RAW is known by its type", () => {
  for (const mime of ["image/x-sony-arw", "image/x-adobe-dng", "image/x-canon-cr3", "image/x-nikon-nef", "image/x-fuji-raf", "image/x-panasonic-rw2"]) {
    assert.ok(isRaw(bytes("?"), mime), mime);
  }
  assert.ok(!isRaw(bytes("?"), "image/jpeg"));
  assert.ok(!isRaw(bytes("?"), "application/octet-stream"));
});

test("camera RAW is known by how it starts, whatever it was called", () => {
  const any = "application/octet-stream";
  assert.ok(isRaw(bytes("II*\0"), any), "TIFF-based: DNG, CR2, NEF, ARW");
  assert.ok(isRaw(bytes("MM\0*"), any), "TIFF, big-endian");
  assert.ok(isRaw(bytes("IIRO"), any), "Olympus ORF");
  assert.ok(isRaw(bytes("IIU\0"), any), "Panasonic RW2");
  assert.ok(isRaw(bytes("FUJIFILMCCD-RAW 0201"), any), "Fuji RAF");
  assert.ok(isRaw(bytes("\0\0\0\x18ftypcrx "), any), "Canon CR3");
  assert.ok(!isRaw(bytes("\0\0\0\x18ftypisom"), "video/mp4"), "an MP4 is a video");
  assert.ok(!isRaw(bytes("%PDF-1.7"), "application/pdf"));
});

test("LibRaw's flip turns the preview as the camera was held", () => {
  assert.equal(flipDegrees(0), 0);
  assert.equal(flipDegrees(3), 180);
  assert.equal(flipDegrees(5), 270);
  assert.equal(flipDegrees(6), 90);
  assert.equal(flipDegrees(7), 0);
});
