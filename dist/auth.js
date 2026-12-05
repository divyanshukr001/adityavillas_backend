import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { config } from "./config.js";
function timingSafeEqualString(a, b) {
    const hashA = crypto.createHash("sha256").update(a).digest();
    const hashB = crypto.createHash("sha256").update(b).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}
export function verifyOwnerCredentials(username, password) {
    if (!username || !password)
        return false;
    if (!timingSafeEqualString(username.trim(), config.ownerUsername)) {
        return false;
    }
    if (config.ownerPasswordHash) {
        const parts = config.ownerPasswordHash.split(":");
        if (parts.length !== 2)
            return false;
        const [salt, storedHex] = parts;
        const derived = crypto.scryptSync(password, salt, 64);
        const storedBuf = Buffer.from(storedHex, "hex");
        if (derived.length !== storedBuf.length)
            return false;
        return crypto.timingSafeEqual(derived, storedBuf);
    }
    if (!config.ownerPassword) {
        return false;
    }
    return timingSafeEqualString(password, config.ownerPassword);
}
export function issueOwnerToken(username) {
    const payload = {
        sub: username,
        role: "owner",
    };
    return jwt.sign(payload, config.authSecret, {
        expiresIn: "12h",
        algorithm: "HS256",
    });
}
export function verifyOwnerToken(token) {
    try {
        const decoded = jwt.verify(token, config.authSecret, {
            algorithms: ["HS256"],
        });
        if (decoded?.role !== "owner" || !decoded?.sub) {
            return null;
        }
        return decoded;
    }
    catch {
        return null;
    }
}
export function requireOwnerAuth(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        res.status(401).json({ error: "Authentication required" });
        return;
    }
    const token = authHeader.slice("Bearer ".length).trim();
    const payload = verifyOwnerToken(token);
    if (!payload) {
        res.status(401).json({ error: "Invalid or expired session token" });
        return;
    }
    req.owner = payload;
    next();
}
const loginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 10;
const WINDOW_MS = 15 * 60 * 1000;
export function checkLoginRateLimit(ip) {
    const now = Date.now();
    // Prune expired entries to keep memory bounded
    for (const [key, value] of loginAttempts.entries()) {
        if (now > value.resetAt) {
            loginAttempts.delete(key);
        }
    }
    const entry = loginAttempts.get(ip);
    if (!entry || now > entry.resetAt) {
        loginAttempts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
        return { allowed: true };
    }
    if (entry.count >= MAX_LOGIN_ATTEMPTS) {
        return {
            allowed: false,
            retryAfterSec: Math.ceil((entry.resetAt - now) / 1000),
        };
    }
    entry.count += 1;
    return { allowed: true };
}
export function clearLoginRateLimit(ip) {
    loginAttempts.delete(ip);
}
