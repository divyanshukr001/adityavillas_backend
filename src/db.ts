import pg from "pg";
import type {
  FacilityItem,
  GalleryItem,
  Offer,
  Room,
  SiteContent,
  SiteState,
} from "./types.js";

const { Pool } = pg;

export interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export interface DbPool extends Queryable {
  connect: () => Promise<Queryable & { release: () => void }>;
  end: () => Promise<void>;
  on: (event: "error", listener: (err: Error) => void) => void;
}

function resolveSslConfig(parsed: URL, connectionString: string): boolean | { rejectUnauthorized: boolean; ca?: string } {
  const sslMode = (parsed.searchParams.get("sslmode") || "").toLowerCase();
  if (sslMode === "disable" || connectionString.includes("sslmode=disable")) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (isLocal && sslMode !== "require" && sslMode !== "verify-ca" && sslMode !== "verify-full") {
    return false;
  }

  const caCert = (process.env.DATABASE_CA_CERT || "").trim();
  if (caCert) {
    return { rejectUnauthorized: true, ca: caCert.replace(/\\n/g, "\n") };
  }

  if (sslMode === "no-verify" || process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === "false") {
    return { rejectUnauthorized: false };
  }

  // Supabase managed PostgreSQL endpoints present Supabase's internal Root CA unless a custom CA bundle is configured
  const isSupabaseHost = host.endsWith(".supabase.co") || host.endsWith(".supabase.com");
  if (isSupabaseHost && sslMode !== "verify-full" && sslMode !== "verify-ca") {
    return { rejectUnauthorized: false };
  }

  return { rejectUnauthorized: true };
}

export function createDatabasePool(connectionString: string): DbPool {
  const cleaned = connectionString.trim().replace(/^['"]|['"]$/g, "");
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(
      "Invalid DATABASE_URL format. Expected postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require"
    );
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      "Invalid DATABASE_URL protocol. Expected postgres:// or postgresql://"
    );
  }

  const pool = new Pool({
    connectionString: cleaned,
    ssl: resolveSslConfig(parsed, cleaned),
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });

  pool.on("error", (err) => {
    console.error("[DB] Unexpected idle PostgreSQL client error:", err.message);
  });

  return pool as unknown as DbPool;
}

