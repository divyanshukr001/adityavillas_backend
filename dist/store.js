import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";
function createDefaultContent() {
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
export function createDefaultState() {
    return {
        rooms: [],
        gallery: [],
        offers: [],
        facilities: [],
        content: createDefaultContent(),
        version: 1,
    };
}
export class SiteStore {
    filePath;
    state;
    writeQueue = Promise.resolve();
    constructor(dataDir = config.dataDir) {
        this.filePath = path.join(dataDir, "store.json");
        this.state = createDefaultState();
    }
    async init() {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        try {
            const raw = await fs.readFile(this.filePath, "utf-8");
            const parsed = JSON.parse(raw);
            const defaults = createDefaultState();
            this.state = {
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
        }
        catch (err) {
            const code = err?.code;
            if (code === "ENOENT") {
                this.state = createDefaultState();
                await this.persist();
            }
            else {
                throw err;
            }
        }
    }
    async persist() {
        const payload = JSON.stringify(this.state, null, 2);
        const tmpPath = `${this.filePath}.tmp`;
        const runWrite = async () => {
            await fs.mkdir(path.dirname(this.filePath), { recursive: true });
            await fs.writeFile(tmpPath, payload, "utf-8");
            await fs.rename(tmpPath, this.filePath);
        };
        const next = this.writeQueue.catch(() => { }).then(runWrite);
        this.writeQueue = next.catch(() => { });
        await next;
    }
    async commitMutation(mutate) {
        const snapshot = structuredClone(this.state);
        try {
            const result = mutate();
            this.bumpVersion();
            await this.persist();
            return result;
        }
        catch (err) {
            this.state = snapshot;
            throw err;
        }
    }
    bumpVersion() {
        this.state.version += 1;
    }
    getVersion() {
        return this.state.version;
    }
    getFullState() {
        return structuredClone(this.state);
    }
    getPublicState() {
        return {
            rooms: structuredClone(this.state.rooms
                .filter((r) => r.isPublished)
                .sort((a, b) => a.displayOrder - b.displayOrder)),
            gallery: structuredClone([...this.state.gallery].sort((a, b) => a.displayOrder - b.displayOrder)),
            offers: structuredClone(this.state.offers.filter((o) => o.isActive)),
            facilities: structuredClone([...this.state.facilities].sort((a, b) => a.displayOrder - b.displayOrder)),
            content: structuredClone(this.state.content),
            version: this.state.version,
        };
    }
    async createRoom(input) {
        return this.commitMutation(() => {
            const nextOrder = this.state.rooms.reduce((max, r) => Math.max(max, r.displayOrder), -1) + 1;
            const room = {
                ...input,
                id: crypto.randomUUID(),
                displayOrder: nextOrder,
                updatedAt: new Date().toISOString(),
            };
            this.state.rooms.push(room);
            return structuredClone(room);
        });
    }
    async updateRoom(id, patch) {
        if (!this.state.rooms.some((r) => r.id === id))
            return null;
        return this.commitMutation(() => {
            const idx = this.state.rooms.findIndex((r) => r.id === id);
            const prev = this.state.rooms[idx];
            const nextPhotos = patch.photos !== undefined ? patch.photos : prev.photos;
            const removedPhotos = prev.photos.filter((p) => !nextPhotos.includes(p));
            const updated = {
                ...prev,
                ...patch,
                id: prev.id,
                updatedAt: new Date().toISOString(),
            };
            this.state.rooms[idx] = updated;
            return { room: structuredClone(updated), removedPhotos };
        });
    }
    async deleteRoom(id) {
        if (!this.state.rooms.some((r) => r.id === id))
            return null;
        return this.commitMutation(() => {
            const idx = this.state.rooms.findIndex((r) => r.id === id);
            const [deleted] = this.state.rooms.splice(idx, 1);
            return { deleted: structuredClone(deleted), removedPhotos: deleted.photos };
        });
    }
    async addGalleryItem(input) {
        return this.commitMutation(() => {
            const nextOrder = this.state.gallery.reduce((max, g) => Math.max(max, g.displayOrder), -1) + 1;
            const item = {
                ...input,
                id: crypto.randomUUID(),
                displayOrder: nextOrder,
                createdAt: new Date().toISOString(),
            };
            this.state.gallery.push(item);
            return structuredClone(item);
        });
    }
    async updateGalleryItem(id, patch) {
        if (!this.state.gallery.some((g) => g.id === id))
            return null;
        return this.commitMutation(() => {
            const idx = this.state.gallery.findIndex((g) => g.id === id);
            const prev = this.state.gallery[idx];
            const removedImage = patch.imageUrl && patch.imageUrl !== prev.imageUrl ? prev.imageUrl : null;
            const updated = {
                ...prev,
                ...patch,
                id: prev.id,
                createdAt: prev.createdAt,
            };
            this.state.gallery[idx] = updated;
            return { item: structuredClone(updated), removedImage };
        });
    }
    async deleteGalleryItem(id) {
        if (!this.state.gallery.some((g) => g.id === id))
            return null;
        return this.commitMutation(() => {
            const idx = this.state.gallery.findIndex((g) => g.id === id);
            const [deleted] = this.state.gallery.splice(idx, 1);
            return structuredClone(deleted);
        });
    }
    async createOffer(input) {
        return this.commitMutation(() => {
            const offer = {
                ...input,
                id: crypto.randomUUID(),
                createdAt: new Date().toISOString(),
            };
            this.state.offers.unshift(offer);
            return structuredClone(offer);
        });
    }
    async updateOffer(id, patch) {
        if (!this.state.offers.some((o) => o.id === id))
            return null;
        return this.commitMutation(() => {
            const idx = this.state.offers.findIndex((o) => o.id === id);
            const updated = {
                ...this.state.offers[idx],
                ...patch,
                id,
            };
            this.state.offers[idx] = updated;
            return structuredClone(updated);
        });
    }
    async deleteOffer(id) {
        if (!this.state.offers.some((o) => o.id === id))
            return false;
        return this.commitMutation(() => {
            const idx = this.state.offers.findIndex((o) => o.id === id);
            this.state.offers.splice(idx, 1);
            return true;
        });
    }
    async createFacility(input) {
        return this.commitMutation(() => {
            const nextOrder = this.state.facilities.reduce((max, f) => Math.max(max, f.displayOrder), -1) + 1;
            const item = {
                ...input,
                id: crypto.randomUUID(),
                displayOrder: nextOrder,
            };
            this.state.facilities.push(item);
            return structuredClone(item);
        });
    }
    async updateFacility(id, patch) {
        if (!this.state.facilities.some((f) => f.id === id))
            return null;
        return this.commitMutation(() => {
            const idx = this.state.facilities.findIndex((f) => f.id === id);
            const prev = this.state.facilities[idx];
            const removedImage = patch.imageUrl !== undefined && patch.imageUrl !== prev.imageUrl && prev.imageUrl
                ? prev.imageUrl
                : null;
            const updated = {
                ...prev,
                ...patch,
                id,
            };
            this.state.facilities[idx] = updated;
            return { item: structuredClone(updated), removedImage };
        });
    }
    async deleteFacility(id) {
        if (!this.state.facilities.some((f) => f.id === id))
            return null;
        return this.commitMutation(() => {
            const idx = this.state.facilities.findIndex((f) => f.id === id);
            const [deleted] = this.state.facilities.splice(idx, 1);
            return structuredClone(deleted);
        });
    }
    async updateContent(patch) {
        return this.commitMutation(() => {
            const prev = this.state.content;
            const removedImages = [];
            if (patch.heroImageUrl !== undefined &&
                patch.heroImageUrl !== prev.heroImageUrl &&
                prev.heroImageUrl) {
                removedImages.push(prev.heroImageUrl);
            }
            if (patch.aboutImageUrl !== undefined &&
                patch.aboutImageUrl !== prev.aboutImageUrl &&
                prev.aboutImageUrl) {
                removedImages.push(prev.aboutImageUrl);
            }
            this.state.content = {
                ...prev,
                ...patch,
                updatedAt: new Date().toISOString(),
            };
            return { content: structuredClone(this.state.content), removedImages };
        });
    }
    /**
     * Check whether a local upload URL is still referenced anywhere in state
     * before removing it from disk.
     */
    isUploadReferenced(uploadUrl) {
        if (!uploadUrl)
            return false;
        if (this.state.content.heroImageUrl === uploadUrl)
            return true;
        if (this.state.content.aboutImageUrl === uploadUrl)
            return true;
        if (this.state.rooms.some((r) => r.photos.includes(uploadUrl)))
            return true;
        if (this.state.gallery.some((g) => g.imageUrl === uploadUrl))
            return true;
        if (this.state.facilities.some((f) => f.imageUrl === uploadUrl))
            return true;
        return false;
    }
}
