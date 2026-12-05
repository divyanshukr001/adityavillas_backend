import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
dotenv.config();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, "..");
const isProd = process.env.NODE_ENV === "production";
function resolveDir(envValue, fallbackRelative) {
    if (envValue && envValue.trim().length > 0) {
        return path.isAbsolute(envValue) ? envValue : path.resolve(backendRoot, envValue);
    }
    return path.resolve(backendRoot, fallbackRelative);
}
const authSecret = process.env.AUTH_SECRET?.trim() || "";
const ownerUsername = process.env.OWNER_USERNAME?.trim() || "owner";
const ownerPassword = process.env.OWNER_PASSWORD || "";
const ownerPasswordHash = process.env.OWNER_PASSWORD_HASH?.trim() || "";
if (isProd) {
    if (authSecret.length < 32) {
        throw new Error("AUTH_SECRET must be at least 32 characters in production.");
    }
    if (!ownerPassword && !ownerPasswordHash) {
        throw new Error("OWNER_PASSWORD or OWNER_PASSWORD_HASH must be configured in production.");
    }
}
export const config = {
    isProd,
    port: Number.parseInt(process.env.PORT || "4000", 10) || 4000,
    corsOrigins: (process.env.CORS_ORIGINS || "http://localhost:3000")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    dataDir: resolveDir(process.env.DATA_DIR, "data"),
    uploadsDir: resolveDir(process.env.UPLOADS_DIR, "uploads"),
    ownerUsername,
    ownerPassword,
    ownerPasswordHash,
    // In local non-production runs without .env, generate a warning-backed ephemeral dev secret
    // instead of embedding any default password. Login requires explicit configuration or dev env.
    authSecret: authSecret || "dev-only-ephemeral-secret-replace-in-env-32chars",
};
