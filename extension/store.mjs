import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const defaults = Object.freeze({
    enabled: false, model: "", mode: "", reasoningEffort: "", contextTier: "",
});

export function validateConfig(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some((key) => !Object.hasOwn(defaults, key)) ||
        Object.keys(defaults).some((key) => !Object.hasOwn(value, key))) {
        throw new Error("Configuration must contain exactly enabled, model, mode, reasoningEffort, contextTier.");
    }
    if (typeof value.enabled !== "boolean") throw new Error("enabled must be a boolean.");
    for (const key of ["model", "mode", "reasoningEffort", "contextTier"]) {
        if (typeof value[key] !== "string" || value[key] !== value[key].trim() ||
            value[key].length > 160 || /[\u0000-\u001f\u007f]/u.test(value[key])) {
            throw new Error(`${key} must be a trimmed string of at most 160 characters.`);
        }
    }
    if (!["", "interactive", "plan", "autopilot"].includes(value.mode)) throw new Error("Invalid mode.");
    if (!["", "default", "long_context"].includes(value.contextTier)) throw new Error("Invalid contextTier.");
    return { ...value };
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
            validateConfig(config);
            if (typeof expectedRevision !== "string") throw new Error("A fresh configuration revision is required.");
            return withLock(path, async () => {
                const current = await this.read();
                if (current.revision !== expectedRevision) {
                    throw new Error("Configuration changed in another panel. Reload before saving.");
                }
                await writeJson(path, config);
                return this.read();
            });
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
