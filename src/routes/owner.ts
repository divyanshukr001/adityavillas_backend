import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Server as SocketIOServer } from "socket.io";
import { requireOwnerAuth } from "../auth.js";
import type { SiteStore } from "../store.js";
import {
  cleanupUnusedUploads,
  createUploadMiddleware,
  uploadFilesToStorage,
} from "../upload.js";

function isSafeHttpUrl(val: string): boolean {
  try {
    const parsed = new URL(val);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isSafeMediaUrl(val: string): boolean {
  return val.startsWith("/uploads/") || isSafeHttpUrl(val);
}

const nonEmptyNumeric = (schema: z.ZodNumber) =>
  z.preprocess(
    (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
    schema
  );

const mediaUrlSchema = z
  .string()
  .trim()
  .min(1, "Image URL is required")
  .max(500)
  .refine(isSafeMediaUrl, "Image URL must be an uploaded file or http(s) URL");

const optionalMediaUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === "" || isSafeMediaUrl(v), "Image URL must be an uploaded file or http(s) URL");

const optionalHttpUrlSchema = z
  .string()
  .trim()
  .max(600)
  .refine((v) => v === "" || isSafeHttpUrl(v), "URL must start with http:// or https://");

const optionalEmailSchema = z
  .string()
  .trim()
  .max(120)
  .refine((v) => v === "" || z.string().email().safeParse(v).success, "Invalid email address");

const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

const roomCreateSchema = z.object({
  name: z.string().trim().min(1, "Room name is required").max(120),
  tagline: z.string().trim().max(160).optional().default(""),
  price: nonEmptyNumeric(z.coerce.number().finite().min(0, "Price cannot be negative")),
  priceUnit: z.string().trim().min(1).max(40).optional().default("per night"),
  capacity: nonEmptyNumeric(z.coerce.number().int().min(1).max(30)).optional().default(2),
  bedType: z.string().trim().max(80).optional().default(""),
  sizeSqFt: z.string().trim().max(60).optional().default(""),
  view: z.string().trim().max(80).optional().default(""),
  description: z.string().trim().max(3000).optional().default(""),
  facilities: z.array(z.string().trim().min(1).max(80)).max(40).optional().default([]),
  photos: z.array(mediaUrlSchema).max(20).optional().default([]),
  isAvailable: z.boolean().optional().default(true),
  isPublished: z.boolean().optional().default(true),
});

const roomUpdateSchema = roomCreateSchema.partial().extend({
  displayOrder: nonEmptyNumeric(z.coerce.number().int().min(0)).optional(),
});

const galleryCreateSchema = z.object({
  imageUrl: mediaUrlSchema,
  title: z.string().trim().max(120).optional().default(""),
  category: z.string().trim().max(60).optional().default("Villa"),
  caption: z.string().trim().max(300).optional().default(""),
});

const galleryUpdateSchema = galleryCreateSchema.partial().extend({
  displayOrder: nonEmptyNumeric(z.coerce.number().int().min(0)).optional(),
});

const offerCreateSchema = z.object({
  badge: z.string().trim().max(60).optional().default("Announcement"),
  title: z.string().trim().min(1, "Offer title is required").max(160),
  description: z.string().trim().max(1000).optional().default(""),
  validUntil: z.string().trim().max(80).optional().default(""),
  isActive: z.boolean().optional().default(true),
});

const offerUpdateSchema = offerCreateSchema.partial();

const facilityCreateSchema = z.object({
  name: z.string().trim().min(1, "Facility name is required").max(120),
  category: z.string().trim().max(60).optional().default("Comfort"),
  description: z.string().trim().max(600).optional().default(""),
  icon: z.string().trim().max(40).optional().default("sparkles"),
  imageUrl: optionalMediaUrlSchema.optional().default(""),
});

const facilityUpdateSchema = facilityCreateSchema.partial().extend({
  displayOrder: nonEmptyNumeric(z.coerce.number().int().min(0)).optional(),
});

const contentUpdateSchema = z.object({
  brandName: z.string().trim().min(1).max(100).optional(),
  tagline: z.string().trim().max(200).optional(),
  currencySymbol: z.string().trim().min(1).max(10).optional(),
  defaultPriceUnit: z.string().trim().min(1).max(40).optional(),
  heroEyebrow: z.string().trim().max(100).optional(),
  heroTitle: z.string().trim().max(160).optional(),
  heroSubtitle: z.string().trim().max(500).optional(),
  heroImageUrl: optionalMediaUrlSchema.optional(),
  heroPrimaryCtaLabel: z.string().trim().max(60).optional(),
  heroSecondaryCtaLabel: z.string().trim().max(60).optional(),
  roomsSectionTitle: z.string().trim().max(120).optional(),
  roomsSectionSubtitle: z.string().trim().max(400).optional(),
  facilitiesSectionTitle: z.string().trim().max(120).optional(),
  facilitiesSectionSubtitle: z.string().trim().max(400).optional(),
  gallerySectionTitle: z.string().trim().max(120).optional(),
  gallerySectionSubtitle: z.string().trim().max(400).optional(),
  aboutTitle: z.string().trim().max(160).optional(),
  aboutSubtitle: z.string().trim().max(300).optional(),
  aboutDescription: z.string().trim().max(5000).optional(),
  aboutImageUrl: optionalMediaUrlSchema.optional(),
  aboutHighlights: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(100),
        description: z.string().trim().max(400),
      })
    )
    .max(12)
    .optional(),
  contactPhone: z.string().trim().max(40).optional(),
  whatsappNumber: z.string().trim().max(40).optional(),
  whatsappDefaultMessage: z.string().trim().max(400).optional(),
  contactEmail: optionalEmailSchema.optional(),
  address: z.string().trim().max(500).optional(),
  mapUrl: optionalHttpUrlSchema.optional(),
  inquiryHours: z.string().trim().max(120).optional(),
  checkInNote: z.string().trim().max(300).optional(),
  footerNote: z.string().trim().max(300).optional(),
});

