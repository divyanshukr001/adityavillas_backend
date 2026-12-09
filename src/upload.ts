import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import multer from "multer";
import { v2 as cloudinary } from "cloudinary";
import { config } from "./config.js";
import { createSupabaseAdminClient, isSupabaseStorageConfigured } from "./supabase.js";
import type { SiteStore } from "./store.js";

const ALLOWED_MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/avif": ".avif",
};

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const bucketEnsureCache = new Map<string, Promise<void>>();

export interface CloudinarySettings {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  folder: string;
}

export function getCloudinarySettings(): CloudinarySettings | null {
  if (config.cloudinaryCloudName && config.cloudinaryApiKey && config.cloudinaryApiSecret) {
    return {
      cloudName: config.cloudinaryCloudName,
      apiKey: config.cloudinaryApiKey,
      apiSecret: config.cloudinaryApiSecret,
      folder: config.cloudinaryFolder || "aditya-villas",
    };
  }
  return null;
}

export function isCloudinaryConfigured(): boolean {
  return getCloudinarySettings() !== null;
}

export function isCloudMediaConfigured(): boolean {
  return isSupabaseStorageConfigured() || isCloudinaryConfigured();
}

function configureCloudinary(settings: CloudinarySettings): void {
  cloudinary.config({
    cloud_name: settings.cloudName,
    api_key: settings.apiKey,
    api_secret: settings.apiSecret,
    secure: true,
  });
}

export function createUploadMiddleware(uploadsDir: string = config.uploadsDir) {
  const useMemory = isCloudMediaConfigured() || config.isProd || config.isHostedPlatform;
  const storage = useMemory
    ? multer.memoryStorage()
    : multer.diskStorage({
        destination: async (_req, _file, cb) => {
          try {
            await fs.mkdir(uploadsDir, { recursive: true });
            cb(null, uploadsDir);
          } catch (err) {
            cb(err as Error, uploadsDir);
          }
        },
        filename: (_req, file, cb) => {
          const ext = ALLOWED_MIME_TO_EXT[file.mimetype.toLowerCase()] || ".jpg";
          const uniqueName = `img-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${ext}`;
          cb(null, uniqueName);
        },
      });

  return multer({
    storage,
    limits: {
      fileSize: MAX_UPLOAD_BYTES, // 8 MB per image
      files: 10,
    },
    fileFilter: (_req, file, cb) => {
      if (!ALLOWED_MIME_TO_EXT[file.mimetype.toLowerCase()]) {
        cb(new Error("Unsupported image format. Please upload JPG, PNG, WebP, or AVIF."));
        return;
      }
      cb(null, true);
    },
  });
}

async function ensureSupabaseBucket(bucket: string): Promise<void> {
  const cached = bucketEnsureCache.get(bucket);
  if (cached) {
    return cached;
  }

  const run = (async () => {
    const client = createSupabaseAdminClient();
    const { data: buckets, error: listError } = await client.storage.listBuckets();
    if (listError) {
      throw new Error(`Supabase storage check failed: ${listError.message}`);
    }

    const existing = buckets?.find((b) => b.name === bucket || b.id === bucket);
    if (!existing) {
      const { error: createError } = await client.storage.createBucket(bucket, {
        public: true,
        fileSizeLimit: MAX_UPLOAD_BYTES,
      });
      if (createError && !createError.message.toLowerCase().includes("already exists")) {
        throw new Error(`Failed to create Supabase storage bucket "${bucket}": ${createError.message}`);
      }
      return;
    }

    if (!existing.public) {
      const { error: updateError } = await client.storage.updateBucket(bucket, {
        public: true,
        fileSizeLimit: MAX_UPLOAD_BYTES,
      });
      if (updateError) {
        throw new Error(`Failed to configure public bucket "${bucket}": ${updateError.message}`);
      }
    }
  })().catch((err) => {
    bucketEnsureCache.delete(bucket);
    throw err;
  });

  bucketEnsureCache.set(bucket, run);
  return run;
}

