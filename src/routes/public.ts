import { Router } from "express";
import type { SiteStore } from "../store.js";
import { isCloudinaryConfigured } from "../upload.js";
import { isSupabaseStorageConfigured } from "../supabase.js";

function getMediaStorageLabel(): "supabase" | "cloudinary" | "local-disk" {
  if (isSupabaseStorageConfigured()) return "supabase";
  if (isCloudinaryConfigured()) return "cloudinary";
  return "local-disk";
}

export function createPublicRouter(store: SiteStore): Router {
  const router = Router();

  router.get("/health", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const dbOk = await store.checkHealth();
    if (!dbOk) {
      res.status(503).json({
        status: "degraded",
        service: "aditya-villas-backend",
        storage: store.isDatabaseEnabled() ? "postgresql" : "json-file",
        media: getMediaStorageLabel(),
        error: "Database health check failed",
        timestamp: new Date().toISOString(),
      });
      return;
    }

    res.json({
      status: "ok",
      service: "aditya-villas-backend",
      storage: store.isDatabaseEnabled() ? "postgresql" : "json-file",
      media: getMediaStorageLabel(),
      version: store.getVersion(),
      timestamp: new Date().toISOString(),
    });
  });

  router.get("/state", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(store.getPublicState());
  });

  router.get("/rooms/:id", (req, res) => {
    const publicState = store.getPublicState();
    const room = publicState.rooms.find((r) => r.id === req.params.id);
    if (!room) {
      res.status(404).json({ error: "Room not found" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(room);
  });

  return router;
}
