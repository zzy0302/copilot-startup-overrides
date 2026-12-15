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
    return Boolean(
        config.model ||
        config.autoTier ||
        config.fusionTier ||
        config.reasoningEffort ||
        config.contextTier,
    );
}

const defaultFusionTierMap = Object.freeze({
    standard: "balance",
    high: "hydrafusion",
    max: "hydrafusion-max",
});

function resolveFusionAutoTierId(fusionTier, catalog) {
    const tiers = catalog?.auto?.tiers;
    if (Array.isArray(tiers)) {
        const matched = tiers.find((t) => t && t.fusionTier === fusionTier && typeof t.id === "string");
        if (matched) return matched.id;
    }
    return defaultFusionTierMap[fusionTier] || "";
}

function modelMatches(snapshot, targetModel) {
    if (targetModel === "fusion") {
        return snapshot.modelId === "fusion" || snapshot.modelId === "auto";
    }
    return snapshot.modelId === targetModel;
}

function tierMatches(snapshot, config, catalog) {
    if (config.autoTier) {
        return snapshot.autoTier === config.autoTier ||
            snapshot.pendingAutoTier === config.autoTier ||
            snapshot.activatingAutoTier === config.autoTier;
    }
    if (config.fusionTier) {
        if (snapshot.fusionTier === config.fusionTier || snapshot.pendingFusionTier === config.fusionTier) {
            return true;
        }
        const mapped = resolveFusionAutoTierId(config.fusionTier, catalog);
        return Boolean(mapped && (
            snapshot.autoTier === mapped ||
            snapshot.pendingAutoTier === mapped ||
            snapshot.activatingAutoTier === mapped
        ));
    }
    return true;
}

function extractEventModel(event) {
    const value = event?.data?.selectedModel || event?.data?.newModel || "";
    return typeof value === "string" ? value : "";
}

function isFusionTier(tierId, catalog) {
    if (!tierId || typeof tierId !== "string") return false;
    const tiers = catalog?.auto?.tiers;
    if (Array.isArray(tiers)) {
        const entry = tiers.find((t) => t && t.id === tierId);
        if (entry) return Boolean(entry.fusionTier || entry.type === "fusion");
    }
    return tierId === "hydrafusion" || tierId === "hydrafusion-max";
}

function sourceModelMatchesOverride(overrideModels, sourceModel, { event, current, catalog } = {}) {
    if (overrideModels.includes(sourceModel)) return true;
    if (!overrideModels.includes("fusion")) return false;
    if (sourceModel === "hydrafusion" || sourceModel === "hydrafusion-max") return true;
    const tiers = catalog?.auto?.tiers;
    if (Array.isArray(tiers) && tiers.some((t) => t && t.id === sourceModel && t.type === "fusion")) {
        return true;
    }
    if (sourceModel === "auto") {
        if (event?.data?.fusionTier || current?.fusionTier || current?.pendingFusionTier) return true;
        const candidateTiers = [
            event?.data?.autoTier,
            current?.autoTier,
            current?.pendingAutoTier,
            current?.activatingAutoTier,
        ];
        if (candidateTiers.some((tierId) => isFusionTier(tierId, catalog))) return true;
    }
    return false;
}

function evaluateModelProtection({
    config,
    event,
    currentModelId,
    current = null,
    catalog = null,
    isDelayedStartupModel,
    lifecycleProtected,
}) {
    if (lifecycleProtected) {
        return { allowed: false, sourceModel: extractEventModel(event) || currentModelId || "", markProtected: false };
    }
    const sourceModel = extractEventModel(event) || (typeof currentModelId === "string" ? currentModelId : "");
    if (!sourceModel) return { allowed: true, sourceModel: "" };
    if (sourceModelMatchesOverride(config.overrideModels, sourceModel, { event, current, catalog })) {
        return { allowed: true, sourceModel };
    }
    if (config.unmatchedModelBehavior === "override") return { allowed: true, sourceModel };
    if (isDelayedStartupModel && config.overrideModels.length === 0) return { allowed: true, sourceModel };
    return { allowed: false, sourceModel, markProtected: !isDelayedStartupModel };
}