export async function uploadBufferToSupabase(
  buffer: Buffer,
  mimetype: string,
  bucket: string = config.supabaseStorageBucket
): Promise<{ publicUrl: string; objectPath: string }> {
  await ensureSupabaseBucket(bucket);

  const normalizedMime = mimetype.toLowerCase() === "image/jpg" ? "image/jpeg" : mimetype.toLowerCase();
  const ext = ALLOWED_MIME_TO_EXT[normalizedMime] || ".jpg";
  const objectPath = `uploads/${Date.now()}-${crypto.randomUUID().slice(0, 8)}${ext}`;

  const client = createSupabaseAdminClient();
  const { error: uploadError } = await client.storage
    .from(bucket)
    .upload(objectPath, buffer, {
      contentType: normalizedMime || "image/jpeg",
      cacheControl: "31536000",
      upsert: false,
    });

  if (uploadError) {
    throw new Error(`Supabase upload failed: ${uploadError.message}`);
  }

  const { data } = client.storage.from(bucket).getPublicUrl(objectPath);
  if (!data?.publicUrl) {
    throw new Error("Supabase did not return a public image URL.");
  }

  return { publicUrl: data.publicUrl, objectPath };
}

function extractCloudinaryError(err: unknown): Error & { status?: number } {
  const raw = err as {
    message?: string;
    http_code?: number;
    status?: number;
    error?: { message?: string; http_code?: number };
  };
  const msg = raw?.error?.message || raw?.message || "Cloudinary image upload failed.";
  const code = raw?.status || raw?.http_code || raw?.error?.http_code;
  const wrapped = new Error(msg) as Error & { status?: number };
  // Never emit 401 from an upstream storage failure so the owner BFF does not drop the owner session
  if (code === 401 || code === 403) {
    wrapped.status = 502;
  } else if (typeof code === "number" && code >= 400 && code < 600) {
    wrapped.status = code;
  }
  return wrapped;
}

export function uploadBufferToCloudinary(
  buffer: Buffer,
  settings: CloudinarySettings
): Promise<string> {
  if (!/^[a-zA-Z0-9_-]+$/.test(settings.cloudName)) {
    const err = new Error(
      "Invalid CLOUDINARY_CLOUD_NAME format in server configuration. Remove stray characters such as '+' or spaces."
    ) as Error & { status?: number };
    err.status = 400;
    return Promise.reject(err);
  }
  configureCloudinary(settings);
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: settings.folder,
        resource_type: "image",
      },
      (err, result) => {
        if (err || !result?.secure_url) {
          reject(
            err
              ? extractCloudinaryError(err)
              : new Error("Cloudinary did not return an image URL.")
          );
          return;
        }
        resolve(result.secure_url);
      }
    );
    stream.end(buffer);
  });
}

export async function uploadLocalFileToCloudinary(
  filePath: string,
  settings?: CloudinarySettings
): Promise<string> {
  const activeSettings = settings || getCloudinarySettings();
  if (!activeSettings) {
    throw new Error("Cloudinary credentials are not configured.");
  }
  const buffer = await fs.readFile(filePath);
  return uploadBufferToCloudinary(buffer, activeSettings);
}

export async function uploadFilesToStorage(
  files: Express.Multer.File[],
  _uploadsDir: string = config.uploadsDir
): Promise<string[]> {
  if (isSupabaseStorageConfigured()) {
    const bucket = config.supabaseStorageBucket;
    const uploaded: Array<{ publicUrl: string; objectPath: string }> = [];
    try {
      for (const file of files) {
        if (!file.buffer) {
          throw new Error("Missing image buffer for Supabase Storage upload.");
        }
        const res = await uploadBufferToSupabase(file.buffer, file.mimetype || "image/jpeg", bucket);
        uploaded.push(res);
      }
      return uploaded.map((item) => item.publicUrl);
    } catch (err) {
      if (uploaded.length > 0) {
        const client = createSupabaseAdminClient();
        await client.storage
          .from(bucket)
          .remove(uploaded.map((u) => u.objectPath))
          .catch(() => {});
      }
      throw err;
    }
  }

  const cloudinarySettings = getCloudinarySettings();
  if (cloudinarySettings) {
    const uploadedUrls: string[] = [];
    try {
      for (const file of files) {
        if (!file.buffer) {
          throw new Error("Missing image buffer for Cloudinary upload.");
        }
        const url = await uploadBufferToCloudinary(file.buffer, cloudinarySettings);
        uploadedUrls.push(url);
      }
      return uploadedUrls;
    } catch (err) {
      for (const url of uploadedUrls) {
        await destroyCloudinaryUrl(url, cloudinarySettings).catch(() => {});
      }
      throw err;
    }
  }

  if (config.isProd || config.isHostedPlatform) {
    const err = new Error(
      "Cloud image storage is not configured on the server."
    ) as Error & { status?: number };
    err.status = 503;
    throw err;
  }

  return files.map((file) => `/uploads/${file.filename}`);
}

