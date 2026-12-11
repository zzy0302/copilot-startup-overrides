import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const defaults = Object.freeze({
    enabled: false,
    applyOnStart: true,
    applyOnResume: false,
    model: "",
    autoTier: "",
    fusionTier: "",
    mode: "",
    reasoningEffort: "",
    contextTier: "",
    overrideModels: Object.freeze([]),
    unmatchedModelBehavior: "protect",
    enableLogging: false,
    receiptRetentionDays: 14,
    language: "auto",
});

const coreConfigKeys = ["enabled", "model", "mode", "reasoningEffort", "contextTier"];
const controlCharPattern = /[\u0000-\u001f\u007f]/u;

export function validateConfig(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some((key) => !Object.hasOwn(defaults, key)) ||
        coreConfigKeys.some((key) => !Object.hasOwn(value, key))) {
        throw new Error("Configuration contains invalid or missing required keys.");
    }
    const merged = {
        ...defaults,
        ...value,
        overrideModels: Object.hasOwn(value, "overrideModels") ? value.overrideModels : [],
    };
    for (const key of ["enabled", "applyOnStart", "applyOnResume", "enableLogging"]) {
        if (typeof merged[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
    }
    for (const key of ["model", "mode", "reasoningEffort", "contextTier"]) {
        if (typeof merged[key] !== "string" || merged[key] !== merged[key].trim() ||
            merged[key].length > 160 || controlCharPattern.test(merged[key])) {
            throw new Error(`${key} must be a trimmed string of at most 160 characters.`);
        }
    }
    if (typeof merged.autoTier !== "string" || merged.autoTier.length > 160 ||
        /\s/u.test(merged.autoTier) || controlCharPattern.test(merged.autoTier)) {
        throw new Error("autoTier must be a string without whitespace or control characters (max 160 chars).");
    }
    if (!["", "standard", "high", "max"].includes(merged.fusionTier)) {
        throw new Error("Invalid fusionTier.");
    }
    if (merged.autoTier && merged.fusionTier) {
        throw new Error("autoTier and fusionTier cannot both be set.");
    }
    if (merged.model === "fusion" && merged.autoTier) {
        throw new Error("autoTier cannot be set when model is fusion.");
    }
    if (!["", "interactive", "plan", "autopilot"].includes(merged.mode)) throw new Error("Invalid mode.");
    if (!["", "default", "long_context"].includes(merged.contextTier)) throw new Error("Invalid contextTier.");
    if (!["protect", "override"].includes(merged.unmatchedModelBehavior)) {
        throw new Error("Invalid unmatchedModelBehavior.");
    }
    if (!["auto", "en", "zh"].includes(merged.language)) {
        throw new Error("Invalid language.");
    }
    if (typeof merged.receiptRetentionDays !== "number" || !Number.isInteger(merged.receiptRetentionDays) ||
        merged.receiptRetentionDays < 1 || merged.receiptRetentionDays > 365) {
        throw new Error("receiptRetentionDays must be an integer between 1 and 365.");
    }
    if (!Array.isArray(merged.overrideModels)) {
        throw new Error("overrideModels must be an array of model IDs.");
    }
    const dedupedModels = [];
    const seenModels = new Set();
    for (const item of merged.overrideModels) {
        if (typeof item !== "string" || controlCharPattern.test(item)) {
            throw new Error("Each overrideModels entry must be a string without control characters.");
        }
        const trimmed = item.trim();
        if (!trimmed || trimmed.length > 160) {
            throw new Error("Each overrideModels entry must be non-empty and at most 160 characters.");
        }
        if (!seenModels.has(trimmed)) {
            seenModels.add(trimmed);
            dedupedModels.push(trimmed);
        }
    }
    if (dedupedModels.length > 100) {
        throw new Error("overrideModels supports at most 100 unique entries.");
    }
    return { ...merged, overrideModels: dedupedModels };
}

export function revision(text) {
    return createHash("sha256").update(text).digest("hex");
}

export async function readJson(path, fallback) {
    try {
        const text = await readFile(path, "utf8");
        return { value: JSON.parse(text), revision: revision(text) };
    } catch (error) {
        if (error.code === "ENOENT") return { value: structuredClone(fallback), revision: "missing" };
        throw error;
    }
}

// Exclusive lock files also serialize independent extension processes. Never break
// another process's lock on a timer: a busy or crashed writer needs an explicit error.
export async function withLock(path, action) {
    await mkdir(dirname(path), { recursive: true });
    const lockPath = `${path}.lock`;
    let handle;
    for (let attempt = 0; attempt < 100; attempt++) {
        try {
            handle = await open(lockPath, "wx", 0o600);
            break;
        } catch (error) {
            if (error.code !== "EEXIST") throw error;
            if (attempt === 99) throw new Error(`Storage is locked: ${lockPath}. Close writers before removing a stale lock.`);
            await delay(20);
        }
    }
    try {
        return await action();
    } finally {
        await handle.close();
        await rm(lockPath);
    }
}

export async function writeJson(path, value) {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
        const handle = await open(temp, "wx", 0o600);
        try {
            await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rename(temp, path);
    } finally {
        await rm(temp, { force: true });
    }
}

export function configStore(path) {
    return {
        async read() {
            const result = await readJson(path, defaults);
            return { config: validateConfig(result.value), revision: result.revision };
        },
        async save(config, expectedRevision) {
            const normalized = validateConfig(config);
            if (typeof expectedRevision !== "string") throw new Error("A fresh configuration revision is required.");
            return withLock(path, async () => {
                const current = await this.read();
                if (current.revision !== expectedRevision) {
                    throw new Error("Configuration changed in another panel. Reload before saving.");
                }
                await writeJson(path, normalized);
                return this.read();
            });
        },
        async saveLanguage(language, expectedRevision) {
            if (!["auto", "en", "zh"].includes(language)) throw new Error("Invalid language.");
            if (typeof expectedRevision !== "string") throw new Error("A fresh configuration revision is required.");
            return withLock(path, async () => {
                const current = await this.read();
                if (current.revision !== expectedRevision) {
                    throw new Error("Configuration changed in another panel. Reload before saving.");
                }
                if (current.config.language === language) return current;
                await writeJson(path, { ...current.config, language });
                return this.read();
            });
        },
    };
}

export function modelsCacheStore(path) {
    return {
        async read() {
            try {
                const text = await readFile(path, "utf8");
                const value = JSON.parse(text);
                if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.list)) {
                    return null;
                }
                return {
                    cachedAt: typeof value.cachedAt === "string" ? value.cachedAt : "",
                    list: value.list,
                    ...(value.auto !== undefined ? { auto: value.auto } : {}),
                    ...(value.selectionPolicy !== undefined ? { selectionPolicy: value.selectionPolicy } : {}),
                };
            } catch {
                return null;
            }
        },
        async write(payload) {
            const entry = {
                cachedAt: new Date().toISOString(),
                list: payload.list,
                ...(payload.auto !== undefined ? { auto: payload.auto } : {}),
                ...(payload.selectionPolicy !== undefined ? { selectionPolicy: payload.selectionPolicy } : {}),
            };
            await withLock(path, async () => {
                await writeJson(path, entry);
            });
            return entry;
        },
    };
}

