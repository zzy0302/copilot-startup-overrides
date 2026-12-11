import { joinSession, createCanvas } from "@microsoft/copilot-sdk/extension";
import { homedir } from "node:os";
import { join } from "node:path";
import { cleanupExpiredReceipts, configStore, defaults, modelsCacheStore } from "./store.mjs";
import { applyConfig, createLifecycle, startupEvent } from "./lifecycle.mjs";
import { startServer } from "./server.mjs";

const artifacts = join(process.env.COPILOT_HOME || join(homedir(), ".copilot"),
    "extensions", "startup-overrides", "artifacts");
const receiptsDir = join(artifacts, "receipts");
const store = configStore(join(artifacts, "config.json"));
const modelsCache = modelsCacheStore(join(artifacts, "models-cache.json"));
const servers = new Map();
let session;
let lastAttempt = { status: "initializing" };
let loggingEnabled = false;

async function logIfEnabled(message, level = "info") {
    let enabled = loggingEnabled;
    try {
        enabled = (await store.read()).config.enableLogging;
        loggingEnabled = enabled;
    } catch {
        // Keep last known flag if config is temporarily unreadable.
    }
    if (!enabled) return;
    try {
        await session?.log(message, { level });
    } catch {
        // Never block caller on logging failures.
    }
}

function detectSystemLocale() {
    const envLocale = process.env.COPILOT_LOCALE || process.env.GITHUB_LOCALE ||
        process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || process.env.LANGUAGE;
    if (envLocale && typeof envLocale === "string") {
        const cleaned = envLocale.split(":")[0].split(".")[0].replace(/_/g, "-").trim();
        if (cleaned && cleaned.toUpperCase() !== "C" && cleaned.toUpperCase() !== "POSIX") return cleaned;
    }
    try {
        return Intl.DateTimeFormat().resolvedOptions().locale || "en";
    } catch {
        return "en";
    }
}

function triggerCleanup(retentionDays) {
    void cleanupExpiredReceipts(receiptsDir, {
        retentionDays,
        excludeFile: session ? `${session.sessionId}.json` : undefined,
    }).catch(() => {});
}

const api = {
    async state() {
        const [settings, model, mode] = await Promise.all([
            store.read(), session.rpc.model.getCurrent(), session.rpc.mode.get(),
        ]);
        loggingEnabled = settings.config.enableLogging;
        return { ...settings, locale: detectSystemLocale(), current: { model, mode }, lastAttempt };
    },
    async save(config, revision) {
        const saved = await store.save(config, revision);
        loggingEnabled = saved.config.enableLogging;
        triggerCleanup(saved.config.receiptRetentionDays);
        return saved;
    },
    async setLanguage(language, revision) {
        return store.saveLanguage(language, revision);
    },
    async models({ refresh = false } = {}) {
        if (!refresh) {
            const cached = await modelsCache.read();
            if (cached) return { ...cached, fromCache: true };
        }
        let catalog;
        if (refresh) {
            try {
                catalog = await session.rpc.model.list({ skipCache: true });
            } catch {
                catalog = await session.rpc.model.list();
            }
        } else {
            catalog = await session.rpc.model.list();
        }
        let selectionPolicy;
        try {
            if (typeof session.rpc.model.getSelectionPolicy === "function") {
                selectionPolicy = await session.rpc.model.getSelectionPolicy();
            }
        } catch {
            // Best-effort: older hosts may not expose getSelectionPolicy.
        }
        const payload = {
            ...(catalog || {}),
            ...(selectionPolicy ? { selectionPolicy } : {}),
        };
        if (Array.isArray(payload.list)) {
            const written = await modelsCache.write(payload);
            return { ...payload, cachedAt: written.cachedAt, fromCache: false };
        }
        return { ...payload, fromCache: false };
    },
    async apply() {
        const { config } = await store.read();
        loggingEnabled = config.enableLogging;
        lastAttempt = { source: "manual", ...await applyConfig(session, config) };
        return api.state();
    },
};

const canvas = createCanvas({
    id: "startup-overrides",
    displayName: "Startup Overrides",
    description: "Configure one-shot startup and resume overrides for model, mode, reasoning effort, and context tier.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    actions: [
        { name: "status", description: "Read persisted configuration, current live model/mode, and last apply result.", handler: () => api.state() },
        {
            name: "save", description: "Save configuration for future session starts and resumes without modifying the current session.",
            inputSchema: {
                type: "object", required: ["config", "revision"], additionalProperties: false,
                properties: { config: { type: "object" }, revision: { type: "string" } },
            },
            handler: ({ input }) => api.save(input.config, input.revision),
        },
        {
            name: "models",
            description: "List available models for the current session (reads local cache by default; pass refresh: true to force refresh).",
            inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: { refresh: { type: "boolean" } },
            },
            handler: ({ input } = {}) => api.models({ refresh: Boolean(input?.refresh) }),
        },
        {
            name: "apply_once", description: "Apply the saved configuration once to the current session when explicitly requested by the user.",
            handler: () => api.apply(),
        },
    ],
    open: async ({ instanceId }) => {
        let entry = servers.get(instanceId);
        if (!entry) {
            entry = await startServer(api);
            servers.set(instanceId, entry);
        }
        return { title: "Startup Overrides", url: entry.url };
    },
    onClose: async ({ instanceId }) => {
        const entry = servers.get(instanceId);
        if (entry) {
            servers.delete(instanceId);
            await new Promise((resolve) => entry.server.close(resolve));
        }
    },
});

let resolveInit;
const initReady = new Promise((resolve) => { resolveInit = resolve; });
let apply;

session = await joinSession({
    canvases: { definitions: [canvas] },
    hooks: {
        handlers: {
            onUserPromptSubmitted: async () => {
                try {
                    await initReady;
                    if (apply) await apply.onUserPromptSubmitted();
                } catch (error) {
                    lastAttempt = { status: "error", source: "onUserPromptSubmitted", error: error.message };
                    await logIfEnabled(`Startup overrides: ${error.message}`, "error");
                }
                return undefined;
            },
        },
    },
});

try {
    const initialSettings = await store.read();
    loggingEnabled = initialSettings.config.enableLogging;
    triggerCleanup(initialSettings.config.receiptRetentionDays);
} catch {
    triggerCleanup(defaults.receiptRetentionDays);
}

apply = createLifecycle({
    session, store, receiptPath: join(receiptsDir, `${session.sessionId}.json`),
    report: async (result) => {
        lastAttempt = result;
        if (result.status !== "disabled") {
            await logIfEnabled(`Startup overrides: ${JSON.stringify(result)}`, result.status === "error" ? "error" : "info");
        }
    },
});

// Listen before reading history so a resume or external change arriving during
// initialization is not missed. joinSession suppresses its own synthetic resume event.
let initialized = false;
const pendingEvents = [];
session.on((event) => {
    if (!startupEvent(event)) return;
    if (!initialized) pendingEvents.push(event);
    else void apply(event);
});
try {
    const events = await session.getEvents();
    const eventIds = new Set(events.map((event) => event.id));
    const initialization = apply.initialize([
        ...events, ...pendingEvents.filter((event) => !eventIds.has(event.id)),
    ]);
    initialized = true;
    resolveInit();
    await initialization;
} catch (error) {
    initialized = true;
    resolveInit();
    lastAttempt = { status: "error", error: error.message };
    await logIfEnabled(`Startup overrides: ${error.message}`, "error");
}
