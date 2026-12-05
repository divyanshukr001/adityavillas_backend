import { Router } from "express";
import { z } from "zod";
import { requireOwnerAuth } from "../auth.js";
import { cleanupUnusedUploads, createUploadMiddleware } from "../upload.js";
const roomCreateSchema = z.object({
    name: z.string().trim().min(1, "Room name is required").max(120),
    tagline: z.string().trim().max(160).optional().default(""),
    price: z.coerce.number().finite().min(0, "Price cannot be negative"),
    priceUnit: z.string().trim().min(1).max(40).optional().default("per night"),
    capacity: z.coerce.number().int().min(1).max(30).optional().default(2),
    bedType: z.string().trim().max(80).optional().default(""),
    sizeSqFt: z.string().trim().max(60).optional().default(""),
    view: z.string().trim().max(80).optional().default(""),
    description: z.string().trim().max(3000).optional().default(""),
    facilities: z.array(z.string().trim().min(1).max(80)).max(40).optional().default([]),
    photos: z.array(z.string().trim().min(1).max(500)).max(20).optional().default([]),
    isAvailable: z.boolean().optional().default(true),
    isPublished: z.boolean().optional().default(true),
});
const roomUpdateSchema = roomCreateSchema.partial().extend({
    displayOrder: z.coerce.number().int().min(0).optional(),
});
const galleryCreateSchema = z.object({
    imageUrl: z.string().trim().min(1, "Image URL is required").max(500),
    title: z.string().trim().max(120).optional().default(""),
    category: z.string().trim().max(60).optional().default("Villa"),
    caption: z.string().trim().max(300).optional().default(""),
});
const galleryUpdateSchema = galleryCreateSchema.partial().extend({
    displayOrder: z.coerce.number().int().min(0).optional(),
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
    imageUrl: z.string().trim().max(500).optional().default(""),
});
const facilityUpdateSchema = facilityCreateSchema.partial().extend({
    displayOrder: z.coerce.number().int().min(0).optional(),
});
const contentUpdateSchema = z.object({
    brandName: z.string().trim().min(1).max(100).optional(),
    tagline: z.string().trim().max(200).optional(),
    currencySymbol: z.string().trim().min(1).max(10).optional(),
    defaultPriceUnit: z.string().trim().min(1).max(40).optional(),
    heroEyebrow: z.string().trim().max(100).optional(),
    heroTitle: z.string().trim().max(160).optional(),
    heroSubtitle: z.string().trim().max(500).optional(),
    heroImageUrl: z.string().trim().max(500).optional(),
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
    aboutImageUrl: z.string().trim().max(500).optional(),
    aboutHighlights: z
        .array(z.object({
        title: z.string().trim().min(1).max(100),
        description: z.string().trim().max(400),
    }))
        .max(12)
        .optional(),
    contactPhone: z.string().trim().max(40).optional(),
    whatsappNumber: z.string().trim().max(40).optional(),
    whatsappDefaultMessage: z.string().trim().max(400).optional(),
    contactEmail: z.string().trim().max(120).optional(),
    address: z.string().trim().max(500).optional(),
    mapUrl: z.string().trim().max(600).optional(),
    inquiryHours: z.string().trim().max(120).optional(),
    checkInNote: z.string().trim().max(300).optional(),
    footerNote: z.string().trim().max(300).optional(),
});
export function createOwnerRouter(store, io, uploadsDir) {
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
    router.post("/upload", (req, res) => {
        upload.array("files", 10)(req, res, (err) => {
            if (err) {
                res.status(400).json({ error: err.message || "Image upload failed" });
                return;
            }
            const files = req.files || [];
            if (files.length === 0) {
                res.status(400).json({ error: "No image files received" });
                return;
            }
            const urls = files.map((file) => `/uploads/${file.filename}`);
            res.status(201).json({ urls });
        });
    });
    // Rooms CRUD
    router.post("/rooms", async (req, res) => {
        const parsed = roomCreateSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid room data" });
            return;
        }
        const room = await store.createRoom(parsed.data);
        broadcastUpdate();
        res.status(201).json({ room, state: store.getFullState() });
    });
    router.patch("/rooms/:id", async (req, res) => {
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
        await cleanupUnusedUploads(store, result.removedPhotos, uploadsDir);
        broadcastUpdate();
        res.json({ room: result.room, state: store.getFullState() });
    });
    router.delete("/rooms/:id", async (req, res) => {
        const result = await store.deleteRoom(req.params.id);
        if (!result) {
            res.status(404).json({ error: "Room not found" });
            return;
        }
        await cleanupUnusedUploads(store, result.removedPhotos, uploadsDir);
        broadcastUpdate();
        res.json({ deletedId: req.params.id, state: store.getFullState() });
    });
    // Gallery CRUD
    router.post("/gallery", async (req, res) => {
        const parsed = galleryCreateSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid gallery item" });
            return;
        }
        const item = await store.addGalleryItem(parsed.data);
        broadcastUpdate();
        res.status(201).json({ item, state: store.getFullState() });
    });
    router.patch("/gallery/:id", async (req, res) => {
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
        if (result.removedImage) {
            await cleanupUnusedUploads(store, [result.removedImage], uploadsDir);
        }
        broadcastUpdate();
        res.json({ item: result.item, state: store.getFullState() });
    });
    router.delete("/gallery/:id", async (req, res) => {
        const deleted = await store.deleteGalleryItem(req.params.id);
        if (!deleted) {
            res.status(404).json({ error: "Gallery item not found" });
            return;
        }
        await cleanupUnusedUploads(store, [deleted.imageUrl], uploadsDir);
        broadcastUpdate();
        res.json({ deletedId: req.params.id, state: store.getFullState() });
    });
    // Offers & Announcements CRUD
    router.post("/offers", async (req, res) => {
        const parsed = offerCreateSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid offer data" });
            return;
        }
        const offer = await store.createOffer(parsed.data);
        broadcastUpdate();
        res.status(201).json({ offer, state: store.getFullState() });
    });
    router.patch("/offers/:id", async (req, res) => {
        const parsed = offerUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid offer update" });
            return;
        }
        const offer = await store.updateOffer(req.params.id, parsed.data);
        if (!offer) {
            res.status(404).json({ error: "Offer not found" });
            return;
        }
        broadcastUpdate();
        res.json({ offer, state: store.getFullState() });
    });
    router.delete("/offers/:id", async (req, res) => {
        const ok = await store.deleteOffer(req.params.id);
        if (!ok) {
            res.status(404).json({ error: "Offer not found" });
            return;
        }
        broadcastUpdate();
        res.json({ deletedId: req.params.id, state: store.getFullState() });
    });
    // Facilities CRUD
    router.post("/facilities", async (req, res) => {
        const parsed = facilityCreateSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid facility data" });
            return;
        }
        const facility = await store.createFacility(parsed.data);
        broadcastUpdate();
        res.status(201).json({ facility, state: store.getFullState() });
    });
    router.patch("/facilities/:id", async (req, res) => {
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
        if (result.removedImage) {
            await cleanupUnusedUploads(store, [result.removedImage], uploadsDir);
        }
        broadcastUpdate();
        res.json({ facility: result.item, state: store.getFullState() });
    });
    router.delete("/facilities/:id", async (req, res) => {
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
    });
    // Site Content (Homepage, About Us, Contact Us, Currency)
    router.patch("/content", async (req, res) => {
        const parsed = contentUpdateSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid content update" });
            return;
        }
        const result = await store.updateContent(parsed.data);
        await cleanupUnusedUploads(store, result.removedImages, uploadsDir);
        broadcastUpdate();
        res.json({ content: result.content, state: store.getFullState() });
    });
    return router;
}
