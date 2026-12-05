import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import multer from "multer";
import { config } from "./config.js";
const ALLOWED_MIME_TO_EXT = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/avif": ".avif",
};
export function createUploadMiddleware(uploadsDir = config.uploadsDir) {
    const storage = multer.diskStorage({
        destination: async (_req, _file, cb) => {
            try {
                await fs.mkdir(uploadsDir, { recursive: true });
                cb(null, uploadsDir);
            }
            catch (err) {
                cb(err, uploadsDir);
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
export async function cleanupUnusedUploads(store, candidateUrls, uploadsDir = config.uploadsDir) {
    const resolvedUploads = path.resolve(uploadsDir);
    for (const url of candidateUrls) {
        if (!url || !url.startsWith("/uploads/"))
            continue;
        if (store.isUploadReferenced(url))
            continue;
        const filename = path.basename(url);
        const targetPath = path.resolve(resolvedUploads, filename);
        if (!targetPath.startsWith(resolvedUploads + path.sep))
            continue;
        try {
            await fs.unlink(targetPath);
        }
        catch {
            // Ignore if file was already deleted
        }
    }
}
