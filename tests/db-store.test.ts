import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { io as createClientSocket } from "socket.io-client";
import type { DbPool, Queryable } from "../src/db.js";

process.env.OWNER_USERNAME = "test-owner";
process.env.OWNER_PASSWORD = "test-strong-password-123";
process.env.AUTH_SECRET = "test-auth-secret-at-least-32-characters-long";
process.env.DATABASE_URL = "";
process.env.CLOUDINARY_CLOUD_NAME = "";
process.env.CLOUDINARY_API_KEY = "";
process.env.CLOUDINARY_API_SECRET = "";
process.env.SUPABASE_URL = "";
process.env.SUPABASE_PUBLISHABLE_KEY = "";
process.env.SUPABASE_SECRET_KEY = "";
process.env.SUPABASE_JWKS_URL = "";
process.env.SUPABASE_STORAGE_BUCKET = "";

const { SiteStore } = await import("../src/store.js");
const { extractCloudinaryPublicId, extractSupabaseStoragePath } = await import("../src/upload.js");
const { createApp } = await import("../src/server.js");

/**
 * Lightweight transactional mock implementing DbPool for testing SiteStore's
 * PostgreSQL persistence, restart behavior, and transaction rollback without network.
 */
class InMemoryPgPool implements DbPool {
  tables = {
    site_meta: new Map<number, { id: number; version: number; updated_at: Date }>(),
    site_content: new Map<number, { id: number; data: Record<string, unknown>; updated_at: Date }>(),
    rooms: new Map<string, Record<string, unknown>>(),
    gallery: new Map<string, Record<string, unknown>>(),
    offers: new Map<string, Record<string, unknown>>(),
    facilities: new Map<string, Record<string, unknown>>(),
  };

  private snapshot: typeof this.tables | null = null;

  on(_event: "error", _listener: (err: Error) => void): void {}

  async end(): Promise<void> {}

  async connect(): Promise<Queryable & { release: () => void }> {
    return {
      query: (text: string, values?: unknown[]) => this.query(text, values),
      release: () => {},
    };
  }

