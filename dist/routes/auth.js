import { Router } from "express";
import { z } from "zod";
import { checkLoginRateLimit, clearLoginRateLimit, issueOwnerToken, requireOwnerAuth, verifyOwnerCredentials, } from "../auth.js";
const loginSchema = z.object({
    username: z.string().trim().min(1, "Username is required").max(100),
    password: z.string().min(1, "Password is required").max(200),
});
export function createAuthRouter() {
    const router = Router();
    router.post("/login", (req, res) => {
        const parsed = loginSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid credentials format" });
            return;
        }
        const clientIp = req.ip || req.socket.remoteAddress || "unknown";
        const rate = checkLoginRateLimit(clientIp);
        if (!rate.allowed) {
            if (rate.retryAfterSec) {
                res.setHeader("Retry-After", String(rate.retryAfterSec));
            }
            res.status(429).json({
                error: `Too many login attempts. Please try again in ${rate.retryAfterSec} seconds.`,
            });
            return;
        }
        const { username, password } = parsed.data;
        if (!verifyOwnerCredentials(username, password)) {
            res.status(401).json({ error: "Invalid username or password" });
            return;
        }
        clearLoginRateLimit(clientIp);
        const token = issueOwnerToken(username);
        res.json({
            token,
            user: { username, role: "owner" },
        });
    });
    router.get("/me", requireOwnerAuth, (req, res) => {
        res.json({
            authenticated: true,
            user: {
                username: req.owner?.sub,
                role: req.owner?.role,
            },
        });
    });
    return router;
}
