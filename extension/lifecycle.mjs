import { claimLifecycle } from "./store.mjs";

export function lifecycleEvent(event) {
    return event.type === "session.start" || event.type === "session.resume";
}

function checkResult(result, kind) {
    if (result.confirmation || result.deferImplementation ||
        (result.status && !["success", "applied", "changed", "unchanged", "completed"].includes(result.status)) ||
        result.modeApplied === false || result.persistenceError) {
        throw new Error(`${kind} requires host attention: ${JSON.stringify(result)}`);
    }
}

export async function applyConfig(session, config) {
    if (!config.enabled) return { status: "disabled" };
    const result = {};
    if (config.mode) {
        result.mode = await session.rpc.mode.set({ mode: config.mode });
        checkResult(result.mode, "Mode");
        if (await session.rpc.mode.get() !== config.mode) throw new Error("Mode did not match the requested value.");
    }
    if (config.model || config.reasoningEffort || config.contextTier) {
        const current = await session.rpc.model.getCurrent();
        const modelId = config.model || current.modelId;
        if (!modelId) throw new Error("Runtime has no selected model; choose an explicit model.");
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
    return (event) => {
        if (!lifecycleEvent(event)) return queue;
        queue = queue.then(async () => {
            if (typeof event.id !== "string" || !event.id) throw new Error("Lifecycle event has no stable ID.");
            if (!await claimLifecycle(receiptPath, event.id, event.type)) {
                await report({ status: "already_attempted", eventId: event.id, source: event.type });
                return;
            }
            const { config } = await store.read();
            const result = await applyConfig(session, config);
            await report({ eventId: event.id, source: event.type, ...result });
        }).catch(async (error) => {
            await report({ status: "error", error: error.message, eventId: event.id, source: event.type });
        });
        return queue;
    };
}
