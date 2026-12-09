import { claimLifecycle, readJson, validateConfig } from "./store.mjs";

export function lifecycleEvent(event) {
    return event.type === "session.start" || event.type === "session.resume";
}

function startupModelEvent(event) {
    return event.type === "session.model_change" &&
        ["startup", "managed_settings"].includes(event.data?.source);
}

function manualModelEvent(event) {
    return event.type === "session.model_change" &&
        !["startup", "managed_settings", "sdk", "plan_mode", "automatic", "repo_settings"].includes(event.data?.source);
}

function modeChangedEvent(event) {
    return event.type === "session.mode_changed";
}

function promptEvent(event) {
    return event.type === "user.message" ||
        (event.type === "hook.start" && event.data?.hookType === "userPromptSubmitted");
}

export function startupEvent(event) {
    return lifecycleEvent(event) ||
        event.type === "session.model_change" ||
        modeChangedEvent(event) ||
        event.type === "user.message";
}

function hasModelOverride(config) {
    return Boolean(config.model || config.reasoningEffort || config.contextTier);
}

function checkResult(result, kind) {
    if (result.confirmation || result.deferImplementation ||
        (result.status && !["success", "applied", "changed", "unchanged", "completed"].includes(result.status)) ||
        result.modeApplied === false || result.persistenceError) {
        throw new Error(`${kind} requires host attention: ${JSON.stringify(result)}`);
    }
}

async function applyMode(session, config, { expectedMode } = {}) {
    const currentMode = await session.rpc.mode.get();
    if (currentMode === config.mode) return { status: "unchanged" };
    const mode = await session.rpc.mode.set({
        mode: config.mode,
        ...(expectedMode ? { expectedMode } : {}),
    });
    if (expectedMode && mode.modeApplied === false) {
        return { status: "skipped_manual_mode", mode };
    }
    checkResult(mode, "Mode");
    if (await session.rpc.mode.get() !== config.mode) throw new Error("Mode did not match the requested value.");
    return { status: "applied", mode };
}

async function applyModel(session, config, { shouldApplyModel = () => true } = {}) {
    if (!shouldApplyModel()) return { status: "skipped_manual_model" };
    // requireAvailable reads the session's cached catalogue; a fresh session
    // has none until list() resolves using this session's auth context.
    await session.rpc.model.list();
    if (!shouldApplyModel()) return { status: "skipped_manual_model" };
    const current = await session.rpc.model.getCurrent();
    if (!shouldApplyModel()) return { status: "skipped_manual_model" };
    const modelId = config.model || current.modelId;
    if (!modelId) return { status: "waiting_for_model" };
    if (current.modelId === modelId &&
        (!config.reasoningEffort || current.reasoningEffort === config.reasoningEffort) &&
        (!config.contextTier || current.contextTier === config.contextTier)) {
        return { status: "unchanged" };
    }
    const model = await session.rpc.model.switchTo({
        modelId,
        ...(!config.model && current.providerId ? { providerId: current.providerId } : {}),
        ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
        ...(config.contextTier ? { contextTier: config.contextTier } :
            current.contextTier ? { contextTier: current.contextTier } : {}),
        requireAvailable: true,
        runCompactionPreflight: true,
    });
    if (model.deferred) {
        return { status: "queued", model };
    }
    checkResult(model, "Model");
    const actual = await session.rpc.model.getCurrent();
    if (actual.modelId !== modelId ||
        (config.reasoningEffort && actual.reasoningEffort !== config.reasoningEffort) ||
        (config.contextTier && actual.contextTier !== config.contextTier)) {
        throw new Error(`Model settings were not applied as requested: ${JSON.stringify(actual)}`);
    }
    return { status: "applied", model };
}

export async function applyConfig(session, config, {
    modelOnly = false,
    deferMode = false,
    expectedMode,
    shouldApplyMode = () => true,
    shouldApplyModel = () => true,
} = {}) {
    if (!config.enabled) return { status: "disabled" };
    const result = {};
    let modeStatus;
    if (!modelOnly && config.mode) {
        if (deferMode) {
            modeStatus = "pending_first_prompt";
        } else if (!shouldApplyMode()) {
            modeStatus = "skipped_manual_mode";
        } else {
            const modeResult = await applyMode(session, config, { expectedMode });
            modeStatus = modeResult.status;
            if (modeResult.mode) result.mode = modeResult.mode;
        }
    }
    if (hasModelOverride(config)) {
        const modelResult = await applyModel(session, config, { shouldApplyModel });
        if (modelResult.model) result.model = modelResult.model;
        const status = (modelResult.status === "unchanged" || modelResult.status === "skipped_manual_model") &&
            modeStatus === "applied"
            ? "applied"
            : modelResult.status;
        return {
            status,
            ...result,
            ...(modeStatus === "pending_first_prompt" ? { modePending: true } : {}),
        };
    }
    if (modeStatus) return { status: modeStatus, ...result };
    return { status: "applied", ...result };
}

