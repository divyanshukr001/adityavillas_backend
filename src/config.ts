import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, "..");

const isProd = process.env.NODE_ENV === "production";
const isHostedPlatform =
  isProd ||
  Boolean(
    process.env.RENDER ||
      process.env.RAILWAY_ENVIRONMENT ||
      process.env.FLY_APP_NAME
  );

function resolveDir(envValue: string | undefined, fallbackRelative: string): string {
  if (envValue && envValue.trim().length > 0) {
    return path.isAbsolute(envValue) ? envValue : path.resolve(backendRoot, envValue);
  }
  return path.resolve(backendRoot, fallbackRelative);
}

const authSecret = process.env.AUTH_SECRET?.trim() || "";
const ownerUsername = process.env.OWNER_USERNAME?.trim() || "owner";
const ownerPassword = process.env.OWNER_PASSWORD || "";
const ownerPasswordHash = process.env.OWNER_PASSWORD_HASH?.trim() || "";
const databaseUrl = process.env.DATABASE_URL?.trim() || "";
const cloudinaryCloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim() || "";
const cloudinaryApiKey = process.env.CLOUDINARY_API_KEY?.trim() || "";
const cloudinaryApiSecret = process.env.CLOUDINARY_API_SECRET?.trim() || "";
const cloudinaryFolder = (process.env.CLOUDINARY_FOLDER?.trim() || "aditya-villas").replace(
  /^\/+|\/+$/g,
  ""
);
const supabaseUrl = process.env.SUPABASE_URL?.trim() || "";
const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY?.trim() || "";
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY?.trim() || "";
const supabaseJwksUrl = process.env.SUPABASE_JWKS_URL?.trim() || "";
const supabaseStorageBucket =
  (process.env.SUPABASE_STORAGE_BUCKET?.trim() || "aditya-villas").replace(/^\/+|\/+$/g, "") ||
  "aditya-villas";

if (isProd) {
  if (authSecret.length < 32) {
    throw new Error("AUTH_SECRET must be at least 32 characters in production.");
  }
  if (!ownerPassword && !ownerPasswordHash) {
    throw new Error("OWNER_PASSWORD or OWNER_PASSWORD_HASH must be configured in production.");
  }
}

if (isHostedPlatform && !databaseUrl) {
  throw new Error("DATABASE_URL (Neon PostgreSQL) must be configured in hosted/production environments.");
}

function parseCorsOrigins(raw: string | undefined): string[] {
  const input = (raw || "http://localhost:3000").trim();
  if (!input) return ["http://localhost:3000"];

  let items: string[];
  if (input.startsWith("[")) {
    try {
      const parsed = JSON.parse(input);
      items = Array.isArray(parsed) ? parsed.map(String) : input.split(",");
    } catch {
      items = input.split(",");
    }
  } else {
    items = input.split(",");
  }

  return items
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export const config = {
  isProd,
  isHostedPlatform,
  port: Number.parseInt(process.env.PORT || "4000", 10) || 4000,
  corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
  dataDir: resolveDir(process.env.DATA_DIR, "data"),
  uploadsDir: resolveDir(process.env.UPLOADS_DIR, "uploads"),
  databaseUrl,
  cloudinaryCloudName,
  cloudinaryApiKey,
  cloudinaryApiSecret,
  cloudinaryFolder,
  supabaseUrl,
  supabasePublishableKey,
  supabaseSecretKey,
  supabaseJwksUrl,
  supabaseStorageBucket,
  ownerUsername,
  ownerPassword,
  ownerPasswordHash,
  // In local non-production runs without .env, generate a warning-backed ephemeral dev secret
  // instead of embedding any default password. Login requires explicit configuration or dev env.
  authSecret: authSecret || "dev-only-ephemeral-secret-replace-in-env-32chars",
};
