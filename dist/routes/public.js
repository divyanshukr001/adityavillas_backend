import { Router } from "express";
export function createPublicRouter(store) {
    const router = Router();
    router.get("/health", (_req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.json({
            status: "ok",
            service: "aditya-villas-backend",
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