  async query(
    text: string,
    values: unknown[] = []
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> {
    const sql = text.trim().replace(/\s+/g, " ");

    if (sql === "BEGIN") {
      this.snapshot = structuredClone(this.tables);
      return { rows: [], rowCount: 0 };
    }
    if (sql === "COMMIT") {
      this.snapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (sql === "ROLLBACK") {
      if (this.snapshot) {
        this.tables = this.snapshot;
        this.snapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql === "SELECT 1") {
      return { rows: [{ "?column?": 1 }], rowCount: 1 };
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS")) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM site_meta) AS meta_count")) {
      return {
        rows: [
          {
            meta_count: this.tables.site_meta.size,
            content_count: this.tables.site_content.size,
            rooms_count: this.tables.rooms.size,
            gallery_count: this.tables.gallery.size,
            offers_count: this.tables.offers.size,
            facilities_count: this.tables.facilities.size,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql === "SELECT version FROM site_meta WHERE id = 1") {
      const row = this.tables.site_meta.get(1);
      return { rows: row ? [{ version: row.version }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql === "SELECT data, updated_at FROM site_content WHERE id = 1") {
      const row = this.tables.site_content.get(1);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql === "SELECT data FROM site_content WHERE id = 1 FOR UPDATE") {
      const row = this.tables.site_content.get(1);
      return { rows: row ? [{ data: row.data }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT * FROM rooms ORDER BY")) {
      return {
        rows: [...this.tables.rooms.values()].sort(
          (a, b) => Number(a.display_order) - Number(b.display_order)
        ),
        rowCount: this.tables.rooms.size,
      };
    }
    if (sql.startsWith("SELECT * FROM gallery ORDER BY")) {
      return {
        rows: [...this.tables.gallery.values()].sort(
          (a, b) => Number(a.display_order) - Number(b.display_order)
        ),
        rowCount: this.tables.gallery.size,
      };
    }
    if (sql.startsWith("SELECT * FROM offers ORDER BY")) {
      return {
        rows: [...this.tables.offers.values()],
        rowCount: this.tables.offers.size,
      };
    }
    if (sql.startsWith("SELECT * FROM facilities ORDER BY")) {
      return {
        rows: [...this.tables.facilities.values()].sort(
          (a, b) => Number(a.display_order) - Number(b.display_order)
        ),
        rowCount: this.tables.facilities.size,
      };
    }
    if (sql.includes("INSERT INTO site_meta") && sql.includes("DO NOTHING")) {
      if (!this.tables.site_meta.has(1)) {
        this.tables.site_meta.set(1, {
          id: 1,
          version: Number(values[0] || 1),
          updated_at: new Date(),
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO site_meta") && sql.includes("RETURNING version")) {
      const prev = this.tables.site_meta.get(1);
      const nextVersion = prev ? prev.version + 1 : 2;
      this.tables.site_meta.set(1, { id: 1, version: nextVersion, updated_at: new Date() });
      return { rows: [{ version: nextVersion }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO site_content")) {
      const existing = this.tables.site_content.get(1);
      if (!(sql.includes("DO NOTHING") && existing)) {
        this.tables.site_content.set(1, {
          id: 1,
          data: JSON.parse(String(values[0])),
          updated_at: new Date(String(values[1])),
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("COALESCE(MAX(display_order), -1) + 1 AS next_order FROM rooms")) {
      const max = [...this.tables.rooms.values()].reduce(
        (m, r) => Math.max(m, Number(r.display_order)),
        -1
      );
      return { rows: [{ next_order: max + 1 }], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO rooms")) {
      const id = String(values[0]);
      if (sql.includes("DO NOTHING") && this.tables.rooms.has(id)) {
        return { rows: [], rowCount: 0 };
      }
      const row = {
        id,
        name: values[1],
        tagline: values[2],
        price: values[3],
        price_unit: values[4],
        capacity: values[5],
        bed_type: values[6],
        size_sq_ft: values[7],
        view: values[8],
        description: values[9],
        facilities: JSON.parse(String(values[10])),
        photos: JSON.parse(String(values[11])),
        is_available: values[12],
        is_published: values[13],
        display_order: values[14],
        updated_at: new Date(String(values[15])),
      };
      this.tables.rooms.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === "SELECT * FROM rooms WHERE id = $1 FOR UPDATE") {
      const row = this.tables.rooms.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE rooms SET")) {
      const id = String(values[0]);
      const row = {
        id,
        name: values[1],
        tagline: values[2],
        price: values[3],
        price_unit: values[4],
        capacity: values[5],
        bed_type: values[6],
        size_sq_ft: values[7],
        view: values[8],
        description: values[9],
        facilities: JSON.parse(String(values[10])),
        photos: JSON.parse(String(values[11])),
        is_available: values[12],
        is_published: values[13],
        display_order: values[14],
        updated_at: new Date(String(values[15])),
      };
      this.tables.rooms.set(id, row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql === "DELETE FROM rooms WHERE id = $1 RETURNING *") {
      const id = String(values[0]);
      const row = this.tables.rooms.get(id);
      if (!row) return { rows: [], rowCount: 0 };
      this.tables.rooms.delete(id);
      return { rows: [row], rowCount: 1 };
    }

    throw new Error(`Unhandled mock SQL query: ${sql}`);
  }
}

test("PostgreSQL SiteStore preserves existing data across restarts and never overwrites with defaults", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aditya-pg-test-"));
  try {
    // Prepare initial store.json seed matching an existing property state
    const seed = {
      rooms: [
        {
          id: "room-seed-1",
          name: "Royal Garden Villa",
          tagline: "Private Courtyard",
          price: 9500,
          priceUnit: "per night",
          capacity: 4,
          bedType: "King Bed",
          sizeSqFt: "600 sq ft",
          view: "Garden",
          description: "Seeded room",
          facilities: ["Wi-Fi"],
          photos: ["https://res.cloudinary.com/demo/image/upload/v1/aditya-villas/room1.jpg"],
          isAvailable: true,
          isPublished: true,
          displayOrder: 0,
          updatedAt: "2026-12-09T00:00:00.000Z",
        },
      ],
      gallery: [],
      offers: [],
      facilities: [],
      content: {
        brandName: "ADITYA VILLAS",
        address: "Bodh Gaya, Bihar",
      },
      version: 5,
    };
    await fs.writeFile(path.join(tmpDir, "store.json"), JSON.stringify(seed));

    const pool = new InMemoryPgPool();

    // 1. First boot with empty DB migrates store.json
    const store1 = new SiteStore({ dataDir: tmpDir, dbPool: pool });
    await store1.init();
    assert.equal(store1.isDatabaseEnabled(), true);
    assert.equal(store1.getFullState().rooms.length, 1);
    assert.equal(store1.getFullState().rooms[0].price, 9500);
    assert.equal(store1.getVersion(), 5);

    // 2. Submitting an identical no-op update must NOT bump version or mutate data
    const noopRoom = await store1.updateRoom("room-seed-1", { price: 9500 });
    assert.ok(noopRoom);
    assert.equal(noopRoom.changed, false);
    assert.equal(store1.getVersion(), 5);

    const noopContent = await store1.updateContent({ address: "Bodh Gaya, Bihar" });
    assert.equal(noopContent.changed, false);
    assert.equal(store1.getVersion(), 5);

    // 3. Owner updates ONLY room price & contactPhone
    const updated = await store1.updateRoom("room-seed-1", { price: 12500 });
    assert.ok(updated);
    assert.equal(updated.changed, true);
    assert.equal(updated.room.price, 12500);
    const updatedContent = await store1.updateContent({ contactPhone: "+91 9876543210" });
    assert.equal(updatedContent.changed, true);

    // 3. Wipe store.json to simulate ephemeral container restart/redeploy
    await fs.rm(path.join(tmpDir, "store.json"), { force: true });

    // 4. Fresh boot against same PostgreSQL pool MUST preserve DB changes and NEVER reset to defaults
    const store2 = new SiteStore({ dataDir: tmpDir, dbPool: pool });
    await store2.init();
    const afterRestart = store2.getFullState();
    assert.equal(afterRestart.rooms.length, 1);
    assert.equal(afterRestart.rooms[0].price, 12500);
    assert.equal(afterRestart.content.contactPhone, "+91 9876543210");
    assert.equal(afterRestart.content.address, "Bodh Gaya, Bihar");
    assert.equal(afterRestart.version, 7);
    assert.equal(await store2.checkHealth(), true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("extractCloudinaryPublicId parses Cloudinary URLs safely", () => {
  assert.equal(
    extractCloudinaryPublicId(
      "https://res.cloudinary.com/mycloud/image/upload/v1733745000/aditya-villas/img-123.webp",
      "mycloud"
    ),
    "aditya-villas/img-123"
  );
  assert.equal(
    extractCloudinaryPublicId(
      "https://res.cloudinary.com/othercloud/image/upload/v1/aditya-villas/img-123.jpg",
      "mycloud"
    ),
    null
  );
  assert.equal(extractCloudinaryPublicId("https://example.com/photo.jpg", "mycloud"), null);
});

test("extractSupabaseStoragePath parses Supabase Storage public object URLs safely", () => {
  assert.equal(
    extractSupabaseStoragePath(
      "https://abc123.supabase.co/storage/v1/object/public/aditya-villas/uploads/img-1.jpg",
      "https://abc123.supabase.co",
      "aditya-villas"
    ),
    "uploads/img-1.jpg"
  );
  assert.equal(
    extractSupabaseStoragePath(
      "https://other.supabase.co/storage/v1/object/public/aditya-villas/uploads/img-1.jpg",
      "https://abc123.supabase.co",
      "aditya-villas"
    ),
    null
  );
  assert.equal(
    extractSupabaseStoragePath(
      "https://abc123.supabase.co/storage/v1/object/public/other-bucket/uploads/img-1.jpg",
      "https://abc123.supabase.co",
      "aditya-villas"
    ),
    null
  );
});

test("Server restart with PostgreSQL + Socket.IO retains owner price & content updates", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aditya-pg-e2e-"));
  const pool = new InMemoryPgPool();

  // First server boot
  const app1 = await createApp({ dataDir: tmpDir, dbPool: pool, corsOrigins: ["*"] });
  await new Promise<void>((resolve) => app1.server.listen(0, "127.0.0.1", resolve));
  const port1 = (app1.server.address() as AddressInfo).port;
  const url1 = `http://127.0.0.1:${port1}`;

  const socket1 = createClientSocket(url1, { transports: ["websocket"] });
  try {
    await new Promise<void>((resolve) => socket1.on("state:snapshot", () => resolve()));

    const loginRes = await fetch(`${url1}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "test-owner",
        password: "test-strong-password-123",
      }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = (await loginRes.json()) as { token: string };

    const socketUpdate = new Promise<{ rooms: Array<{ price: number }> }>((resolve) => {
      socket1.on("state:updated", (s) => {
        if (s.rooms?.length === 1) resolve(s);
      });
    });

    const createRes = await fetch(`${url1}/api/owner/rooms`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Heritage Suite",
        price: 11200,
        capacity: 2,
        photos: ["https://res.cloudinary.com/demo/image/upload/v1/aditya-villas/suite.jpg"],
      }),
    });
    assert.equal(createRes.status, 201);
    const livePayload = await socketUpdate;
    assert.equal(livePayload.rooms[0].price, 11200);

    const health1 = await (await fetch(`${url1}/api/health`)).json();
    assert.equal(health1.storage, "postgresql");
  } finally {
    socket1.disconnect();
    app1.io.close();
    await new Promise<void>((resolve) => app1.server.close(() => resolve()));
  }

  // Second server boot (simulates Render restart/redeploy) using same PostgreSQL pool
  const app2 = await createApp({ dataDir: tmpDir, dbPool: pool, corsOrigins: ["*"] });
  await new Promise<void>((resolve) => app2.server.listen(0, "127.0.0.1", resolve));
  const port2 = (app2.server.address() as AddressInfo).port;
  const url2 = `http://127.0.0.1:${port2}`;
  const socket2 = createClientSocket(url2, { transports: ["websocket"] });

  try {
    const snapshot2 = await new Promise<{ rooms: Array<{ name: string; price: number }> }>((resolve) => {
      socket2.on("state:snapshot", (s) => resolve(s));
    });
    assert.equal(snapshot2.rooms.length, 1);
    assert.equal(snapshot2.rooms[0].name, "Heritage Suite");
    assert.equal(snapshot2.rooms[0].price, 11200);

    const restState2 = await (await fetch(`${url2}/api/state`)).json();
    assert.equal(restState2.rooms.length, 1);
    assert.equal(restState2.rooms[0].price, 11200);
  } finally {
    socket2.disconnect();
    app2.io.close();
    await new Promise<void>((resolve) => app2.server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
