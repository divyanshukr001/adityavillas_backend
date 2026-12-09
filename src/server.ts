import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { Server as SocketIOServer } from "socket.io";
import { config } from "./config.js";
import { SiteStore } from "./store.js";
import { createPublicRouter } from "./routes/public.js";
import { createAuthRouter } from "./routes/auth.js";
import { createOwnerRouter } from "./routes/owner.js";
import { isCloudMediaConfigured, isCloudinaryConfigured } from "./upload.js";
import { isSupabaseStorageConfigured } from "./supabase.js";
import type { DbPool } from "./db.js";

export interface AppInstance {
  app: express.Express;
  server: http.Server;
  io: SocketIOServer;
  store: SiteStore;
}

export async function createApp(options?: {
  dataDir?: string;
  uploadsDir?: string;
  corsOrigins?: string[];
  databaseUrl?: string;
  dbPool?: DbPool;
}): Promise<AppInstance> {
  const dataDir = options?.dataDir || config.dataDir;
  const uploadsDir = options?.uploadsDir || config.uploadsDir;
  const allowedOrigins = (options?.corsOrigins || config.corsOrigins).map((o) =>
    o.trim().replace(/\/+$/, "")
  );

  const checkCorsOrigin = (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void
  ) => {
    if (!origin) {
      callback(null, true);
      return;
    }
    const normalized = origin.trim().replace(/\/+$/, "");
    if (allowedOrigins.includes(normalized) || allowedOrigins.includes("*")) {
      callback(null, true);
      return;
    }
    const err = new Error(`Origin ${origin} not allowed by CORS`) as Error & {
      status?: number;
    };
    err.status = 403;
    callback(err);
  };

  if (!isCloudMediaConfigured()) {
    await fs.mkdir(uploadsDir, { recursive: true });
  }

  const store = new SiteStore({
    dataDir: options?.dataDir,
    databaseUrl: options?.databaseUrl,
    dbPool: options?.dbPool,
  });
  await store.init();

  const app = express();
  app.set("trust proxy", 1);

  const server = http.createServer(app);
  const io = new SocketIOServer(server, {
    cors: {
      origin: checkCorsOrigin,
      methods: ["GET", "POST"],
    },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    })
  );

  app.use(
    cors({
      origin: checkCorsOrigin,
      credentials: false,
    })
  );

  app.use(express.json({ limit: "2mb" }));

  // Serve uploaded room & gallery images
  app.use(
    "/uploads",
    express.static(uploadsDir, {
      maxAge: "7d",
      fallthrough: false,
    })
  );

  app.get("/", (_req, res) => {
    res.json({
      service: "ADITYA VILLAS Backend API & Socket.IO Server",
      status: "running",
      endpoints: {
        health: "/api/health",
        publicState: "/api/state",
      },
    });
  });

  app.use("/api/auth", createAuthRouter());
  app.use("/api", createPublicRouter(store));
  app.use("/api/owner", createOwnerRouter(store, io, uploadsDir));

  // Error handler for static/multer/cors/upload errors
  app.use(
    (
      err: Error & { status?: number; http_code?: number; error?: { message?: string; http_code?: number } },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const status = err?.status || err?.http_code || err?.error?.http_code || 500;
      const message = err?.message || err?.error?.message || "Internal server error";
      res.status(status).json({ error: message });
    }
  );

  io.on("connection", (socket) => {
    // Send fresh public state snapshot immediately upon connection
    socket.emit("state:snapshot", store.getPublicState());

    socket.on("state:request", () => {
      socket.emit("state:snapshot", store.getPublicState());
    });
  });

  return { app, server, io, store };
}

// Start server only when executed directly as entrypoint
const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMain) {
  const { server, io, store } = await createApp();
  server.listen(config.port, () => {
    const storageMode = store.isDatabaseEnabled() ? "PostgreSQL" : "Local JSON file";
    const mediaMode = isSupabaseStorageConfigured()
      ? "Supabase Storage"
      : isCloudinaryConfigured()
      ? "Cloudinary"
      : "Local disk (/uploads)";
    console.log(
      `ADITYA VILLAS backend listening on http://localhost:${config.port} [storage=${storageMode}, media=${mediaMode}]`
    );
    if (!config.ownerPassword && !config.ownerPasswordHash) {
      console.warn(
        "[WARN] OWNER_PASSWORD / OWNER_PASSWORD_HASH is not set. Owner login will reject all attempts until configured in backend/.env."
      );
    }
    if ((config.isProd || config.isHostedPlatform) && !isCloudMediaConfigured()) {
      console.warn(
        "[WARN] Cloud media storage is not configured. Configure SUPABASE_URL + SUPABASE_SECRET_KEY or Cloudinary credentials before uploading images."
      );
    }
  });

  const gracefulShutdown = async () => {
    io.close();
    server.close();
    await store.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void gracefulShutdown());
  process.on("SIGINT", () => void gracefulShutdown());
}
