import { createHash } from "node:crypto";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetBucketLifecycleConfigurationCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "@/lib/env";

const client = (endpoint: string) => new S3Client({
  endpoint,
  region: env.S3_REGION,
  forcePathStyle: env.S3_FORCE_PATH_STYLE,
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  },
  // AWS SDK v3 adds a CRC32 checksum to every request by default. Most
  // S3-compatible providers (R2, B2, SeaweedFS, older MinIO) reject it, and it
  // also leaks into presigned URLs and breaks browser PUTs.
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
  // The SDK waits forever by default: a stalled storage call would hold its
  // socket, and an upload its database connection, until the process restarts.
  // The socket limit is idle time, so a large file still takes as long as it needs.
  requestHandler: { connectionTimeout: 5_000, socketTimeout: 30_000 },
});

export const s3 = client(env.S3_ENDPOINT);
/** Signs what a browser sends straight to storage, for the address a browser can reach. */
const signer = env.S3_PUBLIC_ENDPOINT ? client(env.S3_PUBLIC_ENDPOINT) : s3;

const BUCKET = env.S3_BUCKET;

/** Content-addressed key for an original. */
export const originalKey = (sha256: string) => `assets/${sha256}`;

/** Renditions are keyed by content hash, so identical files share them. */
export const renditionKey = (sha256: string, transform: string, ext: string) =>
  `renditions/${sha256}/${transform}.${ext}`;

/** A still derived from a file sharp can't read (lib/core/previews.ts), by the still's own hash. */
export const previewKey = (sha256: string) => `previews/${sha256}`;

/** Temp landing spot for a browser upload, before its hash is known: the project's, so no other can promote it. */
export const stagingKey = (projectId: string, token: string) => `staging/${projectId}/${token}`;

/**
 * The advisory lock class (with hashtext of the hash) held while the row that
 * holds an original lands, after making sure the original is there, and while
 * one is swept: an upload of the same bytes in another project never loses
 * them to the sweeper.
 */
export const BYTES_LOCK = 71;

/** Every object under a prefix, a page at a time, with when it was last written. */
export async function* listObjects(prefix: string) {
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token }));
    for (const o of page.Contents ?? []) if (o.Key) yield { key: o.Key, modified: o.LastModified ?? new Date(0) };
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

/** Content-Length is signed in: storage refuses a body of any other size than the one claimed. */
export async function presignPut(key: string, contentType: string, contentLength: number, expiresIn = 900) {
  return getSignedUrl(
    signer,
    new PutObjectCommand({ Bucket: BUCKET, Key: key, ContentType: contentType, ContentLength: contentLength }),
    { expiresIn },
  );
}

/**
 * A file past one PUT goes up in parts: a multipart upload at `key`, and a
 * signed PUT for each part with its length signed in, so the parts add up to
 * the size claimed. The upload id stays in storage: completeParts finds it by
 * the key. Each URL is good for `expiresIn` from now, the last part's too.
 */
export async function presignParts(key: string, contentType: string, size: number, partSize: number, expiresIn: number) {
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: key, ContentType: contentType }));
  const n = Math.ceil(size / partSize);
  return Promise.all(
    Array.from({ length: n }, (_, i) =>
      getSignedUrl(
        signer,
        new UploadPartCommand({
          Bucket: BUCKET,
          Key: key,
          UploadId,
          PartNumber: i + 1,
          ContentLength: i < n - 1 ? partSize : size - partSize * (n - 1),
        }),
        { expiresIn },
      ),
    ),
  );
}

/**
 * Join the parts uploaded at `key` into its object and return its size; null
 * when no upload in parts is open there, or a part is missing in between.
 * A missing last part makes the object short: the caller compares sizes.
 */
export async function completeParts(key: string): Promise<number | null> {
  const open = await s3.send(new ListMultipartUploadsCommand({ Bucket: BUCKET, Prefix: key }));
  const upload = open.Uploads?.find((u) => u.Key === key && u.UploadId);
  if (!upload) return null;
  const parts: { PartNumber: number; ETag: string }[] = [];
  let marker: string | undefined;
  do {
    const page = await s3.send(new ListPartsCommand({ Bucket: BUCKET, Key: key, UploadId: upload.UploadId, PartNumberMarker: marker }));
    for (const p of page.Parts ?? []) if (p.PartNumber && p.ETag) parts.push({ PartNumber: p.PartNumber, ETag: p.ETag });
    marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
  } while (marker);
  parts.sort((a, b) => a.PartNumber - b.PartNumber);
  if (!parts.length || parts.some((p, i) => p.PartNumber !== i + 1)) return null;
  await s3.send(
    new CompleteMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId: upload.UploadId, MultipartUpload: { Parts: parts } }),
  );
  return sizeOf(key);
}

/** The sha256 of an object, read as a stream: a file of any size, never whole in memory. */
export async function hashObject(key: string) {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  const hash = createHash("sha256");
  for await (const chunk of res.Body as AsyncIterable<Uint8Array>) hash.update(chunk);
  return hash.digest("hex");
}

/** The first `length` bytes of an object (all of it when shorter). */
export async function getHead(key: string, length: number) {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: `bytes=0-${length - 1}` }));
  return Buffer.from(await res.Body!.transformToByteArray());
}

