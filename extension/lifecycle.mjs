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

export function startupEvent(event) {
    return lifecycleEvent(event) || event.type === "session.model_change";
}

function checkResult(result, kind) {
    if (result.confirmation || result.deferImplementation ||
        (result.status && !["success", "applied", "changed", "unchanged", "completed"].includes(result.status)) ||
        result.modeApplied === false || result.persistenceError) {
        throw new Error(`${kind} requires host attention: ${JSON.stringify(result)}`);
    }
}

export async function applyConfig(session, config, { modelOnly = false, shouldApplyModel = () => true } = {}) {
    if (!config.enabled) return { status: "disabled" };
    const result = {};
    if (!modelOnly && config.mode) {
        result.mode = await session.rpc.mode.set({ mode: config.mode });
        checkResult(result.mode, "Mode");
        if (await session.rpc.mode.get() !== config.mode) throw new Error("Mode did not match the requested value.");
    }
    if (config.model || config.reasoningEffort || config.contextTier) {
        if (!shouldApplyModel()) return { ...result, status: "skipped_manual_model" };
        // requireAvailable reads the session's cached catalogue; a fresh session
        // has none until list() resolves using this session's auth context.
        await session.rpc.model.list();
        if (!shouldApplyModel()) return { ...result, status: "skipped_manual_model" };
        const current = await session.rpc.model.getCurrent();
        if (!shouldApplyModel()) return { ...result, status: "skipped_manual_model" };
        const modelId = config.model || current.modelId;
        if (!modelId) return { ...result, status: "waiting_for_model" };
        if (current.modelId === modelId &&
            (!config.reasoningEffort || current.reasoningEffort === config.reasoningEffort) &&
            (!config.contextTier || current.contextTier === config.contextTier)) {
            return { ...result, status: "unchanged" };
        }
        result.model = await session.rpc.model.switchTo({
            modelId,
            ...(!config.model && current.providerId ? { providerId: current.providerId } : {}),
            ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
            ...(config.contextTier ? { contextTier: config.contextTier } :
                current.contextTier ? { contextTier: current.contextTier } : {}),
            requireAvailable: true,
            runCompactionPreflight: true,
        });
        if (result.model.deferred) {
            return { status: "queued", ...result };
        }
        checkResult(result.model, "Model");
        const actual = await session.rpc.model.getCurrent();
        if (actual.modelId !== modelId ||
            (config.reasoningEffort && actual.reasoningEffort !== config.reasoningEffort) ||
            (config.contextTier && actual.contextTier !== config.contextTier)) {
            throw new Error(`Model settings were not applied as requested: ${JSON.stringify(actual)}`);
        }
    }
    return { status: "applied", ...result };
}

export function createLifecycle({ session, store, receiptPath, report }) {
    let queue = Promise.resolve();
    let active;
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
                    await report({ status: "already_attempted", eventId: event.id, source: event.type });
                    return;
                }
            } else if (!await claimLifecycle(receiptPath, event.id, event.type)) {
                await report({ status: "already_attempted", eventId: event.id, source: event.type });
                return;
            }
            if (lifecycle !== active || lifecycle.manualModel) {
                await report({ status: "skipped_manual_model", eventId: event.id, source: event.type });
                return;
            }
            const { config: currentConfig } = await store.read();
            const config = lifecycle.config;
            // Saving does not arm a previously disabled lifecycle. Disabling,
            // however, stops delayed work immediately.
            if (!config.enabled || !currentConfig.enabled) {
                await report({ status: "disabled", eventId: event.id, source: event.type });
                return;
            }
            const result = await applyConfig(session, config, {
                modelOnly: !boundary,
                shouldApplyModel: () => lifecycle === active && !lifecycle.manualModel,
            });
            await report({ eventId: event.id, source: event.type, ...result });
        }).catch(async (error) => {
            await report({ status: "error", error: error.message, eventId: event.id, source: event.type });
        });
        return queue;
    };
    const apply = (event) => {
        if (lifecycleEvent(event)) {
            if (active?.id !== event.id) active = { id: event.id, manualModel: false };
            return enqueue(event, active);
        }
        // Observe manual changes synchronously, including while catalogue/RPC
        // work is awaiting. Own SDK echoes must not arm a reapplication loop.
        if (active && manualModelEvent(event)) active.manualModel = true;
        if (active && startupModelEvent(event)) return enqueue(event, active);
        return queue;
    };
    apply.initialize = (events) => {
        const index = events.findLastIndex(lifecycleEvent);
        if (index < 0) throw new Error("No startup/resume event is exposed by this runtime; no settings changed.");
        const segment = events.slice(index);
        active = { id: segment[0].id, manualModel: segment.some(manualModelEvent) };
        enqueue(segment[0], active);
        // Coalesce history: never replay an early default before a later manual
        // choice, or issue one switch per historical managed-settings update.
        const latestModel = segment.findLast(startupModelEvent);
        return latestModel ? enqueue(latestModel, active) : queue;
    };
    return apply;
}
