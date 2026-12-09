import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";
import {
  createDatabasePool,
  ensureSchema,
  hasExistingDatabaseData,
  insertStateIntoDb,
  loadFullStateFromDb,
  mapFacilityRow,
  mapGalleryRow,
  mapOfferRow,
  mapRoomRow,
  withTransaction,
  type DbPool,
  type Queryable,
} from "./db.js";
import type {
  FacilityItem,
  GalleryItem,
  Offer,
  Room,
  SiteContent,
  SiteState,
} from "./types.js";

export function createDefaultContent(): SiteContent {
  return {
    brandName: "ADITYA VILLAS",
    tagline: "",
    currencySymbol: "₹",
    defaultPriceUnit: "per night",
    heroEyebrow: "Private Villa Retreat",
    heroTitle: "ADITYA VILLAS",
    heroSubtitle: "",
    heroImageUrl: "",
    heroPrimaryCtaLabel: "Explore Rooms & Rates",
    heroSecondaryCtaLabel: "Contact Owner",
    roomsSectionTitle: "Suites & Accommodations",
    roomsSectionSubtitle: "",
    facilitiesSectionTitle: "Villa Facilities",
    facilitiesSectionSubtitle: "",
    gallerySectionTitle: "Gallery",
    gallerySectionSubtitle: "",
    aboutTitle: "About ADITYA VILLAS",
    aboutSubtitle: "",
    aboutDescription: "",
    aboutImageUrl: "",
    aboutHighlights: [],
    contactPhone: "",
    whatsappNumber: "",
    whatsappDefaultMessage: "Hello ADITYA VILLAS, I would like to inquire about room availability and rates.",
    contactEmail: "",
    address: "",
    mapUrl: "",
    inquiryHours: "",
    checkInNote: "",
    footerNote: "",
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultState(): SiteState {
  return {
    rooms: [],
    gallery: [],
    offers: [],
    facilities: [],
    content: createDefaultContent(),
    version: 1,
  };
}

function canonicalEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => canonicalEqual(item, b[idx]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const keysA = Object.keys(aObj);
  const keysB = Object.keys(bObj);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (k) => Object.prototype.hasOwnProperty.call(bObj, k) && canonicalEqual(aObj[k], bObj[k])
  );
}

export interface SiteStoreOptions {
  dataDir?: string;
  databaseUrl?: string;
  dbPool?: DbPool;
}

export class SiteStore {
  private filePath: string;
  private state: SiteState;
  private writeQueue: Promise<void> = Promise.resolve();
  private pool: DbPool | null = null;
  private ownsPool = false;

  constructor(options?: string | SiteStoreOptions) {
    if (typeof options === "string") {
      this.filePath = path.join(options, "store.json");
      this.state = createDefaultState();
      return;
    }

    const dataDir = options?.dataDir || config.dataDir;
    this.filePath = path.join(dataDir, "store.json");
    this.state = createDefaultState();

    if (options?.dbPool) {
      this.pool = options.dbPool;
      this.ownsPool = false;
    } else {
      // Only auto-connect to config.databaseUrl if caller didn't specify a custom isolated dataDir
      const dbUrl =
        options?.databaseUrl !== undefined
          ? options.databaseUrl
          : options?.dataDir
          ? ""
          : config.databaseUrl;

      if (dbUrl) {
        this.pool = createDatabasePool(dbUrl);
        this.ownsPool = true;
      }
    }
  }

  isDatabaseEnabled(): boolean {
    return this.pool !== null;
  }

  async checkHealth(): Promise<boolean> {
    if (!this.pool) return true;
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.pool && this.ownsPool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  private async readLocalSeedFile(): Promise<SiteState | null> {
    try {
      const raw = await fs.readFile(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<SiteState>;
      const defaults = createDefaultState();
      return {
        rooms: Array.isArray(parsed.rooms) ? parsed.rooms : defaults.rooms,
        gallery: Array.isArray(parsed.gallery) ? parsed.gallery : defaults.gallery,
        offers: Array.isArray(parsed.offers) ? parsed.offers : defaults.offers,
        facilities: Array.isArray(parsed.facilities) ? parsed.facilities : defaults.facilities,
        content: {
          ...defaults.content,
          ...(parsed.content || {}),
          aboutHighlights: Array.isArray(parsed.content?.aboutHighlights)
            ? parsed.content.aboutHighlights
            : defaults.content.aboutHighlights,
        },
        version: typeof parsed.version === "number" ? parsed.version : 1,
      };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return null;
      throw err;
    }
  }

  async init(): Promise<void> {
    if (this.pool) {
      const pool = this.pool;
      await ensureSchema(pool);

      const alreadyPopulated = await hasExistingDatabaseData(pool);
      if (alreadyPopulated) {
        // Never overwrite existing production data on startup/restart/redeploy
        this.state = await loadFullStateFromDb(pool, createDefaultContent());
        return;
      }

      // Database is completely empty: migrate local store.json if available, else insert empty defaults once
      const seedState = (await this.readLocalSeedFile()) || createDefaultState();
      await withTransaction(pool, async (client) => {
        const doubleCheck = await hasExistingDatabaseData(client);
        if (!doubleCheck) {
          await insertStateIntoDb(client, seedState);
        }
      });
      this.state = await loadFullStateFromDb(pool, createDefaultContent());
      return;
    }

    // Local file fallback (non-production tests)
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const existing = await this.readLocalSeedFile();
    if (existing) {
      this.state = existing;
    } else {
      this.state = createDefaultState();
      await this.persistFile();
    }
  }

  private async persistFile(): Promise<void> {
    const payload = JSON.stringify(this.state, null, 2);
    const tmpPath = `${this.filePath}.tmp`;
    const runWrite = async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(tmpPath, payload, "utf-8");
      await fs.rename(tmpPath, this.filePath);
    };
    const next = this.writeQueue.catch(() => {}).then(runWrite);
    this.writeQueue = next.catch(() => {});
    await next;
  }

  private async commitFileMutation<T>(mutate: () => T): Promise<T> {
    const snapshot = structuredClone(this.state);
    try {
      const result = mutate();
      this.state.version += 1;
      await this.persistFile();
      return result;
    } catch (err) {
      this.state = snapshot;
      throw err;
    }
  }

  private async bumpDbVersion(client: Queryable): Promise<number> {
    const res = await client.query(
      `INSERT INTO site_meta (id, version, updated_at)
       VALUES (1, 2, NOW())
       ON CONFLICT (id) DO UPDATE
       SET version = site_meta.version + 1, updated_at = NOW()
       RETURNING version`
    );
    return Number(res.rows[0]?.version || this.state.version + 1);
  }

  getVersion(): number {
    return this.state.version;
  }

  getFullState(): SiteState {
    return structuredClone(this.state);
  }

  getPublicState(): SiteState {
    return {
      rooms: structuredClone(
        this.state.rooms
          .filter((r) => r.isPublished)
          .sort((a, b) => a.displayOrder - b.displayOrder)
      ),
      gallery: structuredClone(
        [...this.state.gallery].sort((a, b) => a.displayOrder - b.displayOrder)
      ),
      offers: structuredClone(this.state.offers.filter((o) => o.isActive)),
      facilities: structuredClone(
        [...this.state.facilities].sort((a, b) => a.displayOrder - b.displayOrder)
      ),
      content: structuredClone(this.state.content),
      version: this.state.version,
    };
  }

  async createRoom(input: Omit<Room, "id" | "updatedAt" | "displayOrder">): Promise<Room> {
    if (this.pool) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const { room, version } = await withTransaction(this.pool, async (client) => {
        const orderRes = await client.query(
          "SELECT COALESCE(MAX(display_order), -1) + 1 AS next_order FROM rooms"
        );
        const nextOrder = Number(orderRes.rows[0]?.next_order ?? 0);
        const insertRes = await client.query(
          `INSERT INTO rooms (
             id, name, tagline, price, price_unit, capacity, bed_type, size_sq_ft,
             view, description, facilities, photos, is_available, is_published,
             display_order, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14,$15,$16::timestamptz)
           RETURNING *`,
          [
            id,
            input.name,
            input.tagline,
            input.price,
            input.priceUnit,
            input.capacity,
            input.bedType,
            input.sizeSqFt,
            input.view,
            input.description,
            JSON.stringify(input.facilities || []),
            JSON.stringify(input.photos || []),
            input.isAvailable,
            input.isPublished,
            nextOrder,
            now,
          ]
        );
        const version = await this.bumpDbVersion(client);
        return { room: mapRoomRow(insertRes.rows[0]), version };
      });
      this.state.rooms.push(room);
      this.state.version = version;
      return structuredClone(room);
    }

    return this.commitFileMutation(() => {
      const nextOrder =
        this.state.rooms.reduce((max, r) => Math.max(max, r.displayOrder), -1) + 1;
      const room: Room = {
        ...input,
        id: crypto.randomUUID(),
        displayOrder: nextOrder,
        updatedAt: new Date().toISOString(),
      };
      this.state.rooms.push(room);
      return structuredClone(room);
    });
  }

  async updateRoom(
    id: string,
    patch: Partial<Omit<Room, "id" | "updatedAt">>
  ): Promise<{ room: Room; removedPhotos: string[]; changed: boolean } | null> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const existingRes = await client.query("SELECT * FROM rooms WHERE id = $1 FOR UPDATE", [id]);
        if (!existingRes.rows[0]) return null;
        const prev = mapRoomRow(existingRes.rows[0]);
        const nextPhotos = patch.photos !== undefined ? patch.photos : prev.photos;
        const removedPhotos = prev.photos.filter((p) => !nextPhotos.includes(p));
        const comparableMerged: Room = {
          ...prev,
          ...patch,
          id: prev.id,
          updatedAt: prev.updatedAt,
        };
        if (canonicalEqual(prev, comparableMerged)) {
          return { room: prev, removedPhotos: [] as string[], version: this.state.version, changed: false };
        }
        const merged: Room = {
          ...comparableMerged,
          updatedAt: new Date().toISOString(),
        };
        const updRes = await client.query(
          `UPDATE rooms SET
             name = $2, tagline = $3, price = $4, price_unit = $5, capacity = $6,
             bed_type = $7, size_sq_ft = $8, view = $9, description = $10,
             facilities = $11::jsonb, photos = $12::jsonb, is_available = $13,
             is_published = $14, display_order = $15, updated_at = $16::timestamptz
           WHERE id = $1
           RETURNING *`,
          [
            merged.id,
            merged.name,
            merged.tagline,
            merged.price,
            merged.priceUnit,
            merged.capacity,
            merged.bedType,
            merged.sizeSqFt,
            merged.view,
            merged.description,
            JSON.stringify(merged.facilities || []),
            JSON.stringify(merged.photos || []),
            merged.isAvailable,
            merged.isPublished,
            merged.displayOrder,
            merged.updatedAt,
          ]
        );
        const version = await this.bumpDbVersion(client);
        return { room: mapRoomRow(updRes.rows[0]), removedPhotos, version, changed: true };
      });
      if (!outcome) return null;
      if (!outcome.changed) {
        return { room: structuredClone(outcome.room), removedPhotos: [], changed: false };
      }
      const idx = this.state.rooms.findIndex((r) => r.id === id);
      if (idx >= 0) this.state.rooms[idx] = outcome.room;
      else this.state.rooms.push(outcome.room);
      this.state.version = outcome.version;
      return {
        room: structuredClone(outcome.room),
        removedPhotos: outcome.removedPhotos,
        changed: true,
      };
    }

    const existing = this.state.rooms.find((r) => r.id === id);
    if (!existing) return null;
    const comparableUpdated: Room = {
      ...existing,
      ...patch,
      id: existing.id,
      updatedAt: existing.updatedAt,
    };
    if (canonicalEqual(existing, comparableUpdated)) {
      return { room: structuredClone(existing), removedPhotos: [], changed: false };
    }

    return this.commitFileMutation(() => {
      const idx = this.state.rooms.findIndex((r) => r.id === id);
      const prev = this.state.rooms[idx];
      const nextPhotos = patch.photos !== undefined ? patch.photos : prev.photos;
      const removedPhotos = prev.photos.filter((p) => !nextPhotos.includes(p));

      const updated: Room = {
        ...prev,
        ...patch,
        id: prev.id,
        updatedAt: new Date().toISOString(),
      };
      this.state.rooms[idx] = updated;
      return { room: structuredClone(updated), removedPhotos, changed: true };
    });
  }

  async deleteRoom(id: string): Promise<{ deleted: Room; removedPhotos: string[] } | null> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const delRes = await client.query("DELETE FROM rooms WHERE id = $1 RETURNING *", [id]);
        if (!delRes.rows[0]) return null;
        const deleted = mapRoomRow(delRes.rows[0]);
        const version = await this.bumpDbVersion(client);
        return { deleted, removedPhotos: deleted.photos, version };
      });
      if (!outcome) return null;
      this.state.rooms = this.state.rooms.filter((r) => r.id !== id);
      this.state.version = outcome.version;
      return { deleted: structuredClone(outcome.deleted), removedPhotos: outcome.removedPhotos };
    }

    if (!this.state.rooms.some((r) => r.id === id)) return null;
    return this.commitFileMutation(() => {
      const idx = this.state.rooms.findIndex((r) => r.id === id);
      const [deleted] = this.state.rooms.splice(idx, 1);
      return { deleted: structuredClone(deleted), removedPhotos: deleted.photos };
    });
  }

  async addGalleryItem(
    input: Omit<GalleryItem, "id" | "createdAt" | "displayOrder">
  ): Promise<GalleryItem> {
    if (this.pool) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const { item, version } = await withTransaction(this.pool, async (client) => {
        const orderRes = await client.query(
          "SELECT COALESCE(MAX(display_order), -1) + 1 AS next_order FROM gallery"
        );
        const nextOrder = Number(orderRes.rows[0]?.next_order ?? 0);
        const insertRes = await client.query(
          `INSERT INTO gallery (id, image_url, title, category, caption, display_order, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
           RETURNING *`,
          [id, input.imageUrl, input.title, input.category, input.caption, nextOrder, now]
        );
        const version = await this.bumpDbVersion(client);
        return { item: mapGalleryRow(insertRes.rows[0]), version };
      });
      this.state.gallery.push(item);
      this.state.version = version;
      return structuredClone(item);
    }

    return this.commitFileMutation(() => {
      const nextOrder =
        this.state.gallery.reduce((max, g) => Math.max(max, g.displayOrder), -1) + 1;
      const item: GalleryItem = {
        ...input,
        id: crypto.randomUUID(),
        displayOrder: nextOrder,
        createdAt: new Date().toISOString(),
      };
      this.state.gallery.push(item);
      return structuredClone(item);
    });
  }

  async updateGalleryItem(
    id: string,
    patch: Partial<Omit<GalleryItem, "id" | "createdAt">>
  ): Promise<{ item: GalleryItem; removedImage: string | null; changed: boolean } | null> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const existingRes = await client.query("SELECT * FROM gallery WHERE id = $1 FOR UPDATE", [id]);
        if (!existingRes.rows[0]) return null;
        const prev = mapGalleryRow(existingRes.rows[0]);
        const removedImage =
          patch.imageUrl && patch.imageUrl !== prev.imageUrl ? prev.imageUrl : null;
        const merged: GalleryItem = {
          ...prev,
          ...patch,
          id: prev.id,
          createdAt: prev.createdAt,
        };
        if (canonicalEqual(prev, merged)) {
          return { item: prev, removedImage: null as string | null, version: this.state.version, changed: false };
        }
        const updRes = await client.query(
          `UPDATE gallery SET image_url = $2, title = $3, category = $4, caption = $5, display_order = $6
           WHERE id = $1
           RETURNING *`,
          [merged.id, merged.imageUrl, merged.title, merged.category, merged.caption, merged.displayOrder]
        );
        const version = await this.bumpDbVersion(client);
        return { item: mapGalleryRow(updRes.rows[0]), removedImage, version, changed: true };
      });
      if (!outcome) return null;
      if (!outcome.changed) {
        return { item: structuredClone(outcome.item), removedImage: null, changed: false };
      }
      const idx = this.state.gallery.findIndex((g) => g.id === id);
      if (idx >= 0) this.state.gallery[idx] = outcome.item;
      else this.state.gallery.push(outcome.item);
      this.state.version = outcome.version;
      return { item: structuredClone(outcome.item), removedImage: outcome.removedImage, changed: true };
    }

    const existing = this.state.gallery.find((g) => g.id === id);
    if (!existing) return null;
    const comparableUpdated: GalleryItem = {
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
    };
    if (canonicalEqual(existing, comparableUpdated)) {
      return { item: structuredClone(existing), removedImage: null, changed: false };
    }
    return this.commitFileMutation(() => {
      const idx = this.state.gallery.findIndex((g) => g.id === id);
      const prev = this.state.gallery[idx];
      const removedImage =
        patch.imageUrl && patch.imageUrl !== prev.imageUrl ? prev.imageUrl : null;
      const updated: GalleryItem = {
        ...prev,
        ...patch,
        id: prev.id,
        createdAt: prev.createdAt,
      };
      this.state.gallery[idx] = updated;
      return { item: structuredClone(updated), removedImage, changed: true };
    });
  }

  async deleteGalleryItem(id: string): Promise<GalleryItem | null> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const delRes = await client.query("DELETE FROM gallery WHERE id = $1 RETURNING *", [id]);
        if (!delRes.rows[0]) return null;
        const deleted = mapGalleryRow(delRes.rows[0]);
        const version = await this.bumpDbVersion(client);
        return { deleted, version };
      });
      if (!outcome) return null;
      this.state.gallery = this.state.gallery.filter((g) => g.id !== id);
      this.state.version = outcome.version;
      return structuredClone(outcome.deleted);
    }

    if (!this.state.gallery.some((g) => g.id === id)) return null;
    return this.commitFileMutation(() => {
      const idx = this.state.gallery.findIndex((g) => g.id === id);
      const [deleted] = this.state.gallery.splice(idx, 1);
      return structuredClone(deleted);
    });
  }

  async createOffer(input: Omit<Offer, "id" | "createdAt">): Promise<Offer> {
    if (this.pool) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const { offer, version } = await withTransaction(this.pool, async (client) => {
        const insertRes = await client.query(
          `INSERT INTO offers (id, badge, title, description, valid_until, is_active, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
           RETURNING *`,
          [id, input.badge, input.title, input.description, input.validUntil, input.isActive, now]
        );
        const version = await this.bumpDbVersion(client);
        return { offer: mapOfferRow(insertRes.rows[0]), version };
      });
      this.state.offers.unshift(offer);
      this.state.version = version;
      return structuredClone(offer);
    }

    return this.commitFileMutation(() => {
      const offer: Offer = {
        ...input,
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };
      this.state.offers.unshift(offer);
      return structuredClone(offer);
    });
  }

  async updateOffer(
    id: string,
    patch: Partial<Omit<Offer, "id" | "createdAt">>
  ): Promise<{ offer: Offer; changed: boolean } | null> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const existingRes = await client.query("SELECT * FROM offers WHERE id = $1 FOR UPDATE", [id]);
        if (!existingRes.rows[0]) return null;
        const prev = mapOfferRow(existingRes.rows[0]);
        const merged: Offer = { ...prev, ...patch, id };
        if (canonicalEqual(prev, merged)) {
          return { offer: prev, version: this.state.version, changed: false };
        }
        const updRes = await client.query(
          `UPDATE offers SET badge = $2, title = $3, description = $4, valid_until = $5, is_active = $6
           WHERE id = $1
           RETURNING *`,
          [merged.id, merged.badge, merged.title, merged.description, merged.validUntil, merged.isActive]
        );
        const version = await this.bumpDbVersion(client);
        return { offer: mapOfferRow(updRes.rows[0]), version, changed: true };
      });
      if (!outcome) return null;
      if (!outcome.changed) {
        return { offer: structuredClone(outcome.offer), changed: false };
      }
      const idx = this.state.offers.findIndex((o) => o.id === id);
      if (idx >= 0) this.state.offers[idx] = outcome.offer;
      else this.state.offers.unshift(outcome.offer);
      this.state.version = outcome.version;
      return { offer: structuredClone(outcome.offer), changed: true };
    }

    const existing = this.state.offers.find((o) => o.id === id);
    if (!existing) return null;
    const comparableUpdated: Offer = { ...existing, ...patch, id };
    if (canonicalEqual(existing, comparableUpdated)) {
      return { offer: structuredClone(existing), changed: false };
    }
    return this.commitFileMutation(() => {
      const idx = this.state.offers.findIndex((o) => o.id === id);
      const updated: Offer = {
        ...this.state.offers[idx],
        ...patch,
        id,
      };
      this.state.offers[idx] = updated;
      return { offer: structuredClone(updated), changed: true };
    });
  }

  async deleteOffer(id: string): Promise<boolean> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const delRes = await client.query("DELETE FROM offers WHERE id = $1 RETURNING id", [id]);
        if (!delRes.rows[0]) return null;
        const version = await this.bumpDbVersion(client);
        return { version };
      });
      if (!outcome) return false;
      this.state.offers = this.state.offers.filter((o) => o.id !== id);
      this.state.version = outcome.version;
      return true;
    }

    if (!this.state.offers.some((o) => o.id === id)) return false;
    return this.commitFileMutation(() => {
      const idx = this.state.offers.findIndex((o) => o.id === id);
      this.state.offers.splice(idx, 1);
      return true;
    });
  }

  async createFacility(
    input: Omit<FacilityItem, "id" | "displayOrder">
  ): Promise<FacilityItem> {
    if (this.pool) {
      const id = crypto.randomUUID();
      const { item, version } = await withTransaction(this.pool, async (client) => {
        const orderRes = await client.query(
          "SELECT COALESCE(MAX(display_order), -1) + 1 AS next_order FROM facilities"
        );
        const nextOrder = Number(orderRes.rows[0]?.next_order ?? 0);
        const insertRes = await client.query(
          `INSERT INTO facilities (id, name, category, description, icon, image_url, display_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING *`,
          [id, input.name, input.category, input.description, input.icon, input.imageUrl, nextOrder]
        );
        const version = await this.bumpDbVersion(client);
        return { item: mapFacilityRow(insertRes.rows[0]), version };
      });
      this.state.facilities.push(item);
      this.state.version = version;
      return structuredClone(item);
    }

    return this.commitFileMutation(() => {
      const nextOrder =
        this.state.facilities.reduce((max, f) => Math.max(max, f.displayOrder), -1) + 1;
      const item: FacilityItem = {
        ...input,
        id: crypto.randomUUID(),
        displayOrder: nextOrder,
      };
      this.state.facilities.push(item);
      return structuredClone(item);
    });
  }

  async updateFacility(
    id: string,
    patch: Partial<Omit<FacilityItem, "id">>
  ): Promise<{ item: FacilityItem; removedImage: string | null; changed: boolean } | null> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const existingRes = await client.query("SELECT * FROM facilities WHERE id = $1 FOR UPDATE", [id]);
        if (!existingRes.rows[0]) return null;
        const prev = mapFacilityRow(existingRes.rows[0]);
        const removedImage =
          patch.imageUrl !== undefined && patch.imageUrl !== prev.imageUrl && prev.imageUrl
            ? prev.imageUrl
            : null;
        const merged: FacilityItem = { ...prev, ...patch, id };
        if (canonicalEqual(prev, merged)) {
          return { item: prev, removedImage: null as string | null, version: this.state.version, changed: false };
        }
        const updRes = await client.query(
          `UPDATE facilities SET name = $2, category = $3, description = $4, icon = $5, image_url = $6, display_order = $7
           WHERE id = $1
           RETURNING *`,
          [merged.id, merged.name, merged.category, merged.description, merged.icon, merged.imageUrl, merged.displayOrder]
        );
        const version = await this.bumpDbVersion(client);
        return { item: mapFacilityRow(updRes.rows[0]), removedImage, version, changed: true };
      });
      if (!outcome) return null;
      if (!outcome.changed) {
        return { item: structuredClone(outcome.item), removedImage: null, changed: false };
      }
      const idx = this.state.facilities.findIndex((f) => f.id === id);
      if (idx >= 0) this.state.facilities[idx] = outcome.item;
      else this.state.facilities.push(outcome.item);
      this.state.version = outcome.version;
      return { item: structuredClone(outcome.item), removedImage: outcome.removedImage, changed: true };
    }

    const existing = this.state.facilities.find((f) => f.id === id);
    if (!existing) return null;
    const comparableUpdated: FacilityItem = { ...existing, ...patch, id };
    if (canonicalEqual(existing, comparableUpdated)) {
      return { item: structuredClone(existing), removedImage: null, changed: false };
    }
    return this.commitFileMutation(() => {
      const idx = this.state.facilities.findIndex((f) => f.id === id);
      const prev = this.state.facilities[idx];
      const removedImage =
        patch.imageUrl !== undefined && patch.imageUrl !== prev.imageUrl && prev.imageUrl
          ? prev.imageUrl
          : null;
      const updated: FacilityItem = {
        ...prev,
        ...patch,
        id,
      };
      this.state.facilities[idx] = updated;
      return { item: structuredClone(updated), removedImage, changed: true };
    });
  }

  async deleteFacility(id: string): Promise<FacilityItem | null> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const delRes = await client.query("DELETE FROM facilities WHERE id = $1 RETURNING *", [id]);
        if (!delRes.rows[0]) return null;
        const deleted = mapFacilityRow(delRes.rows[0]);
        const version = await this.bumpDbVersion(client);
        return { deleted, version };
      });
      if (!outcome) return null;
      this.state.facilities = this.state.facilities.filter((f) => f.id !== id);
      this.state.version = outcome.version;
      return structuredClone(outcome.deleted);
    }

    if (!this.state.facilities.some((f) => f.id === id)) return null;
    return this.commitFileMutation(() => {
      const idx = this.state.facilities.findIndex((f) => f.id === id);
      const [deleted] = this.state.facilities.splice(idx, 1);
      return structuredClone(deleted);
    });
  }

  async updateContent(
    patch: Partial<Omit<SiteContent, "updatedAt">>
  ): Promise<{ content: SiteContent; removedImages: string[]; changed: boolean }> {
    if (this.pool) {
      const outcome = await withTransaction(this.pool, async (client) => {
        const existingRes = await client.query(
          "SELECT data FROM site_content WHERE id = 1 FOR UPDATE"
        );
        const defaults = createDefaultContent();
        const prevRaw = (existingRes.rows[0]?.data as Partial<SiteContent>) || this.state.content;
        const prev: SiteContent = {
          ...defaults,
          ...prevRaw,
          aboutHighlights: Array.isArray(prevRaw.aboutHighlights)
            ? prevRaw.aboutHighlights
            : defaults.aboutHighlights,
        };

        const comparableMerged: SiteContent = {
          ...prev,
          ...patch,
          updatedAt: prev.updatedAt,
        };
        if (canonicalEqual(prev, comparableMerged)) {
          return {
            content: prev,
            removedImages: [] as string[],
            version: this.state.version,
            changed: false,
          };
        }

        const removedImages: string[] = [];
        if (
          patch.heroImageUrl !== undefined &&
          patch.heroImageUrl !== prev.heroImageUrl &&
          prev.heroImageUrl
        ) {
          removedImages.push(prev.heroImageUrl);
        }
        if (
          patch.aboutImageUrl !== undefined &&
          patch.aboutImageUrl !== prev.aboutImageUrl &&
          prev.aboutImageUrl
        ) {
          removedImages.push(prev.aboutImageUrl);
        }

        const now = new Date().toISOString();
        const nextContent: SiteContent = {
          ...comparableMerged,
          updatedAt: now,
        };

        await client.query(
          `INSERT INTO site_content (id, data, updated_at)
           VALUES (1, $1::jsonb, $2::timestamptz)
           ON CONFLICT (id) DO UPDATE
           SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
          [JSON.stringify(nextContent), now]
        );
        const version = await this.bumpDbVersion(client);
        return { content: nextContent, removedImages, version, changed: true };
      });

      if (!outcome.changed) {
        return {
          content: structuredClone(outcome.content),
          removedImages: [],
          changed: false,
        };
      }

      this.state.content = outcome.content;
      this.state.version = outcome.version;
      return {
        content: structuredClone(outcome.content),
        removedImages: outcome.removedImages,
        changed: true,
      };
    }

    const prev = this.state.content;
    const comparableNext: SiteContent = {
      ...prev,
      ...patch,
      updatedAt: prev.updatedAt,
    };
    if (canonicalEqual(prev, comparableNext)) {
      return { content: structuredClone(prev), removedImages: [], changed: false };
    }

    return this.commitFileMutation(() => {
      const removedImages: string[] = [];
      if (
        patch.heroImageUrl !== undefined &&
        patch.heroImageUrl !== prev.heroImageUrl &&
        prev.heroImageUrl
      ) {
        removedImages.push(prev.heroImageUrl);
      }
      if (
        patch.aboutImageUrl !== undefined &&
        patch.aboutImageUrl !== prev.aboutImageUrl &&
        prev.aboutImageUrl
      ) {
        removedImages.push(prev.aboutImageUrl);
      }

      this.state.content = {
        ...prev,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      return {
        content: structuredClone(this.state.content),
        removedImages,
        changed: true,
      };
    });
  }

  /**
   * Check whether an image URL is still referenced anywhere in state
   * before removing it from Cloudinary or disk.
   */
  isUploadReferenced(uploadUrl: string): boolean {
    if (!uploadUrl) return false;
    if (this.state.content.heroImageUrl === uploadUrl) return true;
    if (this.state.content.aboutImageUrl === uploadUrl) return true;
    if (this.state.rooms.some((r) => r.photos.includes(uploadUrl))) return true;
    if (this.state.gallery.some((g) => g.imageUrl === uploadUrl)) return true;
    if (this.state.facilities.some((f) => f.imageUrl === uploadUrl)) return true;
    return false;
  }
}
