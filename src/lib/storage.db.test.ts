import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { completeParts, copyObject, ensureBucket, getHead, getObject, hashObject, presignParts, sizeOf } from "@/lib/storage";

await ensureBucket();

const MiB = 1024 * 1024;

test("a file in parts: each part PUT to its own signed URL, joined, hashed as a stream and copied in storage", async () => {
  const key = `staging/test/${randomUUID()}`;
  const bytes = Buffer.alloc(5 * MiB + 10);
  for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i % 251;
  const urls = await presignParts(key, "video/mp4", bytes.length, 5 * MiB, 600);
  assert.equal(urls.length, 2);
  for (const [i, url] of urls.entries()) {
    const res = await fetch(url, { method: "PUT", body: bytes.subarray(i * 5 * MiB, (i + 1) * 5 * MiB), headers: { "Content-Type": "video/mp4" } });
    assert.ok(res.ok, `part ${i + 1}: ${res.status}`);
  }
  assert.equal(await sizeOf(key), null, "not an object before it is joined");
  assert.equal(await completeParts(key), bytes.length);
  assert.equal(await hashObject(key), createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(await getHead(key, 16), bytes.subarray(0, 16));
  const copy = `staging/test/${randomUUID()}`;
  await copyObject(key, copy, "video/mp4", bytes.length);
  assert.deepEqual(await getObject(copy), bytes);
});

test("parts with one missing in between are not joined", async () => {
  const key = `staging/test/${randomUUID()}`;
  const urls = await presignParts(key, "video/mp4", 10 * MiB + 1, 5 * MiB, 600);
  for (const i of [0, 2]) {
    const res = await fetch(urls[i], { method: "PUT", body: Buffer.alloc(i === 2 ? 1 : 5 * MiB), headers: { "Content-Type": "video/mp4" } });
    assert.ok(res.ok);
  }
  assert.equal(await completeParts(key), null);
  assert.equal(await completeParts(`staging/test/${randomUUID()}`), null, "no upload there at all");
});