export async function claimLifecycle(path, eventId, source, details = {}) {
    return withLock(path, async () => {
        const { value } = await readJson(path, { attempts: {} });
        if (Object.hasOwn(value.attempts, eventId)) return false;
        value.attempts[eventId] = { ...details, source, status: "claimed", at: new Date().toISOString() };
        // Claim before any RPC. A crash may skip an application, never reapply over
        // a user's manual selection when the extension is reloaded.
        await writeJson(path, value);
        return true;
    });
}

export async function cleanupExpiredReceipts(receiptsDir, {
    retentionDays = defaults.receiptRetentionDays,
    excludeFile,
    now = Date.now(),
} = {}) {
    let entries;
    try {
        entries = await readdir(receiptsDir, { withFileTypes: true });
    } catch (error) {
        if (error.code === "ENOENT") return { scanned: 0, removed: 0 };
        throw error;
    }
    const jsonCutoff = retentionDays * 86_400_000;
    const tmpCutoff = 3_600_000;
    let scanned = 0;
    let removed = 0;
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const { name } = entry;
        if (name === excludeFile || name.endsWith(".lock")) continue;
        const isJson = name.endsWith(".json");
        const isTmp = name.endsWith(".tmp");
        if (!isJson && !isTmp) continue;
        scanned++;
        const filePath = join(receiptsDir, name);
        let stats;
        try {
            stats = await stat(filePath);
        } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
        }
        const maxAge = isJson ? jsonCutoff : tmpCutoff;
        if (now - stats.mtimeMs > maxAge) {
            try {
                await rm(filePath);
                removed++;
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
            }
        }
    }
    return { scanned, removed };
}
