import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { io as createClientSocket, type Socket } from "socket.io-client";

// Configure isolated test env BEFORE importing config/server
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

const { createApp } = await import("../src/server.js");
const { SiteStore } = await import("../src/store.js");

function waitForEvent<T>(socket: Socket, eventName: string, predicate?: (data: T) => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for socket event "${eventName}"`));
    }, 5000);

    const handler = (data: T) => {
      if (!predicate || predicate(data)) {
        clearTimeout(timeout);
        socket.off(eventName, handler);
        resolve(data);
      }
    };

    socket.on(eventName, handler);
  });
}

test("ADITYA VILLAS API, Auth, Upload, Persistence, and Socket.IO Real-Time Sync", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "aditya-villas-test-"));
  const dataDir = path.join(tmpRoot, "data");
  const uploadsDir = path.join(tmpRoot, "uploads");

  const { server, io, store } = await createApp({
    dataDir,
    uploadsDir,
    corsOrigins: ["http://localhost:3000", "http://127.0.0.1:3000"],
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  let clientSocket: Socket | null = null;

  try {
    // 1. Health, root status, CORS, and empty initial state checks
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).status, "ok");

    const allowedCorsRes = await fetch(`${baseUrl}/api/state`, {
      headers: { Origin: "http://localhost:3000" },
    });
    assert.equal(allowedCorsRes.status, 200);
    assert.equal(allowedCorsRes.headers.get("access-control-allow-origin"), "http://localhost:3000");

    const blockedCorsRes = await fetch(`${baseUrl}/api/state`, {
      headers: { Origin: "https://evil.example.com" },
    });
    assert.equal(blockedCorsRes.status, 403);

    const initialRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(initialRes.status, 200);
    const initialState = await initialRes.json();
    assert.deepEqual(initialState.rooms, []);
    assert.deepEqual(initialState.gallery, []);
    assert.deepEqual(initialState.offers, []);
    assert.deepEqual(initialState.facilities, []);
    assert.equal(initialState.content.brandName, "ADITYA VILLAS");

    // 2. Unauthenticated owner endpoints must return 401
    const unauthState = await fetch(`${baseUrl}/api/owner/state`);
    assert.equal(unauthState.status, 401);

    const unauthCreate = await fetch(`${baseUrl}/api/owner/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Unauthorized", price: 1000 }),
    });
    assert.equal(unauthCreate.status, 401);

    // 3. Invalid login rejected, valid login returns JWT
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "test-owner", password: "wrong" }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "test-owner",
        password: "test-strong-password-123",
      }),
    });
    assert.equal(goodLogin.status, 200);
    const { token } = await goodLogin.json();
    assert.ok(typeof token === "string" && token.length > 20);

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(meRes.status, 200);
    assert.equal((await meRes.json()).authenticated, true);

    const badMeRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: "Bearer invalid.token.here" },
    });
    assert.equal(badMeRes.status, 401);

    // 4. Connect Socket.IO customer client and verify snapshot
    clientSocket = createClientSocket(baseUrl, {
      transports: ["websocket"],
    });
    const snapshot = await waitForEvent<typeof initialState>(clientSocket, "state:snapshot");
    assert.equal(snapshot.content.brandName, "ADITYA VILLAS");

    // 5. Upload an image via /api/owner/upload
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    const form = new FormData();
    form.append("files", new Blob([tinyPng], { type: "image/png" }), "test.png");

    const uploadRes = await fetch(`${baseUrl}/api/owner/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const { urls } = await uploadRes.json();
    assert.equal(urls.length, 1);
    const uploadedPath = urls[0] as string;
    assert.ok(uploadedPath.startsWith("/uploads/"));

    const staticRes = await fetch(`${baseUrl}${uploadedPath}`);
    assert.equal(staticRes.status, 200);

    // 6. Owner creates a room -> Socket.IO customer receives it live
    const roomUpdatedPromise = waitForEvent<{ rooms: Array<{ id: string; name: string; price: number }> }>(
      clientSocket,
      "state:updated",
      (s) => s.rooms.length === 1
    );

    const createRoomRes = await fetch(`${baseUrl}/api/owner/rooms`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Garden Suite",
        price: 7500,
        capacity: 3,
        facilities: ["Wi-Fi", "Air Conditioning"],
        photos: [uploadedPath],
        isAvailable: true,
        isPublished: true,
      }),
    });
    assert.equal(createRoomRes.status, 201);
    const createdRoomBody = await createRoomRes.json();
    const roomId = createdRoomBody.room.id as string;

    const liveAfterCreate = await roomUpdatedPromise;
    assert.equal(liveAfterCreate.rooms[0].name, "Garden Suite");
    assert.equal(liveAfterCreate.rooms[0].price, 7500);

    // 7. Owner updates room price -> Socket.IO customer sees 8900 immediately
    const priceUpdatedPromise = waitForEvent<{ rooms: Array<{ price: number }> }>(
      clientSocket,
      "state:updated",
      (s) => s.rooms[0]?.price === 8900
    );

    const patchPriceRes = await fetch(`${baseUrl}/api/owner/rooms/${roomId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ price: 8900 }),
    });
    assert.equal(patchPriceRes.status, 200);

    const liveAfterPrice = await priceUpdatedPromise;
    assert.equal(liveAfterPrice.rooms[0].price, 8900);

    // 8. Owner updates contact info & offers -> Socket.IO customer receives updates
    const contentUpdatedPromise = waitForEvent<{ content: { contactPhone: string } }>(
      clientSocket,
      "state:updated",
      (s) => s.content.contactPhone === "+91 9876543210"
    );

    const patchContentRes = await fetch(`${baseUrl}/api/owner/content`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contactPhone: "+91 9876543210",
        whatsappNumber: "+91 9876543210",
        mapUrl: "https://maps.google.com/?q=Aditya+Villas",
        contactEmail: "concierge@adityavillas.com",
      }),
    });
    assert.equal(patchContentRes.status, 200);
    const liveAfterContent = await contentUpdatedPromise;
    assert.equal(liveAfterContent.content.contactPhone, "+91 9876543210");

    // 8b. Validation checks: reject empty price, javascript: mapUrl, invalid email, empty upload
    const emptyPriceRes = await fetch(`${baseUrl}/api/owner/rooms/${roomId}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ price: "" }),
    });
    assert.equal(emptyPriceRes.status, 400);

    const badMapUrlRes = await fetch(`${baseUrl}/api/owner/content`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mapUrl: "javascript:alert(1)" }),
    });
    assert.equal(badMapUrlRes.status, 400);

    const badEmailRes = await fetch(`${baseUrl}/api/owner/content`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ contactEmail: "not-an-email" }),
    });
    assert.equal(badEmailRes.status, 400);

    const emptyUploadRes = await fetch(`${baseUrl}/api/owner/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: new FormData(),
    });
    assert.equal(emptyUploadRes.status, 400);

    // 8c. Public /api/rooms/:id and unpublished room filtering
    const pubRoomRes = await fetch(`${baseUrl}/api/rooms/${roomId}`);
    assert.equal(pubRoomRes.status, 200);

    const draftRoomRes = await fetch(`${baseUrl}/api/owner/rooms`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Hidden Draft", price: 5000, isPublished: false }),
    });
    assert.equal(draftRoomRes.status, 201);
    const draftRoomId = (await draftRoomRes.json()).room.id as string;

    const hiddenPublicLookup = await fetch(`${baseUrl}/api/rooms/${draftRoomId}`);
    assert.equal(hiddenPublicLookup.status, 404);

    const publicStateCheck = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(publicStateCheck.rooms.length, 1);

    const ownerStateCheck = await (
      await fetch(`${baseUrl}/api/owner/state`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.equal(ownerStateCheck.rooms.length, 2);

    await fetch(`${baseUrl}/api/owner/rooms/${draftRoomId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });

    // 8d. Gallery, Offers, and Facilities CRUD
    const galleryRes = await fetch(`${baseUrl}/api/owner/gallery`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ imageUrl: "https://example.com/pool.jpg", title: "Pool", category: "Pool" }),
    });
    assert.equal(galleryRes.status, 201);
    const galleryId = (await galleryRes.json()).item.id as string;
    const galleryPatch = await fetch(`${baseUrl}/api/owner/gallery/${galleryId}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ caption: "Sunset view" }),
    });
    assert.equal(galleryPatch.status, 200);
    const galleryDel = await fetch(`${baseUrl}/api/owner/gallery/${galleryId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(galleryDel.status, 200);

    const offerRes = await fetch(`${baseUrl}/api/owner/offers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Monsoon Offer", isActive: true }),
    });
    assert.equal(offerRes.status, 201);
    const offerId = (await offerRes.json()).offer.id as string;
    assert.equal(
      (
        await fetch(`${baseUrl}/api/owner/offers/${offerId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
      200
    );

    const facRes = await fetch(`${baseUrl}/api/owner/facilities`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Infinity Pool", icon: "waves" }),
    });
    assert.equal(facRes.status, 201);
    const facId = (await facRes.json()).facility.id as string;
    assert.equal(
      (
        await fetch(`${baseUrl}/api/owner/facilities/${facId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
      200
    );

    // 9. Verify JSON persistence by loading a fresh SiteStore from the same dataDir
    const reloadedStore = new SiteStore(dataDir);
    await reloadedStore.init();
    const reloadedPublic = reloadedStore.getPublicState();
    assert.equal(reloadedPublic.rooms.length, 1);
    assert.equal(reloadedPublic.rooms[0].price, 8900);
    assert.equal(reloadedPublic.content.contactPhone, "+91 9876543210");

    // 10. Delete room -> Socket.IO updates to 0 rooms and orphaned uploaded file is cleaned up
    const deleteUpdatedPromise = waitForEvent<{ rooms: unknown[] }>(
      clientSocket,
      "state:updated",
      (s) => s.rooms.length === 0
    );

    const delRes = await fetch(`${baseUrl}/api/owner/rooms/${roomId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(delRes.status, 200);
    await deleteUpdatedPromise;

    const uploadedFilePath = path.join(uploadsDir, path.basename(uploadedPath));
    await assert.rejects(fs.stat(uploadedFilePath));

    assert.ok(store.getPublicState().version > 1);
  } finally {
    if (clientSocket) clientSocket.disconnect();
    io.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
