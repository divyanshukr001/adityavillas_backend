import type { SupabaseEnv } from "@supabase/server";
import {
  createAdminClient,
  createContextClient,
  resolveEnv,
  verifyAuth,
} from "@supabase/server/core";
import type { SupabaseClient } from "@supabase/server/peer/supabase-js";
import { config } from "./config.js";

function buildSupabaseEnvOverrides(): Partial<SupabaseEnv> {
  const overrides: Partial<SupabaseEnv> = {};
  if (config.supabaseUrl) {
    overrides.url = config.supabaseUrl;
  }
  if (config.supabasePublishableKey) {
    overrides.publishableKeys = { default: config.supabasePublishableKey };
  }
  if (config.supabaseSecretKey) {
    overrides.secretKeys = { default: config.supabaseSecretKey };
  }
  if (config.supabaseJwksUrl) {
    try {
      overrides.jwks = new URL(config.supabaseJwksUrl);
    } catch {
      // Ignore malformed SUPABASE_JWKS_URL override; resolveEnv will handle fallback
    }
  }
  return overrides;
}

export function isSupabaseConfigured(): boolean {
  return Boolean(config.supabaseUrl && (config.supabaseSecretKey || config.supabasePublishableKey));
}

export function isSupabaseStorageConfigured(): boolean {
  return Boolean(config.supabaseUrl && config.supabaseSecretKey);
}

export function getSupabaseConfigStatus() {
  return {
    configured: isSupabaseConfigured(),
    hasUrl: Boolean(config.supabaseUrl),
    hasPublishableKey: Boolean(config.supabasePublishableKey),
    hasSecretKey: Boolean(config.supabaseSecretKey),
    hasJwksUrl: Boolean(config.supabaseJwksUrl),
  };
}

export function resolveSupabaseEnv() {
  return resolveEnv(buildSupabaseEnvOverrides());
}

/**
 * Creates a server-side Supabase admin client (bypasses RLS using SUPABASE_SECRET_KEY).
 * Existing villa persistence and owner authentication remain unaffected unless explicitly called.
 */
export function createSupabaseAdminClient(): SupabaseClient {
  if (!config.supabaseUrl || !config.supabaseSecretKey) {
    throw new Error("Supabase URL and SUPABASE_SECRET_KEY must be configured.");
  }
  return createAdminClient({
    env: buildSupabaseEnvOverrides(),
  });
}

/**
 * Creates a request-scoped Supabase client using SUPABASE_PUBLISHABLE_KEY and optional user JWT.
 */
export function createSupabaseContextClient(token?: string): SupabaseClient {
  if (!config.supabaseUrl || !config.supabasePublishableKey) {
    throw new Error("Supabase URL and SUPABASE_PUBLISHABLE_KEY must be configured.");
  }
  return createContextClient({
    ...(token ? { auth: { token } } : {}),
    env: buildSupabaseEnvOverrides(),
  });
}

/**
 * Verifies an incoming Web Request using @supabase/server JWKS/secret authentication.
 */
export function verifySupabaseRequestAuth(request: Request) {
  return verifyAuth(request, {
    auth: "user",
    env: buildSupabaseEnvOverrides(),
  });
}