export function createOwnerRouter(
  store: SiteStore,
  io: SocketIOServer,
  uploadsDir?: string
): Router {
  const router = Router();
  const upload = createUploadMiddleware(uploadsDir);

  router.use(requireOwnerAuth);

  const broadcastUpdate = () => {
    io.emit("state:updated", store.getPublicState());
  };

  // Full owner state (includes unpublished draft rooms & inactive offers)
  router.get("/state", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(store.getFullState());
  });

  // Upload one or more images
  router.post("/upload", (req, res, next) => {
    upload.array("files", 10)(req, res, (err) => {
      if (err) {
        const msg =
          err.code === "LIMIT_FILE_SIZE"
            ? "Each image must be 8 MB or smaller."
            : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE"
            ? "You can upload up to 10 images at a time."
            : err.message || "Image upload failed";
        res.status(400).json({ error: msg });
        return;
      }
      const files = (req.files as Express.Multer.File[]) || [];
      if (files.length === 0) {
        res.status(400).json({ error: "No image files received" });
        return;
      }
      uploadFilesToStorage(files, uploadsDir)
        .then((urls) => {
          res.status(201).json({ urls });
        })
        .catch(next);
    });
  });

  // Rooms CRUD
  router.post(
    "/rooms",
    asyncHandler(async (req, res) => {
      const parsed = roomCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid room data" });
        return;
      }
      const room = await store.createRoom(parsed.data);
      broadcastUpdate();
      res.status(201).json({ room, state: store.getFullState() });
    })
  );

  router.patch(
    "/rooms/:id",
    asyncHandler(async (req, res) => {
      const parsed = roomUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid room update" });
        return;
      }
      const result = await store.updateRoom(req.params.id, parsed.data);
      if (!result) {
        res.status(404).json({ error: "Room not found" });
        return;
      }
      if (result.changed) {
        await cleanupUnusedUploads(store, result.removedPhotos, uploadsDir);
        broadcastUpdate();
      }
      res.json({ room: result.room, state: store.getFullState() });
    })
  );

  router.delete(
    "/rooms/:id",
    asyncHandler(async (req, res) => {
      const result = await store.deleteRoom(req.params.id);
      if (!result) {
        res.status(404).json({ error: "Room not found" });
        return;
      }
      await cleanupUnusedUploads(store, result.removedPhotos, uploadsDir);
      broadcastUpdate();
      res.json({ deletedId: req.params.id, state: store.getFullState() });
    })
  );

  // Gallery CRUD
  router.post(
    "/gallery",
    asyncHandler(async (req, res) => {
      const parsed = galleryCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid gallery item" });
        return;
      }
      const item = await store.addGalleryItem(parsed.data);
      broadcastUpdate();
      res.status(201).json({ item, state: store.getFullState() });
    })
  );

  router.patch(
    "/gallery/:id",
    asyncHandler(async (req, res) => {
      const parsed = galleryUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid gallery update" });
        return;
      }
      const result = await store.updateGalleryItem(req.params.id, parsed.data);
      if (!result) {
        res.status(404).json({ error: "Gallery item not found" });
        return;
      }
      if (result.changed) {
        if (result.removedImage) {
          await cleanupUnusedUploads(store, [result.removedImage], uploadsDir);
        }
        broadcastUpdate();
      }
      res.json({ item: result.item, state: store.getFullState() });
    })
  );

  router.delete(
    "/gallery/:id",
    asyncHandler(async (req, res) => {
      const deleted = await store.deleteGalleryItem(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: "Gallery item not found" });
        return;
      }
      await cleanupUnusedUploads(store, [deleted.imageUrl], uploadsDir);
      broadcastUpdate();
      res.json({ deletedId: req.params.id, state: store.getFullState() });
    })
  );

  // Offers & Announcements CRUD
  router.post(
    "/offers",
    asyncHandler(async (req, res) => {
      const parsed = offerCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid offer data" });
        return;
      }
      const offer = await store.createOffer(parsed.data);
      broadcastUpdate();
      res.status(201).json({ offer, state: store.getFullState() });
    })
  );

  router.patch(
    "/offers/:id",
    asyncHandler(async (req, res) => {
      const parsed = offerUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid offer update" });
        return;
      }
      const result = await store.updateOffer(req.params.id, parsed.data);
      if (!result) {
        res.status(404).json({ error: "Offer not found" });
        return;
      }
      if (result.changed) {
        broadcastUpdate();
      }
      res.json({ offer: result.offer, state: store.getFullState() });
    })
  );

  router.delete(
    "/offers/:id",
    asyncHandler(async (req, res) => {
      const ok = await store.deleteOffer(req.params.id);
      if (!ok) {
        res.status(404).json({ error: "Offer not found" });
        return;
      }
      broadcastUpdate();
      res.json({ deletedId: req.params.id, state: store.getFullState() });
    })
  );

  // Facilities CRUD
  router.post(
    "/facilities",
    asyncHandler(async (req, res) => {
      const parsed = facilityCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid facility data" });
        return;
      }
      const facility = await store.createFacility(parsed.data);
      broadcastUpdate();
      res.status(201).json({ facility, state: store.getFullState() });
    })
  );

  router.patch(
    "/facilities/:id",
    asyncHandler(async (req, res) => {
      const parsed = facilityUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid facility update" });
        return;
      }
      const result = await store.updateFacility(req.params.id, parsed.data);
      if (!result) {
        res.status(404).json({ error: "Facility not found" });
        return;
      }
      if (result.changed) {
        if (result.removedImage) {
          await cleanupUnusedUploads(store, [result.removedImage], uploadsDir);
        }
        broadcastUpdate();
      }
      res.json({ facility: result.item, state: store.getFullState() });
    })
  );

  router.delete(
    "/facilities/:id",
    asyncHandler(async (req, res) => {
      const deleted = await store.deleteFacility(req.params.id);
      if (!deleted) {
        res.status(404).json({ error: "Facility not found" });
        return;
      }
      if (deleted.imageUrl) {
        await cleanupUnusedUploads(store, [deleted.imageUrl], uploadsDir);
      }
      broadcastUpdate();
      res.json({ deletedId: req.params.id, state: store.getFullState() });
    })
  );

  // Site Content (Homepage, About Us, Contact Us, Currency)
  router.patch(
    "/content",
    asyncHandler(async (req, res) => {
      const parsed = contentUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid content update" });
        return;
      }
      const result = await store.updateContent(parsed.data);
      if (result.changed) {
        await cleanupUnusedUploads(store, result.removedImages, uploadsDir);
        broadcastUpdate();
      }
      res.json({ content: result.content, state: store.getFullState() });
    })
  );

  return router;
}