export async function withTransaction<T>(
  pool: DbPool,
  fn: (client: Queryable) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback error if connection already closed
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function ensureSchema(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS site_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS site_content (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      tagline TEXT NOT NULL DEFAULT '',
      price DOUBLE PRECISION NOT NULL,
      price_unit TEXT NOT NULL DEFAULT 'per night',
      capacity INTEGER NOT NULL DEFAULT 2,
      bed_type TEXT NOT NULL DEFAULT '',
      size_sq_ft TEXT NOT NULL DEFAULT '',
      view TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      facilities JSONB NOT NULL DEFAULT '[]'::jsonb,
      photos JSONB NOT NULL DEFAULT '[]'::jsonb,
      is_available BOOLEAN NOT NULL DEFAULT TRUE,
      is_published BOOLEAN NOT NULL DEFAULT TRUE,
      display_order INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS gallery (
      id TEXT PRIMARY KEY,
      image_url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'Villa',
      caption TEXT NOT NULL DEFAULT '',
      display_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS offers (
      id TEXT PRIMARY KEY,
      badge TEXT NOT NULL DEFAULT 'Announcement',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      valid_until TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS facilities (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Comfort',
      description TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT 'sparkles',
      image_url TEXT NOT NULL DEFAULT '',
      display_order INTEGER NOT NULL DEFAULT 0
    );
  `);
}

export async function hasExistingDatabaseData(db: Queryable): Promise<boolean> {
  const res = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM site_meta) AS meta_count,
      (SELECT COUNT(*)::int FROM site_content) AS content_count,
      (SELECT COUNT(*)::int FROM rooms) AS rooms_count,
      (SELECT COUNT(*)::int FROM gallery) AS gallery_count,
      (SELECT COUNT(*)::int FROM offers) AS offers_count,
      (SELECT COUNT(*)::int FROM facilities) AS facilities_count
  `);
  const row = res.rows[0] || {};
  return (
    Number(row.meta_count || 0) > 0 ||
    Number(row.content_count || 0) > 0 ||
    Number(row.rooms_count || 0) > 0 ||
    Number(row.gallery_count || 0) > 0 ||
    Number(row.offers_count || 0) > 0 ||
    Number(row.facilities_count || 0) > 0
  );
}

function toIsoString(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string" && val.trim()) return val;
  return new Date().toISOString();
}

export function mapRoomRow(row: Record<string, unknown>): Room {
  return {
    id: String(row.id),
    name: String(row.name || ""),
    tagline: String(row.tagline || ""),
    price: Number(row.price || 0),
    priceUnit: String(row.price_unit || "per night"),
    capacity: Number(row.capacity || 2),
    bedType: String(row.bed_type || ""),
    sizeSqFt: String(row.size_sq_ft || ""),
    view: String(row.view || ""),
    description: String(row.description || ""),
    facilities: Array.isArray(row.facilities) ? (row.facilities as string[]) : [],
    photos: Array.isArray(row.photos) ? (row.photos as string[]) : [],
    isAvailable: Boolean(row.is_available),
    isPublished: Boolean(row.is_published),
    displayOrder: Number(row.display_order || 0),
    updatedAt: toIsoString(row.updated_at),
  };
}

export function mapGalleryRow(row: Record<string, unknown>): GalleryItem {
  return {
    id: String(row.id),
    imageUrl: String(row.image_url || ""),
    title: String(row.title || ""),
    category: String(row.category || "Villa"),
    caption: String(row.caption || ""),
    displayOrder: Number(row.display_order || 0),
    createdAt: toIsoString(row.created_at),
  };
}

export function mapOfferRow(row: Record<string, unknown>): Offer {
  return {
    id: String(row.id),
    badge: String(row.badge || "Announcement"),
    title: String(row.title || ""),
    description: String(row.description || ""),
    validUntil: String(row.valid_until || ""),
    isActive: Boolean(row.is_active),
    createdAt: toIsoString(row.created_at),
  };
}

export function mapFacilityRow(row: Record<string, unknown>): FacilityItem {
  return {
    id: String(row.id),
    name: String(row.name || ""),
    category: String(row.category || "Comfort"),
    description: String(row.description || ""),
    icon: String(row.icon || "sparkles"),
    imageUrl: String(row.image_url || ""),
    displayOrder: Number(row.display_order || 0),
  };
}

export async function loadFullStateFromDb(
  db: Queryable,
  defaultContent: SiteContent
): Promise<SiteState> {
  const [metaRes, contentRes, roomsRes, galleryRes, offersRes, facilitiesRes] =
    await Promise.all([
      db.query("SELECT version FROM site_meta WHERE id = 1"),
      db.query("SELECT data, updated_at FROM site_content WHERE id = 1"),
      db.query("SELECT * FROM rooms ORDER BY display_order ASC, updated_at ASC"),
      db.query("SELECT * FROM gallery ORDER BY display_order ASC, created_at ASC"),
      db.query("SELECT * FROM offers ORDER BY created_at DESC"),
      db.query("SELECT * FROM facilities ORDER BY display_order ASC, name ASC"),
    ]);

  const rawContent = (contentRes.rows[0]?.data as Partial<SiteContent>) || {};
  const content: SiteContent = {
    ...defaultContent,
    ...rawContent,
    aboutHighlights: Array.isArray(rawContent.aboutHighlights)
      ? rawContent.aboutHighlights
      : defaultContent.aboutHighlights,
    updatedAt: contentRes.rows[0]?.updated_at
      ? toIsoString(contentRes.rows[0].updated_at)
      : rawContent.updatedAt || defaultContent.updatedAt,
  };

  return {
    rooms: roomsRes.rows.map(mapRoomRow),
    gallery: galleryRes.rows.map(mapGalleryRow),
    offers: offersRes.rows.map(mapOfferRow),
    facilities: facilitiesRes.rows.map(mapFacilityRow),
    content,
    version: Number(metaRes.rows[0]?.version || 1),
  };
}

export async function insertStateIntoDb(
  client: Queryable,
  state: SiteState,
  options: { mergeMissingOnly?: boolean } = {}
): Promise<void> {
  const merge = Boolean(options.mergeMissingOnly);

  if (!merge) {
    await client.query(
      `INSERT INTO site_meta (id, version, updated_at)
       VALUES (1, $1, NOW())
       ON CONFLICT (id) DO NOTHING`,
      [Math.max(1, state.version || 1)]
    );
    await client.query(
      `INSERT INTO site_content (id, data, updated_at)
       VALUES (1, $1::jsonb, $2::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(state.content), state.content.updatedAt || new Date().toISOString()]
    );
  }

  for (const room of state.rooms) {
    await client.query(
      `INSERT INTO rooms (
         id, name, tagline, price, price_unit, capacity, bed_type, size_sq_ft,
         view, description, facilities, photos, is_available, is_published,
         display_order, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [
        room.id,
        room.name,
        room.tagline,
        room.price,
        room.priceUnit,
        room.capacity,
        room.bedType,
        room.sizeSqFt,
        room.view,
        room.description,
        JSON.stringify(room.facilities || []),
        JSON.stringify(room.photos || []),
        room.isAvailable,
        room.isPublished,
        room.displayOrder,
        room.updatedAt || new Date().toISOString(),
      ]
    );
  }

  for (const item of state.gallery) {
    await client.query(
      `INSERT INTO gallery (id, image_url, title, category, caption, display_order, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [
        item.id,
        item.imageUrl,
        item.title,
        item.category,
        item.caption,
        item.displayOrder,
        item.createdAt || new Date().toISOString(),
      ]
    );
  }

  for (const offer of state.offers) {
    await client.query(
      `INSERT INTO offers (id, badge, title, description, valid_until, is_active, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [
        offer.id,
        offer.badge,
        offer.title,
        offer.description,
        offer.validUntil,
        offer.isActive,
        offer.createdAt || new Date().toISOString(),
      ]
    );
  }

  for (const fac of state.facilities) {
    await client.query(
      `INSERT INTO facilities (id, name, category, description, icon, image_url, display_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO NOTHING`,
      [
        fac.id,
        fac.name,
        fac.category,
        fac.description,
        fac.icon,
        fac.imageUrl,
        fac.displayOrder,
      ]
    );
  }
}
