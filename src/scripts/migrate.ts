import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import {
  createDatabasePool,
  ensureSchema,
  hasExistingDatabaseData,
  insertStateIntoDb,
  loadFullStateFromDb,
  withTransaction,
} from "../db.js";
import { createDefaultContent, createDefaultState } from "../store.js";
import {
  getCloudinarySettings,
  uploadLocalFileToCloudinary,
} from "../upload.js";
import type { SiteState } from "../types.js";

function parseArgs(argv: string[]) {
  let sourcePath = path.join(config.dataDir, "store.json");
  let mergeMissing = false;

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--source" && argv[i + 1]) {
      sourcePath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--merge-missing") {
      mergeMissing = true;
    }
  }

  return { sourcePath, mergeMissing };
}

async function migrateImageUrl(
  url: string,
  uploadsDir: string,
  uploadedCache: Map<string, string>
): Promise<string> {
  if (!url || !url.startsWith("/uploads/")) return url;
  if (uploadedCache.has(url)) {
    return uploadedCache.get(url)!;
  }

  const cloudinarySettings = getCloudinarySettings();
  if (!cloudinarySettings) {
    throw new Error(
      `Found local image "${url}" in store data, but Cloudinary credentials are not configured.`
    );
  }

  const resolvedUploads = path.resolve(uploadsDir);
  const filename = path.basename(url);
  const localPath = path.resolve(resolvedUploads, filename);
  if (!localPath.startsWith(resolvedUploads + path.sep)) {
    throw new Error(`Invalid local upload path: ${url}`);
  }

  await fs.access(localPath);
  const secureUrl = await uploadLocalFileToCloudinary(localPath, cloudinarySettings);
  uploadedCache.set(url, secureUrl);
  return secureUrl;
}

async function rewriteLocalImagesToCloudinary(
  state: SiteState,
  uploadsDir: string
): Promise<{ state: SiteState; migratedCount: number }> {
  const uploadedCache = new Map<string, string>();
  const cloned = structuredClone(state);

  if (cloned.content.heroImageUrl) {
    cloned.content.heroImageUrl = await migrateImageUrl(
      cloned.content.heroImageUrl,
      uploadsDir,
      uploadedCache
    );
  }
  if (cloned.content.aboutImageUrl) {
    cloned.content.aboutImageUrl = await migrateImageUrl(
      cloned.content.aboutImageUrl,
      uploadsDir,
      uploadedCache
    );
  }
  for (const room of cloned.rooms) {
    const nextPhotos: string[] = [];
    for (const p of room.photos) {
      nextPhotos.push(await migrateImageUrl(p, uploadsDir, uploadedCache));
    }
    room.photos = nextPhotos;
  }
  for (const item of cloned.gallery) {
    item.imageUrl = await migrateImageUrl(item.imageUrl, uploadsDir, uploadedCache);
  }
  for (const fac of cloned.facilities) {
    if (fac.imageUrl) {
      fac.imageUrl = await migrateImageUrl(fac.imageUrl, uploadsDir, uploadedCache);
    }
  }

  return { state: cloned, migratedCount: uploadedCache.size };
}

async function main() {
  if (!config.databaseUrl) {
    throw new Error("DATABASE_URL must be set to run the Neon PostgreSQL migration.");
  }

  const { sourcePath, mergeMissing } = parseArgs(process.argv.slice(2));
  console.log(`[Migrate] Reading source JSON: ${sourcePath}`);

  let rawJson: string;
  try {
    rawJson = await fs.readFile(sourcePath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(`Source file not found: ${sourcePath}`);
    }
    throw err;
  }

  const parsed = JSON.parse(rawJson) as { state?: Partial<SiteState> } & Partial<SiteState>;
  const rawState = parsed.state && typeof parsed.state === "object" ? parsed.state : parsed;
  const defaults = createDefaultState();

  const normalized: SiteState = {
    rooms: Array.isArray(rawState.rooms) ? rawState.rooms : defaults.rooms,
    gallery: Array.isArray(rawState.gallery) ? rawState.gallery : defaults.gallery,
    offers: Array.isArray(rawState.offers) ? rawState.offers : defaults.offers,
    facilities: Array.isArray(rawState.facilities) ? rawState.facilities : defaults.facilities,
    content: {
      ...defaults.content,
      ...(rawState.content || {}),
      aboutHighlights: Array.isArray(rawState.content?.aboutHighlights)
        ? rawState.content.aboutHighlights
        : defaults.content.aboutHighlights,
    },
    version: typeof rawState.version === "number" ? rawState.version : 1,
  };

  const { state: migratedState, migratedCount } = await rewriteLocalImagesToCloudinary(
    normalized,
    config.uploadsDir
  );
  console.log(`[Migrate] Local images migrated to Cloudinary: ${migratedCount}`);

  const pool = createDatabasePool(config.databaseUrl);
  try {
    await ensureSchema(pool);
    const exists = await hasExistingDatabaseData(pool);

    if (exists && !mergeMissing) {
      const current = await loadFullStateFromDb(pool, createDefaultContent());
      console.log(
        `[Migrate] Database already contains production data (version=${current.version}, rooms=${current.rooms.length}, gallery=${current.gallery.length}, offers=${current.offers.length}, facilities=${current.facilities.length}).`
      );
      console.log(
        "[Migrate] Skipping insert so existing production data is never overwritten. Pass --merge-missing only to insert missing IDs without modifying existing rows."
      );
      return;
    }

    await withTransaction(pool, async (client) => {
      await insertStateIntoDb(client, migratedState, {
        mergeMissingOnly: exists && mergeMissing,
      });
    });

    const verified = await loadFullStateFromDb(pool, createDefaultContent());
    console.log(
      `[Migrate] Completed safely. Database now has: version=${verified.version}, rooms=${verified.rooms.length}, gallery=${verified.gallery.length}, offers=${verified.offers.length}, facilities=${verified.facilities.length}.`
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[Migrate] Failed:", (err as Error).message);
  process.exit(1);
});