export function extractSupabaseStoragePath(
  url: string,
  expectedSupabaseUrl: string = config.supabaseUrl,
  expectedBucket: string = config.supabaseStorageBucket
): string | null {
  if (!expectedSupabaseUrl || !expectedBucket) return null;
  try {
    const parsed = new URL(url);
    const base = new URL(expectedSupabaseUrl);
    if (parsed.origin !== base.origin) return null;

    const prefix = `/storage/v1/object/public/${encodeURIComponent(expectedBucket)}/`;
    const rawPrefix = `/storage/v1/object/public/${expectedBucket}/`;
    const activePrefix = parsed.pathname.startsWith(prefix)
      ? prefix
      : parsed.pathname.startsWith(rawPrefix)
      ? rawPrefix
      : null;

    if (!activePrefix) return null;
    const objectPath = decodeURIComponent(parsed.pathname.slice(activePrefix.length));
    return objectPath || null;
  } catch {
    return null;
  }
}

export function extractCloudinaryPublicId(
  url: string,
  expectedCloudName?: string
): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== "res.cloudinary.com") return null;
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 4) return null;
    const [cloudName, resourceType, deliveryType, ...rest] = parts;
    if (expectedCloudName && cloudName !== expectedCloudName) return null;
    if (resourceType !== "image" || deliveryType !== "upload") return null;

    const versionIdx = rest.findIndex((seg) => /^v\d+$/.test(seg));
    const publicParts = versionIdx >= 0 ? rest.slice(versionIdx + 1) : rest;
    if (publicParts.length === 0) return null;

    const joined = publicParts.join("/");
    return joined.replace(/\.[a-zA-Z0-9]+$/, "");
  } catch {
    return null;
  }
}

async function destroyCloudinaryUrl(
  url: string,
  settings: CloudinarySettings
): Promise<void> {
  const publicId = extractCloudinaryPublicId(url, settings.cloudName);
  if (!publicId) return;
  configureCloudinary(settings);
  await cloudinary.uploader.destroy(publicId, { resource_type: "image" });
}

export async function cleanupUnusedUploads(
  store: SiteStore,
  candidateUrls: string[],
  uploadsDir: string = config.uploadsDir
): Promise<void> {
  const resolvedUploads = path.resolve(uploadsDir);
  const cloudinarySettings = getCloudinarySettings();
  const hasSupabase = isSupabaseStorageConfigured();

  for (const url of candidateUrls) {
    if (!url || store.isUploadReferenced(url)) continue;

    if (hasSupabase) {
      const objectPath = extractSupabaseStoragePath(url);
      if (objectPath) {
        try {
          const client = createSupabaseAdminClient();
          const { error } = await client.storage
            .from(config.supabaseStorageBucket)
            .remove([objectPath]);
          if (error) {
            console.warn("[Supabase Storage] Failed to remove unused asset:", error.message);
          }
        } catch (err) {
          console.warn("[Supabase Storage] Cleanup error:", (err as Error).message);
        }
        continue;
      }
    }

    if (cloudinarySettings && url.startsWith("https://res.cloudinary.com/")) {
      await destroyCloudinaryUrl(url, cloudinarySettings).catch((err) => {
        console.warn("[Cloudinary] Failed to destroy unused asset:", (err as Error).message);
      });
      continue;
    }

    if (url.startsWith("/uploads/")) {
      const filename = path.basename(url);
      const targetPath = path.resolve(resolvedUploads, filename);
      if (!targetPath.startsWith(resolvedUploads + path.sep)) continue;
      try {
        await fs.unlink(targetPath);
      } catch {
        // Ignore if file was already deleted
      }
    }
  }
}