function checkResult(result, kind) {
    if (result.confirmation || result.deferImplementation ||
        (result.status && !["success", "applied", "changed", "unchanged", "completed"].includes(result.status)) ||
        result.modeApplied === false || result.persistenceError) {
        throw new Error(`${kind} requires host attention: ${JSON.stringify(result)}`);
    }
}

function checkTierResult(result) {
    if (!result || (result.status && !["unchanged", "pending", "applied", "changed", "success", "completed"].includes(result.status))) {
        throw new Error(`Auto tier requires host attention: ${JSON.stringify(result)}`);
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

async function applyModel(session, config, {
    shouldApplyModel = () => true,
    protectModel = false,
    event = null,
    isDelayedStartupModel = false,
    lifecycleProtected = false,
    onProtectedModel = () => {},
} = {}) {
    if (!shouldApplyModel()) return { status: "skipped_manual_model" };
    const eventSourceModel = extractEventModel(event);
    const needsRuntimeFusionCheck = eventSourceModel === "auto" &&
        config.overrideModels.includes("fusion") &&
        !config.overrideModels.includes("auto");
    if (protectModel) {
        if (lifecycleProtected) {
            return { status: "skipped_protected_model", sourceModel: eventSourceModel };
        }
        if (eventSourceModel && !needsRuntimeFusionCheck) {
            const check = evaluateModelProtection({
                config, event, currentModelId: "", isDelayedStartupModel, lifecycleProtected: false,
            });
            if (!check.allowed) {
                if (check.markProtected) onProtectedModel();
                return { status: "skipped_protected_model", sourceModel: check.sourceModel };
            }
        }
    }
    // requireAvailable reads the session's cached catalogue; a fresh session
    // has none until list() resolves using this session's auth context.
    const catalog = await session.rpc.model.list();
    if (!shouldApplyModel()) return { status: "skipped_manual_model" };
    const current = await session.rpc.model.getCurrent();
    if (!shouldApplyModel()) return { status: "skipped_manual_model" };
    if (protectModel && (!eventSourceModel || needsRuntimeFusionCheck)) {
        const check = evaluateModelProtection({
            config,
            event,
            currentModelId: current.modelId || "",
            current,
            catalog,
            isDelayedStartupModel,
            lifecycleProtected: false,
        });
        if (!check.allowed) {
            if (check.markProtected) onProtectedModel();
            return { status: "skipped_protected_model", sourceModel: check.sourceModel };
        }
    }

    const hasTierConfig = Boolean(config.autoTier || config.fusionTier);
    const isVirtualTarget = config.model === "auto" || config.model === "fusion";
    if (isVirtualTarget) {
        const targetModel = config.model;
        const sameModel = modelMatches(current, targetModel);
        if (sameModel &&
            tierMatches(current, config, catalog) &&
            (!config.reasoningEffort || current.reasoningEffort === config.reasoningEffort) &&
            (!config.contextTier || current.contextTier === config.contextTier)) {
            return { status: "unchanged" };
        }
        const model = await session.rpc.model.switchTo({
            modelId: targetModel,
            ...(targetModel === "auto"
                ? (config.fusionTier ? { fusionTier: config.fusionTier } : config.autoTier ? { autoTier: config.autoTier } : {})
                : (config.fusionTier ? { fusionTier: config.fusionTier } : {})),
            ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
            ...(config.contextTier ? { contextTier: config.contextTier } :
                sameModel && current.contextTier ? { contextTier: current.contextTier } : {}),
            requireAvailable: true,
            runCompactionPreflight: true,
        });
        if (model.deferred) return { status: "queued", model };
        checkResult(model, "Model");
        const actual = await session.rpc.model.getCurrent();
        if (!modelMatches(actual, targetModel) ||
            !tierMatches(actual, config, catalog) ||
            (config.reasoningEffort && actual.reasoningEffort !== config.reasoningEffort) ||
            (config.contextTier && actual.contextTier !== config.contextTier)) {
            throw new Error(`Model settings were not applied as requested: ${JSON.stringify(actual)}`);
        }
        return { status: "applied", model };
    }

    let modelResult;
    let modelSwitched = false;
    let waitingForModel = false;
    if (config.model || config.reasoningEffort || config.contextTier) {
        const modelId = config.model || current.modelId;
        if (!modelId) {
            waitingForModel = true;
        } else {
            const sameModel = current.modelId === modelId;
            if (!sameModel ||
                (config.reasoningEffort && current.reasoningEffort !== config.reasoningEffort) ||
                (config.contextTier && current.contextTier !== config.contextTier)) {
                modelResult = await session.rpc.model.switchTo({
                    modelId,
                    ...(!config.model && current.providerId ? { providerId: current.providerId } : {}),
                    ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
                    ...(config.contextTier ? { contextTier: config.contextTier } :
                        sameModel && current.contextTier ? { contextTier: current.contextTier } : {}),
                    requireAvailable: true,
                    runCompactionPreflight: true,
                });
                if (modelResult.deferred) return { status: "queued", model: modelResult };
                checkResult(modelResult, "Model");
                const actual = await session.rpc.model.getCurrent();
                if (actual.modelId !== modelId ||
                    (config.reasoningEffort && actual.reasoningEffort !== config.reasoningEffort) ||
                    (config.contextTier && actual.contextTier !== config.contextTier)) {
                    throw new Error(`Model settings were not applied as requested: ${JSON.stringify(actual)}`);
                }
                modelSwitched = true;
            }
        }
    }

    let tierResult;
    let tierChanged = false;
    if (hasTierConfig) {
        if (!shouldApplyModel()) return { status: "skipped_manual_model", ...(modelResult ? { model: modelResult } : {}) };
        const latest = modelSwitched ? await session.rpc.model.getCurrent() : current;
        if (!tierMatches(latest, config, catalog)) {
            if (config.fusionTier && typeof session.rpc.model.switchFusionTier === "function") {
                tierResult = await session.rpc.model.switchFusionTier({ fusionTier: config.fusionTier });
                checkTierResult(tierResult);
                tierChanged = tierResult.status !== "unchanged";
            } else if (config.autoTier && typeof session.rpc.model.switchAutoTier === "function") {
                tierResult = await session.rpc.model.switchAutoTier({ autoTier: config.autoTier });
                checkTierResult(tierResult);
                tierChanged = tierResult.status !== "unchanged";
            }
        }
    }

    if (waitingForModel) {
        return { status: "waiting_for_model", ...(tierResult ? { tier: tierResult } : {}) };
    }
    if (modelSwitched) {
        return { status: "applied", model: modelResult, ...(tierResult ? { tier: tierResult } : {}) };
    }
    if (tierChanged) {
        return { status: tierResult.status === "pending" ? "pending" : "applied", tier: tierResult };
    }
    return { status: "unchanged", ...(tierResult ? { tier: tierResult } : {}) };
}

export async function applyConfig(session, config, {
    modelOnly = false,
    deferMode = false,
    expectedMode,
    shouldApplyMode = () => true,
    shouldApplyModel = () => true,
    protectModel = false,
    event = null,
    isDelayedStartupModel = false,
    lifecycleProtected = false,
    onProtectedModel = () => {},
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
        const modelResult = await applyModel(session, config, {
            shouldApplyModel,
            protectModel,
            event,
            isDelayedStartupModel,
            lifecycleProtected,
            onProtectedModel,
        });
        if (modelResult.model) result.model = modelResult.model;
        if (modelResult.tier) result.tier = modelResult.tier;
        if (modelResult.status === "skipped_protected_model") {
            const extra = modelResult.sourceModel ? { sourceModel: modelResult.sourceModel } : {};
            if (modeStatus === "applied") {
                return { status: "applied", ...result, modelStatus: "skipped_protected_model", ...extra };
            }
            return {
                status: "skipped_protected_model",
                ...result,
                ...(modeStatus === "pending_first_prompt" ? { modePending: true } : {}),
                ...extra,
            };
        }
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

function boundarySkipStatus(type, config, currentConfig) {
    if (type === "session.start" && (!config.applyOnStart || !currentConfig.applyOnStart)) {
        return "skipped_start_disabled";
    }
    if (type === "session.resume" && (!config.applyOnResume || !currentConfig.applyOnResume)) {
        return "skipped_resume_disabled";
    }
    return null;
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
                if (lifecycle.type === "session.start" && !lifecycle.config.applyOnStart) {
                    lifecycle.deferMode = false;
                }
                if (!claimed) {
                    const eventModel = extractEventModel(event);
                    const ambiguousFusionAuto = eventModel === "auto" &&
                        lifecycle.config.overrideModels.includes("fusion") &&
                        !lifecycle.config.overrideModels.includes("auto") &&
                        !event.data?.autoTier && !event.data?.fusionTier;
                    if (eventModel && hasModelOverride(lifecycle.config) && !ambiguousFusionAuto) {
                        const check = evaluateModelProtection({
                            config: lifecycle.config,
                            event,
                            currentModelId: "",
                            isDelayedStartupModel: false,
                            lifecycleProtected: false,
                        });
                        if (!check.allowed && check.markProtected) lifecycle.protectedModel = true;
                    }
                    await safeReport({ status: "already_attempted", eventId: event.id, source: event.type });
                    return;
                }
            } else if (!await claimLifecycle(receiptPath, event.id, event.type)) {
                await safeReport({ status: "already_attempted", eventId: event.id, source: event.type });
                return;
            }
            if (lifecycle !== active) return;
            const { config: currentConfig } = await store.read();
            const config = lifecycle.config;
            // Saving does not arm a previously disabled lifecycle. Disabling,
            // however, stops delayed work immediately.
            if (!config.enabled || !currentConfig.enabled) {
                lifecycle.deferMode = false;
                await safeReport({ status: "disabled", eventId: event.id, source: event.type });
                return;
            }
            const skipStatus = boundarySkipStatus(lifecycle.type, config, currentConfig);
            if (skipStatus) {
                lifecycle.deferMode = false;
                await safeReport({ status: skipStatus, eventId: event.id, source: event.type });
                return;
            }
            if (!boundary && lifecycle.manualModel) {
                await safeReport({ status: "skipped_manual_model", eventId: event.id, source: event.type });
                return;
            }
            const result = await applyConfig(session, config, {
                modelOnly: !boundary,
                deferMode: boundary && lifecycle.deferMode,
                expectedMode: boundary && event.type === "session.start" ? "interactive" : undefined,
                shouldApplyMode: () => lifecycle === active && !lifecycle.manualMode,
                shouldApplyModel: () => lifecycle === active && !lifecycle.manualModel,
                protectModel: true,
                event,
                isDelayedStartupModel: !boundary,
                lifecycleProtected: lifecycle.protectedModel,
                onProtectedModel: () => { lifecycle.protectedModel = true; },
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
                    protectedModel: false,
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
            protectedModel: false,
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
            const skipStatus = boundarySkipStatus(lifecycle.type, config, currentConfig);
            if (skipStatus) {
                await safeReport({ status: skipStatus, eventId: receiptKey, source: "onUserPromptSubmitted" });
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
            if (modeResult.mode.modelChanged && hasModelOverride(config) &&
                lifecycle === active && !lifecycle.manualModel && !lifecycle.protectedModel) {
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