export function createLifecycle({ session, store, receiptPath, report }) {
    let queue = Promise.resolve();
    let active;
    const safeReport = async (payload) => {
        try {
            await report(payload);
        } catch {
            // Keep the serialized lifecycle queue alive even if reporting fails.
        }
    };
    const enqueue = (event, lifecycle) => {
        queue = queue.then(async () => {
            if (typeof event.id !== "string" || !event.id) throw new Error("Lifecycle event has no stable ID.");
            if (lifecycle !== active) return;
            const boundary = lifecycleEvent(event);
            if (boundary) {
                const { config } = await store.read();
                const claimed = await claimLifecycle(receiptPath, event.id, event.type, { config });
                const { value } = await readJson(receiptPath, { attempts: {} });
                lifecycle.config = validateConfig(value.attempts[event.id].config || config);
                if (!claimed) {
                    await safeReport({ status: "already_attempted", eventId: event.id, source: event.type });
                    return;
                }
            } else if (!await claimLifecycle(receiptPath, event.id, event.type)) {
                await safeReport({ status: "already_attempted", eventId: event.id, source: event.type });
                return;
            }
            if (lifecycle !== active) return;
            if (!boundary && lifecycle.manualModel) {
                await safeReport({ status: "skipped_manual_model", eventId: event.id, source: event.type });
                return;
            }
            const { config: currentConfig } = await store.read();
            const config = lifecycle.config;
            // Saving does not arm a previously disabled lifecycle. Disabling,
            // however, stops delayed work immediately.
            if (!config.enabled || !currentConfig.enabled) {
                await safeReport({ status: "disabled", eventId: event.id, source: event.type });
                return;
            }
            const result = await applyConfig(session, config, {
                modelOnly: !boundary,
                deferMode: boundary && lifecycle.deferMode,
                expectedMode: boundary && event.type === "session.start" ? "interactive" : undefined,
                shouldApplyMode: () => lifecycle === active && !lifecycle.manualMode,
                shouldApplyModel: () => lifecycle === active && !lifecycle.manualModel,
            });
            await safeReport({ eventId: event.id, source: event.type, ...result });
        }).catch(async (error) => {
            await safeReport({ status: "error", error: error.message, eventId: event.id, source: event.type });
        });
        return queue;
    };
    const apply = (event) => {
        if (lifecycleEvent(event)) {
            if (active?.id !== event.id) {
                active = {
                    id: event.id,
                    type: event.type,
                    deferMode: event.type === "session.start",
                    manualModel: false,
                    manualMode: false,
                };
            }
            return enqueue(event, active);
        }
        // Observe manual changes synchronously, including while catalogue/RPC
        // work is awaiting. Own SDK echoes must not arm a reapplication loop.
        if (active && manualModelEvent(event)) active.manualModel = true;
        if (active && modeChangedEvent(event)) active.manualMode = true;
        if (active && startupModelEvent(event)) return enqueue(event, active);
        return queue;
    };
    apply.initialize = (events) => {
        const index = events.findLastIndex(lifecycleEvent);
        if (index < 0) throw new Error("No startup/resume event is exposed by this runtime; no settings changed.");
        const segment = events.slice(index);
        const boundary = segment[0];
        const hasPrompt = segment.some(promptEvent);
        active = {
            id: boundary.id,
            type: boundary.type,
            deferMode: boundary.type === "session.start" && !hasPrompt,
            manualModel: segment.some(manualModelEvent),
            manualMode: segment.some(modeChangedEvent),
        };
        enqueue(boundary, active);
        // Coalesce history: never replay an early default before a later manual
        // choice, or issue one switch per historical managed-settings update.
        const latestModel = segment.findLast(startupModelEvent);
        return latestModel ? enqueue(latestModel, active) : queue;
    };
    apply.onUserPromptSubmitted = () => {
        const lifecycle = active;
        if (!lifecycle || !lifecycle.deferMode) return queue;
        lifecycle.deferMode = false;
        const receiptKey = `${lifecycle.id}:mode`;
        queue = queue.then(async () => {
            if (lifecycle !== active) return;
            if (!await claimLifecycle(receiptPath, receiptKey, "onUserPromptSubmitted")) {
                await safeReport({ status: "already_attempted", eventId: receiptKey, source: "onUserPromptSubmitted" });
                return;
            }
            const { config: currentConfig } = await store.read();
            const config = lifecycle.config;
            if (!config?.enabled || !currentConfig.enabled) {
                await safeReport({ status: "disabled", eventId: receiptKey, source: "onUserPromptSubmitted" });
                return;
            }
            if (!config.mode) return;
            if (lifecycle !== active || lifecycle.manualMode) {
                await safeReport({ status: "skipped_manual_mode", eventId: receiptKey, source: "onUserPromptSubmitted" });
                return;
            }
            const modeResult = await applyMode(session, config, { expectedMode: "interactive" });
            if (modeResult.status !== "applied") {
                await safeReport({ eventId: receiptKey, source: "onUserPromptSubmitted", ...modeResult });
                return;
            }
            let result = modeResult;
            if (modeResult.mode.modelChanged && hasModelOverride(config) && lifecycle === active && !lifecycle.manualModel) {
                const modelResult = await applyModel(session, config, {
                    shouldApplyModel: () => lifecycle === active && !lifecycle.manualModel,
                });
                result = {
                    ...modelResult,
                    mode: modeResult.mode,
                    status: modelResult.status === "unchanged" ? "applied" : modelResult.status,
                };
            }
            await safeReport({ eventId: receiptKey, source: "onUserPromptSubmitted", ...result });
        }).catch(async (error) => {
            await safeReport({ status: "error", error: error.message, eventId: receiptKey, source: "onUserPromptSubmitted" });
        });
        return queue;
    };
    return apply;
}