/** A GET the server's own tools (ffmpeg) can read an object from, by range. */
export function presignGet(key: string, expiresIn = 3600) {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn });
}

/** The size of a part when storage copies an object in parts. */
const COPY_PART = 256 * 1024 * 1024;

/**
 * Copy an object of `size` bytes inside storage, in parts of COPY_PART, a
 * few at once: no byte passes through the server, and each request is short
 * (one CopyObject of gigabytes would sit silent past the socket timeout).
 */
export async function copyObject(from: string, to: string, contentType: string, size: number) {
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: to, ContentType: contentType }));
  try {
    const n = Math.max(1, Math.ceil(size / COPY_PART));
    const parts: { PartNumber: number; ETag: string }[] = new Array(n);
    let next = 0;
    const worker = async () => {
      while (next < n) {
        const i = next++;
        const end = Math.min(size, (i + 1) * COPY_PART) - 1;
        const res = await s3.send(
          new UploadPartCopyCommand({
            Bucket: BUCKET,
            Key: to,
            UploadId,
            PartNumber: i + 1,
            CopySource: `${BUCKET}/${from}`,
            CopySourceRange: `bytes=${i * COPY_PART}-${end}`,
          }),
        );
        parts[i] = { PartNumber: i + 1, ETag: res.CopyPartResult!.ETag! };
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, n) }, worker));
    await s3.send(new CompleteMultipartUploadCommand({ Bucket: BUCKET, Key: to, UploadId, MultipartUpload: { Parts: parts } }));
  } catch (err) {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: to, UploadId })).catch(() => {});
    throw err;
  }
}

export async function getObject(key: string) {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  return Buffer.from(await res.Body!.transformToByteArray());
}

/**
 * An object as a stream, for serving without holding it in memory. With a
 * `Range`, part of it: S3 parses the range and says which bytes it sent.
 */
export async function getStream(key: string, range?: string) {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: range }));
  return { body: res.Body!.transformToWebStream(), length: res.ContentLength!, contentRange: res.ContentRange };
}

export async function putObject(key: string, body: Buffer, contentType: string) {
  await s3.send(
    new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body, ContentType: contentType }),
  );
}

export async function deleteObject(key: string) {
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

/** Its size in bytes, or null when there is no such object. */
export async function sizeOf(key: string) {
  try {
    return (await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }))).ContentLength ?? 0;
  } catch {
    return null;
  }
}

export const exists = async (key: string) => (await sizeOf(key)) !== null;

/**
 * Uploads abandoned before promotion would sit in staging/ forever, and
 * renditions pile up for every size ever asked for. Both are safe to expire:
 * a staged upload lives minutes, a rendition regenerates on its next request.
 */
/** How long a rendition is kept: a request after that makes it again. Storage counts it for as long (lib/core/usage.ts). */
export const RENDITION_DAYS = 30;

const LIFECYCLE = [
  { ID: "artbucket-staging", Filter: { Prefix: "staging/" }, Status: "Enabled" as const, Expiration: { Days: 1 } },
  { ID: "artbucket-renditions", Filter: { Prefix: "renditions/" }, Status: "Enabled" as const, Expiration: { Days: RENDITION_DAYS } },
];

/**
 * Create the bucket if it is missing and allow browser PUTs from APP_URL.
 *
 * Direct-to-storage uploads mean the browser talks to S3, so the bucket needs a
 * CORS rule. Some providers only allow that from their console - a failure here
 * is logged and tolerated rather than fatal.
 */
let ensured: Promise<void> | null = null;

export function ensureBucket() {
  ensured ??= (async () => {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: BUCKET }));
    } catch {
      await s3.send(new CreateBucketCommand({ Bucket: BUCKET })).catch(() => {});
    }
    try {
      await s3.send(
        new PutBucketCorsCommand({
          Bucket: BUCKET,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedOrigins: [env.APP_URL],
                AllowedMethods: ["PUT", "GET", "HEAD"],
                AllowedHeaders: ["*"],
                ExposeHeaders: ["ETag"],
                MaxAgeSeconds: 3600,
              },
            ],
          },
        }),
      );
    } catch (err) {
      console.warn(
        `[artbucket] Could not set CORS on bucket "${BUCKET}". If browser uploads fail, ` +
          `allow PUT from ${env.APP_URL} in your provider's console.`,
        err instanceof Error ? err.message : err,
      );
    }
    // Setting lifecycle replaces every rule on the bucket, so rules someone
    // already set are left alone.
    try {
      const rules = await s3
        .send(new GetBucketLifecycleConfigurationCommand({ Bucket: BUCKET }))
        .then((r) => r.Rules ?? [], () => []);
      if (!rules.length) {
        await s3.send(
          new PutBucketLifecycleConfigurationCommand({ Bucket: BUCKET, LifecycleConfiguration: { Rules: LIFECYCLE } }),
        );
      }
    } catch (err) {
      console.warn(
        `[artbucket] Could not set lifecycle rules on bucket "${BUCKET}". Expire staging/ after 1 day ` +
          `and renditions/ after 30 in your provider's console, or they grow forever.`,
        err instanceof Error ? err.message : err,
      );
    }
  })();
  return ensured;
}
