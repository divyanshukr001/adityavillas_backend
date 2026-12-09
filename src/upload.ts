import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import multer from "multer";
import { v2 as cloudinary } from "cloudinary";
import { config } from "./config.js";
import type { SiteStore } from "./store.js";

const ALLOWED_MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/avif": ".avif",
};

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

function configureCloudinary(settings: CloudinarySettings): void {
  cloudinary.config({
    cloud_name: settings.cloudName,
    api_key: settings.apiKey,
    api_secret: settings.apiSecret,
    secure: true,
  });
}

export function createUploadMiddleware(uploadsDir: string = config.uploadsDir) {
  const useMemory = isCloudinaryConfigured() || config.isProd;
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
          const ext = ALLOWED_MIME_TO_EXT[file.mimetype] || ".jpg";
          const uniqueName = `img-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${ext}`;
          cb(null, uniqueName);
        },
      });

  return multer({
    storage,
    limits: {
      fileSize: 8 * 1024 * 1024, // 8 MB per image
      files: 10,
    },
    fileFilter: (_req, file, cb) => {
      if (!ALLOWED_MIME_TO_EXT[file.mimetype]) {
        cb(new Error("Unsupported image format. Please upload JPG, PNG, WebP, or AVIF."));
        return;
      }
      cb(null, true);
    },
  });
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
      // Clean up any partial uploads from this batch
      for (const url of uploadedUrls) {
        await destroyCloudinaryUrl(url, cloudinarySettings).catch(() => {});
      }
      throw err;
    }
  }

  if (config.isProd) {
    const err = new Error(
      "Cloudinary image storage is not configured on the server."
    ) as Error & { status?: number };
    err.status = 503;
    throw err;
  }

  return files.map((file) => `/uploads/${file.filename}`);
}

export function extractCloudinaryPublicId(
  url: string,
  expectedCloudName?: string
): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== "res.cloudinary.com") return null;
    const parts = parsed.pathname.split("/").filter(Boolean);
    // Expected: /<cloud_name>/image/upload/(optional transforms/v1234)/<folder>/<public_id>.<ext>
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

  for (const url of candidateUrls) {
    if (!url || store.isUploadReferenced(url)) continue;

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
