import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { runInNewContext } from "node:vm";
import { cleanupExpiredReceipts, configStore, defaults, modelsCacheStore, validateConfig, claimLifecycle } from "../com.github.copilot/extensions/startup-overrides/store.mjs";
import { applyConfig, createLifecycle } from "../com.github.copilot/extensions/startup-overrides/lifecycle.mjs";
import { startServer } from "../com.github.copilot/extensions/startup-overrides/server.mjs";
import { buildSingleFile } from "../scripts/build-single-file.mjs";

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), "startup-overrides-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return { dir, store: configStore(join(dir, "config.json")), receiptPath: join(dir, "receipt.json") };
}
function fakeSession() {
    const current = { modelId: "original", contextTier: "long_context", reasoningEffort: "medium" };
    const calls = [];
    const modelOrder = [];
    let mode = "interactive";
    return {
        current, calls, modelOrder,
        setModeDirect(next) { mode = next; },
        rpc: {
            mode: {
                get: async () => mode,
                set: async (input) => {
                    calls.push(input);
                    if (input.expectedMode && mode !== input.expectedMode) {
                        return { status: "unchanged", modelChanged: false, modeApplied: false };
                    }
                    mode = input.mode;
                    return { status: "changed", modelChanged: false, modeApplied: true };
                },
            },
            model: {
                list: async () => { modelOrder.push("list"); return { list: [] }; },
                getCurrent: async () => { modelOrder.push("getCurrent"); return { ...current }; },
                switchTo: async (input) => {
                    modelOrder.push("switchTo");
                    calls.push(input);
                    Object.assign(current, input);
                    return { status: "success", modelId: input.modelId };
                },
            },
        },
    };
}
const enabled = (extra = {}) => ({ ...defaults, enabled: true, ...extra });
const enabledAll = (extra = {}) => ({ ...defaults, enabled: true, applyOnStart: true, applyOnResume: true, unmatchedModelBehavior: "override", ...extra });
const modelEvent = (id, source, extra = {}) => ({ id, type: "session.model_change", data: { source, ...extra } });
const modeEvent = (id, previousMode, newMode) => ({ id, type: "session.mode_changed", data: { previousMode, newMode } });
const promptHookEvent = (id) => ({ id, type: "hook.start", data: { hookType: "userPromptSubmitted", hookInvocationId: id } });

test("fresh sessions warm their catalogue before requireAvailable model switches", async () => {
    const session = fakeSession();
    delete session.current.modelId;
    let ready = false;
    session.rpc.model.list = async () => { ready = true; session.modelOrder.push("list"); return { list: [] }; };
    const switchTo = session.rpc.model.switchTo;
    session.rpc.model.switchTo = async (input) => {
        assert.equal(ready, true, "requireAvailable would otherwise cancel a fresh-session switch");
        return switchTo(input);
    };
    await applyConfig(session, enabled({ model: "gemini-4-neon", reasoningEffort: "high" }));
    assert.deepEqual(session.modelOrder, ["list", "getCurrent", "switchTo", "getCurrent"]);
});

for (const source of ["startup", "managed_settings"]) {
    test(`delayed ${source} model resolution is overridden once without touching mode`, async (t) => {
        const { store, receiptPath } = await fixture(t);
        await store.save(enabled({ model: "target", mode: "autopilot", reasoningEffort: "high", contextTier: "default" }), "missing");
        const session = fakeSession();
        delete session.current.modelId;
        const reports = [];
        const make = () => createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
        const apply = make();
        const start = { type: "session.start", id: "start" };
        await apply(start);
        Object.assign(session.current, { modelId: "company-default", reasoningEffort: "medium", contextTier: "long_context" });
        await session.rpc.mode.set({ mode: "interactive" });
        const callsBefore = session.calls.length;
        const event = modelEvent("late-model", source, { newModel: "company-default" });
        await apply(event);
        assert.equal(session.current.modelId, "target");
        assert.equal(session.current.reasoningEffort, "high");
        assert.equal(session.current.contextTier, "default");
        assert.equal(await session.rpc.mode.get(), "interactive");
        assert.equal(session.calls.length, callsBefore + 1);
        assert.equal(session.calls.at(-1).mode, undefined);
        await apply(event);
        assert.equal(session.calls.length, callsBefore + 1);
        assert.equal(reports.at(-1).status, "already_attempted");
        await make().initialize([start, event]);
        assert.equal(session.calls.length, callsBefore + 1, "provider reload must not replay claimed model events");
    });
}

test("effort-only startup with no selected model waits for resolution; deferred mode applies on first prompt", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ mode: "plan", reasoningEffort: "high" }), "missing");
    const session = fakeSession();
    delete session.current.modelId;
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply({ type: "session.start", id: "start" });
    assert.equal(reports.at(-1).status, "waiting_for_model");
    assert.equal(reports.at(-1).modePending, true);
    assert.equal(await session.rpc.mode.get(), "interactive");
    assert.equal(session.calls.length, 0);
    Object.assign(session.current, { modelId: "resolved", providerId: "copilot" });
    await apply(modelEvent("resolution", "startup"));
    assert.equal(session.current.modelId, "resolved");
    assert.equal(session.current.reasoningEffort, "high");
    assert.equal(session.calls.at(-1).providerId, "copilot");
    assert.equal(session.calls.filter((call) => call.mode).length, 0);
    await apply.onUserPromptSubmitted();
    assert.equal(await session.rpc.mode.get(), "plan");
    assert.deepEqual(session.calls.filter((call) => call.mode), [{ mode: "plan", expectedMode: "interactive" }]);
});

test("fresh session.start defers mode to first onUserPromptSubmitted, claims once, and never reapplies on turn 2+", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ model: "gemini-4-neon", mode: "autopilot", reasoningEffort: "high" }), "missing");
    const session = fakeSession();
    delete session.current.modelId;
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply.initialize([{ type: "session.start", id: "start-1" }]);
    assert.equal(session.current.modelId, "gemini-4-neon");
    assert.equal(session.current.reasoningEffort, "high");
    assert.equal(await session.rpc.mode.get(), "interactive");
    assert.equal(session.calls.filter((call) => call.mode).length, 0);
    await apply.onUserPromptSubmitted();
    assert.equal(await session.rpc.mode.get(), "autopilot");
    assert.deepEqual(session.calls.filter((call) => call.mode), [{ mode: "autopilot", expectedMode: "interactive" }]);
    assert.equal(reports.at(-1).eventId, "start-1:mode");
    assert.equal(reports.at(-1).status, "applied");
    session.setModeDirect("interactive");
    await apply.onUserPromptSubmitted();
    assert.equal(await session.rpc.mode.get(), "interactive");
    assert.equal(session.calls.filter((call) => call.mode).length, 1);
});

test("mode-only fresh session.start reports pending_first_prompt before applying on first prompt", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ mode: "autopilot" }), "missing");
    const session = fakeSession();
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply.initialize([{ type: "session.start", id: "start-mode-only" }]);
    assert.equal(reports.at(-1).status, "pending_first_prompt");
    assert.equal(session.calls.length, 0);
    await apply.onUserPromptSubmitted();
    assert.equal(await session.rpc.mode.get(), "autopilot");
    assert.equal(reports.at(-1).status, "applied");
});

test("external mode change or failed expectedMode precondition skips deferred mode cleanly", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ mode: "autopilot" }), "missing");
    const session = fakeSession();
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply.initialize([{ type: "session.start", id: "start-external" }]);
    session.setModeDirect("plan");
    await apply(modeEvent("ext-mode", "interactive", "plan"));
    await apply.onUserPromptSubmitted();
    assert.equal(await session.rpc.mode.get(), "plan");
    assert.equal(session.calls.length, 0);
    assert.equal(reports.at(-1).status, "skipped_manual_mode");

    const { store: store2, receiptPath: receiptPath2 } = await fixture(t);
    await store2.save(enabled({ mode: "autopilot" }), "missing");
    const session2 = fakeSession();
    session2.setModeDirect("plan");
    const reports2 = [];
    const apply2 = createLifecycle({ session: session2, store: store2, receiptPath: receiptPath2, report: async (r) => reports2.push(r) });
    await apply2.initialize([{ type: "session.start", id: "start-precond" }]);
    await apply2.onUserPromptSubmitted();
    assert.equal(await session2.rpc.mode.get(), "plan");
    assert.deepEqual(session2.calls, [{ mode: "autopilot", expectedMode: "interactive" }]);
    assert.equal(reports2.at(-1).status, "skipped_manual_mode");

    const { store: store3, receiptPath: receiptPath3 } = await fixture(t);
    await store3.save(enabled({ mode: "interactive" }), "missing");
    const session3 = fakeSession();
    const reports3 = [];
    const apply3 = createLifecycle({ session: session3, store: store3, receiptPath: receiptPath3, report: async (r) => reports3.push(r) });
    await apply3.initialize([{ type: "session.start", id: "start-same" }]);
    await apply3.onUserPromptSubmitted();
    assert.equal(session3.calls.length, 0);
    assert.equal(reports3.at(-1).status, "unchanged");
});

test("deferred mode switch that changes model restores configured model unless user chose model manually", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ model: "gemini-4-neon", mode: "plan", reasoningEffort: "high" }), "missing");
    const session = fakeSession();
    delete session.current.modelId;
    const baseSet = session.rpc.mode.set;
    session.rpc.mode.set = async (input) => {
        const res = await baseSet(input);
        if (res.modeApplied) {
            Object.assign(session.current, { modelId: "dedicated-plan-model", reasoningEffort: "medium" });
            return { ...res, modelChanged: true };
        }
        return res;
    };
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply.initialize([{ type: "session.start", id: "start-plan" }]);
    assert.equal(session.current.modelId, "gemini-4-neon");
    await apply.onUserPromptSubmitted();
    assert.equal(await session.rpc.mode.get(), "plan");
    assert.equal(session.current.modelId, "gemini-4-neon");
    assert.equal(session.current.reasoningEffort, "high");
    assert.equal(reports.at(-1).status, "applied");

    // If user manually picked a model during warmup, do not overwrite it after plan mode switch.
    const { store: store2, receiptPath: receiptPath2 } = await fixture(t);
    await store2.save(enabled({ model: "gemini-4-neon", mode: "plan" }), "missing");
    const session2 = fakeSession();
    delete session2.current.modelId;
    const baseSet2 = session2.rpc.mode.set;
    session2.rpc.mode.set = async (input) => {
        const res = await baseSet2(input);
        if (res.modeApplied) {
            Object.assign(session2.current, { modelId: "dedicated-plan-model" });
            return { ...res, modelChanged: true };
        }
        return res;
    };
    const apply2 = createLifecycle({ session: session2, store: store2, receiptPath: receiptPath2, report: async () => {} });
    await apply2.initialize([{ type: "session.start", id: "start-plan-manual" }]);
    session2.current.modelId = "manual-model";
    await apply2(modelEvent("manual-pick", "model_picker"));
    const switchCountBefore = session2.calls.filter((call) => call.modelId).length;
    await apply2.onUserPromptSubmitted();
    assert.equal(await session2.rpc.mode.get(), "plan");
    assert.equal(session2.calls.filter((call) => call.modelId).length, switchCountBefore);
});

test("warmup reload before first prompt keeps deferred mode pending until onUserPromptSubmitted", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ model: "target", mode: "autopilot" }), "missing");
    const session = fakeSession();
    delete session.current.modelId;
    const start = { type: "session.start", id: "start-warmup" };
    const first = createLifecycle({ session, store, receiptPath, report: async () => {} });
    await first.initialize([start]);
    assert.equal(session.current.modelId, "target");
    assert.equal(await session.rpc.mode.get(), "interactive");

    const second = createLifecycle({ session, store, receiptPath, report: async () => {} });
    await second.initialize([start]);
    assert.equal(await session.rpc.mode.get(), "interactive");
    assert.equal(session.calls.length, 1);
    await second.onUserPromptSubmitted();
    assert.equal(await session.rpc.mode.get(), "autopilot");
    assert.deepEqual(session.calls.filter((call) => call.mode), [{ mode: "autopilot", expectedMode: "interactive" }]);
});

test("in-conversation session.start applies immediately on first load and skips mode after reload", async (t) => {
    for (const prompt of [{ type: "user.message", id: "u1" }, promptHookEvent("h1")]) {
        const { store, receiptPath } = await fixture(t);
        await store.save(enabledAll({ model: "target", mode: "autopilot" }), "missing");
        const session = fakeSession();
        const start = { type: "session.start", id: "start-active" };
        const first = createLifecycle({ session, store, receiptPath, report: async () => {} });
        await first.initialize([start, prompt]);
        assert.equal(await session.rpc.mode.get(), "autopilot");
        assert.equal(session.current.modelId, "target");
        assert.deepEqual(session.calls.filter((call) => call.mode), [{ mode: "autopilot", expectedMode: "interactive" }]);
        session.setModeDirect("interactive");
        await first.onUserPromptSubmitted();
        assert.equal(await session.rpc.mode.get(), "interactive");

        // Mid-conversation reload where session.start already had a receipt never reapplies mode.
        const second = createLifecycle({ session, store, receiptPath, report: async () => {} });
        await second.initialize([start, prompt]);
        await second.onUserPromptSubmitted();
        assert.equal(await session.rpc.mode.get(), "interactive");
        assert.equal(session.calls.filter((call) => call.mode).length, 1);
    }

    // First load into an active session.start that already has session.mode_changed skips mode.
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "target", mode: "autopilot" }), "missing");
    const session = fakeSession();
    const apply = createLifecycle({ session, store, receiptPath, report: async () => {} });
    await apply.initialize([
        { type: "session.start", id: "start-changed" },
        { type: "user.message", id: "u1" },
        modeEvent("m1", "interactive", "plan"),
    ]);
    assert.equal(session.calls.filter((call) => call.mode).length, 0);
    assert.equal(session.current.modelId, "target");
});

test("session.resume applies mode immediately without expectedMode and respects resume-segment mode_changed", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "target", mode: "autopilot" }), "missing");
    const session = fakeSession();
    session.setModeDirect("plan");
    const apply = createLifecycle({ session, store, receiptPath, report: async () => {} });
    await apply.initialize([
        { type: "session.start", id: "old-start" },
        modeEvent("old-mode", "interactive", "plan"),
        { type: "session.resume", id: "resume-1" },
    ]);
    assert.equal(await session.rpc.mode.get(), "autopilot");
    assert.deepEqual(session.calls.filter((call) => call.mode), [{ mode: "autopilot" }]);
    assert.equal(session.current.modelId, "target");

    const { store: store2, receiptPath: receiptPath2 } = await fixture(t);
    await store2.save(enabledAll({ model: "target", mode: "autopilot" }), "missing");
    const session2 = fakeSession();
    session2.setModeDirect("plan");
    const apply2 = createLifecycle({ session: session2, store: store2, receiptPath: receiptPath2, report: async () => {} });
    await apply2.initialize([
        { type: "session.resume", id: "resume-2" },
        modeEvent("resume-mode", "interactive", "plan"),
    ]);
    assert.equal(await session2.rpc.mode.get(), "plan");
    assert.equal(session2.calls.filter((call) => call.mode).length, 0);
    assert.equal(session2.current.modelId, "target");
});

test("onUserPromptSubmitted hook catches RPC errors, claims once, and never rejects", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ mode: "autopilot" }), "missing");
    const session = fakeSession();
    let calls = 0;
    session.rpc.mode.set = async () => { calls++; throw new Error("Mode RPC failed"); };
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply.initialize([{ type: "session.start", id: "start-err" }]);
    await assert.doesNotReject(() => apply.onUserPromptSubmitted());
    assert.equal(reports.at(-1).status, "error");
    assert.match(reports.at(-1).error, /Mode RPC failed/);
    await apply.onUserPromptSubmitted();
    assert.equal(calls, 1);
});

test("matching startup/managed settings do not issue redundant switches", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "original", reasoningEffort: "medium" }), "missing");
    const session = fakeSession();
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply({ type: "session.start", id: "start" });
    await apply(modelEvent("resolution", "startup"));
    await apply(modelEvent("managed", "managed_settings"));
    assert.equal(session.calls.length, 0);
    assert.equal(reports.at(-1).status, "unchanged");
});

test("manual sources stop later startup overrides for this lifecycle, including across replay", async (t) => {
    for (const source of ["model_picker", "model_command", "settings_command", "config_command", "changeboarding_shortcut", "auto_tier_recommendation", "future_user_source"]) {
        const { store, receiptPath } = await fixture(t);
        await store.save(enabledAll({ model: "target", mode: "autopilot" }), "missing");
        const session = fakeSession();
        const make = () => createLifecycle({ session, store, receiptPath, report: async () => {} });
        const apply = make();
        const start = { type: "session.start", id: "start" };
        const startup = modelEvent("early-startup", "startup");
        const manual = modelEvent("manual", source);
        const managed = modelEvent("later-managed", "managed_settings");
        await apply(start);
        Object.assign(session.current, { modelId: "manual-model" });
        await apply(manual);
        await apply(managed);
        assert.equal(session.current.modelId, "manual-model", source);
        const callCount = session.calls.length;
        await make().initialize([start, startup, manual, managed]);
        assert.equal(session.calls.length, callCount, `history replay after ${source}`);
        // A genuine new resume starts a new override lifecycle.
        await apply({ type: "session.resume", id: "new-resume" });
        assert.equal(session.current.modelId, "target");
    }
});

test("first installation replay never overrides a historical manual model or mode selection", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "target", mode: "autopilot" }), "missing");
    const session = fakeSession();
    session.current.modelId = "manual";
    const apply = createLifecycle({ session, store, receiptPath, report: async () => {} });
    await apply.initialize([
        { type: "session.start", id: "old-start" },
        modelEvent("old-default", "startup"),
        modelEvent("manual", "model_picker"),
        modelEvent("managed", "managed_settings"),
    ]);
    assert.equal(session.calls.length, 0);
    assert.equal(session.current.modelId, "manual");
    assert.equal(await session.rpc.mode.get(), "interactive");
});

test("history coalesces startup defaults and scopes manual choices to the latest lifecycle", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "target", mode: "plan" }), "missing");
    const session = fakeSession();
    const apply = createLifecycle({ session, store, receiptPath, report: async () => {} });
    await apply.initialize([
        { type: "session.start", id: "old-start" },
        modelEvent("old-manual", "model_picker"),
        { type: "session.resume", id: "resume" },
        modelEvent("first-default", "startup"),
        modelEvent("second-default", "managed_settings"),
    ]);
    assert.equal(session.current.modelId, "target");
    assert.equal(session.calls.filter((call) => call.modelId).length, 1);
    const { attempts } = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.deepEqual(Object.keys(attempts), ["resume", "second-default"]);
});

test("manual selection observed during catalogue warmup cancels the pending override", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "target" }), "missing");
    const session = fakeSession();
    let releaseList;
    let listStarted;
    const started = new Promise((resolve) => listStarted = resolve);
    session.rpc.model.list = () => {
        listStarted();
        return new Promise((resolve) => releaseList = resolve);
    };
    const apply = createLifecycle({ session, store, receiptPath, report: async () => {} });
    const applying = apply({ type: "session.start", id: "start" });
    await started;
    session.current.modelId = "manual";
    const observing = apply(modelEvent("manual", "model_picker"));
    releaseList({ list: [] });
    await Promise.all([applying, observing]);
    assert.equal(session.calls.length, 0);
    assert.equal(session.current.modelId, "manual");
});

test("own SDK echoes are ignored; delayed work retains the lifecycle configuration snapshot", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "target" }), "missing");
    const session = fakeSession();
    const make = () => createLifecycle({ session, store, receiptPath, report: async () => {} });
    const apply = make();
    const start = { type: "session.start", id: "start" };
    await apply(start);
    await apply(modelEvent("own", "sdk"));
    const saved = await store.read();
    await store.save(enabledAll({ model: "next-start" }), saved.revision);
    session.current.modelId = "company-default";
    await make().initialize([start, modelEvent("resolved", "startup")]);
    assert.equal(session.current.modelId, "target", "saving must not change the in-flight lifecycle target");
    await apply(modelEvent("own-again", "sdk"));
    assert.equal(session.calls.length, 2);
    const latest = await store.read();
    await store.save(defaults, latest.revision);
    session.current.modelId = "company-default";
    await apply(modelEvent("disabled", "managed_settings"));
    assert.equal(session.current.modelId, "company-default");
});

test("disabled defaults make no RPC calls; model and mode are independently optional; contextTier only preserved for same model", async () => {
    const session = fakeSession();
    assert.deepEqual(await applyConfig(session, defaults), { status: "disabled" });
    await applyConfig(session, enabled());
    assert.equal(session.calls.length, 0);
    await applyConfig(session, enabled({ mode: "plan" }));
    assert.deepEqual(session.calls, [{ mode: "plan" }]);
    await applyConfig(session, enabled({ reasoningEffort: "high" }));
    assert.equal(session.calls[1].modelId, "original");
    assert.equal(session.calls[1].contextTier, "long_context", "same model preserves current contextTier");
    await applyConfig(session, enabled({ model: "target" }));
    assert.equal(session.current.modelId, "target");
    assert.equal(session.calls[2].contextTier, undefined, "switching to a different model must not forward old contextTier");
    assert.equal(session.calls[2].runCompactionPreflight, true);
    assert.equal(session.calls[2].requireAvailable, true);
});

test("effort/context without a model use the current exact provider; mode precedes model", async () => {
    const session = fakeSession();
    session.current.providerId = "provider";
    await applyConfig(session, enabled({ mode: "autopilot", reasoningEffort: "high", contextTier: "default" }));
    assert.deepEqual(session.calls, [
        { mode: "autopilot" },
        { modelId: "original", providerId: "provider", reasoningEffort: "high", contextTier: "default", requireAvailable: true, runCompactionPreflight: true },
    ]);
});

test("startup/resume apply once across duplicate events and provider reload; manual changes remain", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "target", mode: "plan" }), "missing");
    const session = fakeSession();
    const reports = [];
    const make = () => createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    const start = { type: "session.start", id: "start" };
    const apply = make();
    await Promise.all([apply(start), apply(start)]);
    await apply.onUserPromptSubmitted();
    session.current.modelId = "manual";
    session.setModeDirect("interactive");
    await apply({ type: "user.message", id: "turn" });
    await make()(start);
    assert.equal(session.current.modelId, "manual");
    assert.equal(await session.rpc.mode.get(), "interactive");
    assert.equal(session.calls.length, 2);
    await make()({ type: "session.resume", id: "resume" });
    assert.equal(session.current.modelId, "target");
    assert.equal(await session.rpc.mode.get(), "plan");
    assert.equal(session.calls.length, 4);
    assert.equal(reports.at(-1).status, "applied");
});

test("saving only changes future lifecycles, including disabled startup receipts", async (t) => {
    const { store, receiptPath } = await fixture(t);
    const session = fakeSession();
    const apply = createLifecycle({ session, store, receiptPath, report: async () => {} });
    await apply({ type: "session.start", id: "start" });
    await store.save(enabledAll({ model: "target" }), "missing");
    await apply({ type: "session.start", id: "start" });
    assert.equal(session.calls.length, 0);
    await apply({ type: "session.resume", id: "resume" });
    assert.equal(session.calls.length, 1);
});

test("v1 config backward compatibility, v2 defaults, deduplication, and validation boundaries", async (t) => {
    const { dir, store } = await fixture(t);
    const v1 = { enabled: true, model: "gemini-4-neon", mode: "autopilot", reasoningEffort: "high", contextTier: "" };
    await writeFile(join(dir, "config.json"), `${JSON.stringify(v1, null, 2)}\n`);
    const loaded = await store.read();
    assert.deepEqual(loaded.config, {
        ...defaults,
        ...v1,
        overrideModels: [],
    });

    const normalized = validateConfig(enabled({
        overrideModels: [" gpt-6.1-sol ", "claude-sonnet-4.6", "gpt-6.1-sol"],
        unmatchedModelBehavior: "override",
        receiptRetentionDays: 30,
        enableLogging: true,
        applyOnStart: false,
        applyOnResume: true,
        model: "auto",
        autoTier: "efficiency",
    }));
    assert.deepEqual(normalized.overrideModels, ["gpt-6.1-sol", "claude-sonnet-4.6"]);

    const tooMany = Array.from({ length: 101 }, (_, i) => `model-${i}`);
    for (const config of [
        null, [], {},
        enabled({ enabled: "yes" }),
        enabled({ applyOnStart: 1 }),
        enabled({ applyOnResume: "no" }),
        enabled({ enableLogging: "true" }),
        enabled({ mode: "yolo" }),
        enabled({ contextTier: "huge" }),
        enabled({ model: " bad " }),
        enabled({ reasoningEffort: "\n" }),
        enabled({ autoTier: "has space" }),
        enabled({ fusionTier: "ultra" }),
        enabled({ autoTier: "efficiency", fusionTier: "high" }),
        enabled({ model: "fusion", autoTier: "efficiency" }),
        enabled({ unmatchedModelBehavior: "ignore" }),
        enabled({ language: "fr" }),
        enabled({ language: 123 }),
        enabled({ receiptRetentionDays: 0 }),
        enabled({ receiptRetentionDays: 366 }),
        enabled({ receiptRetentionDays: 1.5 }),
        enabled({ overrideModels: "gpt-6.1-sol" }),
        enabled({ overrideModels: ["  "] }),
        enabled({ overrideModels: ["bad\nmodel"] }),
        enabled({ overrideModels: tooMany }),
        { ...defaults, toString: "bad" },
        { ...defaults, extra: true },
    ]) {
        assert.throws(() => validateConfig(config), JSON.stringify(config));
    }

    assert.equal(loaded.config.language, "auto");
    const langSaved = await store.saveLanguage("en", loaded.revision);
    assert.equal(langSaved.config.language, "en");
    assert.equal(langSaved.config.model, "gemini-4-neon");
    await assert.rejects(store.saveLanguage("zh", loaded.revision), /changed in another panel/);
    await assert.rejects(store.saveLanguage("de", langSaved.revision), /Invalid language/);

    await writeFile(join(dir, "config.json"), "{bad");
    await assert.rejects(store.read(), SyntaxError);
    await assert.rejects(store.save(defaults, "missing"), SyntaxError);
    assert.equal(await readFile(join(dir, "config.json"), "utf8"), "{bad");
});

test("applyOnStart and applyOnResume switches gate their entire lifecycles while apply_once bypasses them", async (t) => {
    // applyOnStart: false skips session.start, deferred mode, and delayed model resolution
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ applyOnStart: false, applyOnResume: false, model: "target", mode: "autopilot" }), "missing");
    const session = fakeSession();
    delete session.current.modelId;
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply.initialize([{ type: "session.start", id: "start-off" }]);
    assert.equal(reports.at(-1).status, "skipped_start_disabled");
    await apply(modelEvent("late-startup", "startup", { newModel: "company-default" }));
    assert.equal(reports.at(-1).status, "skipped_start_disabled");
    await apply.onUserPromptSubmitted();
    assert.equal(session.calls.length, 0);
    assert.equal(await session.rpc.mode.get(), "interactive");

    // applyOnResume: false (default) skips session.resume and delayed model resolution
    await apply({ type: "session.resume", id: "resume-off" });
    assert.equal(reports.at(-1).status, "skipped_resume_disabled");
    await apply(modelEvent("late-resume-model", "managed_settings", { newModel: "company-default" }));
    assert.equal(reports.at(-1).status, "skipped_resume_disabled");
    assert.equal(session.calls.length, 0);

    // Manual applyConfig (used by apply_once) is unaffected by applyOnStart/applyOnResume
    const manualRes = await applyConfig(session, (await store.read()).config);
    assert.equal(manualRes.status, "applied");
    assert.equal(session.current.modelId, "target");
    assert.equal(await session.rpc.mode.get(), "autopilot");
});

test("explicit model protection respects overrideModels and unmatchedModelBehavior without blocking mode", async (t) => {
    // 1. Explicit selectedModel at session.start with protect + empty overrideModels -> protected, blocks delayed startup, keeps deferred mode
    const { store, receiptPath } = await fixture(t);
    await store.save(enabled({ model: "gemini-4-neon", mode: "plan", reasoningEffort: "high", unmatchedModelBehavior: "protect", overrideModels: [] }), "missing");
    const session = fakeSession();
    session.current.modelId = "claude-sonnet-4.6";
    const baseSet = session.rpc.mode.set;
    session.rpc.mode.set = async (input) => {
        const res = await baseSet(input);
        return { ...res, modelChanged: true };
    };
    const reports = [];
    const apply = createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    await apply.initialize([{ type: "session.start", id: "start-explicit", data: { selectedModel: "claude-sonnet-4.6" } }]);
    assert.equal(reports.at(-1).status, "skipped_protected_model");
    assert.equal(reports.at(-1).modePending, true);
    assert.equal(session.current.modelId, "claude-sonnet-4.6");
    assert.equal(session.calls.length, 0);
    await apply(modelEvent("late-default", "startup", { newModel: "gpt-6.1-sol" }));
    assert.equal(reports.at(-1).status, "skipped_protected_model");
    assert.equal(session.calls.length, 0);
    await apply.onUserPromptSubmitted();
    assert.equal(await session.rpc.mode.get(), "plan");
    assert.equal(session.calls.filter((c) => c.modelId).length, 0, "protected model must not be overwritten after plan mode modelChanged");

    // 2. Immediate mode on resume succeeds alongside modelStatus: skipped_protected_model
    const { store: store2, receiptPath: receiptPath2 } = await fixture(t);
    await store2.save(enabled({ applyOnResume: true, model: "gemini-4-neon", mode: "autopilot", overrideModels: ["gpt-6.1-sol"], unmatchedModelBehavior: "protect" }), "missing");
    const session2 = fakeSession();
    session2.current.modelId = "claude-opus-4";
    const reports2 = [];
    const apply2 = createLifecycle({ session: session2, store: store2, receiptPath: receiptPath2, report: async (r) => reports2.push(r) });
    await apply2.initialize([{ type: "session.resume", id: "resume-explicit", data: { selectedModel: "claude-opus-4" } }]);
    assert.equal(reports2.at(-1).status, "applied");
    assert.equal(reports2.at(-1).modelStatus, "skipped_protected_model");
    assert.equal(await session2.rpc.mode.get(), "autopilot");
    assert.equal(session2.current.modelId, "claude-opus-4");

    // 3. Matching overrideModels whitelist allows override; non-matching delayed event is protected when whitelist is non-empty
    const { store: store3, receiptPath: receiptPath3 } = await fixture(t);
    await store3.save(enabled({ model: "gemini-4-neon", overrideModels: ["gpt-6.1-sol"], unmatchedModelBehavior: "protect" }), "missing");
    const session3 = fakeSession();
    delete session3.current.modelId;
    const reports3 = [];
    const apply3 = createLifecycle({ session: session3, store: store3, receiptPath: receiptPath3, report: async (r) => reports3.push(r) });
    await apply3.initialize([{ type: "session.start", id: "start-wl" }]);
    assert.equal(session3.current.modelId, "gemini-4-neon");
    session3.current.modelId = "claude-opus-4";
    await apply3(modelEvent("late-other", "managed_settings", { newModel: "claude-opus-4" }));
    assert.equal(reports3.at(-1).status, "skipped_protected_model");
    assert.equal(session3.current.modelId, "claude-opus-4");
    session3.current.modelId = "gpt-6.1-sol";
    await apply3(modelEvent("late-wl", "startup", { newModel: "gpt-6.1-sol" }));
    assert.equal(reports3.at(-1).status, "applied");
    assert.equal(session3.current.modelId, "gemini-4-neon");

    // 4. unmatchedModelBehavior: "override" overrides explicit model at start
    const { store: store4, receiptPath: receiptPath4 } = await fixture(t);
    await store4.save(enabled({ model: "gemini-4-neon", unmatchedModelBehavior: "override" }), "missing");
    const session4 = fakeSession();
    session4.current.modelId = "claude-opus-4";
    const apply4 = createLifecycle({ session: session4, store: store4, receiptPath: receiptPath4, report: async () => {} });
    await apply4.initialize([{ type: "session.start", id: "start-force", data: { selectedModel: "claude-opus-4" } }]);
    assert.equal(session4.current.modelId, "gemini-4-neon");

    // 5. overrideModels supports virtual source models "auto" and "fusion" (including fusion backed by modelId: "auto")
    const fusionCatalog = {
        list: [],
        auto: {
            defaultTier: "balance",
            tiers: [
                { id: "efficiency", displayName: "Efficiency", type: "auto", status: { enabled: true } },
                { id: "balance", displayName: "Standard", type: "auto", fusionTier: "standard", status: { enabled: true } },
                { id: "hydrafusion", displayName: "High", type: "fusion", fusionTier: "high", status: { enabled: true } },
            ],
        },
    };
    const { store: storeAuto, receiptPath: receiptAuto } = await fixture(t);
    await storeAuto.save(enabled({ model: "gemini-4-neon", overrideModels: ["auto"], unmatchedModelBehavior: "protect" }), "missing");
    const sessionAuto = fakeSession();
    sessionAuto.current.modelId = "auto";
    const applyAuto = createLifecycle({ session: sessionAuto, store: storeAuto, receiptPath: receiptAuto, report: async () => {} });
    await applyAuto.initialize([{ type: "session.start", id: "start-auto", data: { selectedModel: "auto" } }]);
    assert.equal(sessionAuto.current.modelId, "gemini-4-neon");

    const { store: storeFusion, receiptPath: receiptFusion } = await fixture(t);
    await storeFusion.save(enabled({ model: "gemini-4-neon", overrideModels: ["fusion"], unmatchedModelBehavior: "protect" }), "missing");
    const sessionFusion = fakeSession();
    sessionFusion.rpc.model.list = async () => fusionCatalog;
    Object.assign(sessionFusion.current, { modelId: "auto", autoTier: "hydrafusion" });
    const applyFusion = createLifecycle({ session: sessionFusion, store: storeFusion, receiptPath: receiptFusion, report: async () => {} });
    await applyFusion.initialize([{ type: "session.start", id: "start-fusion-auto", data: { selectedModel: "auto" } }]);
    assert.equal(sessionFusion.current.modelId, "gemini-4-neon");

    const { store: storeFusionStd, receiptPath: receiptFusionStd } = await fixture(t);
    await storeFusionStd.save(enabled({ model: "gemini-4-neon", overrideModels: ["fusion"], unmatchedModelBehavior: "protect" }), "missing");
    const sessionFusionStd = fakeSession();
    sessionFusionStd.rpc.model.list = async () => fusionCatalog;
    Object.assign(sessionFusionStd.current, { modelId: "auto", autoTier: "balance" });
    const applyFusionStd = createLifecycle({ session: sessionFusionStd, store: storeFusionStd, receiptPath: receiptFusionStd, report: async () => {} });
    await applyFusionStd.initialize([{ type: "session.start", id: "start-fusion-std", data: { selectedModel: "auto" } }]);
    assert.equal(sessionFusionStd.current.modelId, "gemini-4-neon");

    const { store: storeFusionHydra, receiptPath: receiptFusionHydra } = await fixture(t);
    await storeFusionHydra.save(enabled({ model: "gemini-4-neon", overrideModels: ["fusion"], unmatchedModelBehavior: "protect" }), "missing");
    const sessionFusionHydra = fakeSession();
    sessionFusionHydra.current.modelId = "hydrafusion";
    const applyFusionHydra = createLifecycle({ session: sessionFusionHydra, store: storeFusionHydra, receiptPath: receiptFusionHydra, report: async () => {} });
    await applyFusionHydra.initialize([{ type: "session.start", id: "start-fusion-hydra", data: { selectedModel: "hydrafusion" } }]);
    assert.equal(sessionFusionHydra.current.modelId, "gemini-4-neon");

    const { store: storePlainAuto, receiptPath: receiptPlainAuto } = await fixture(t);
    await storePlainAuto.save(enabled({ model: "gemini-4-neon", overrideModels: ["fusion"], unmatchedModelBehavior: "protect" }), "missing");
    const sessionPlainAuto = fakeSession();
    sessionPlainAuto.rpc.model.list = async () => fusionCatalog;
    Object.assign(sessionPlainAuto.current, { modelId: "auto", autoTier: "efficiency" });
    const reportsPlainAuto = [];
    const applyPlainAuto = createLifecycle({ session: sessionPlainAuto, store: storePlainAuto, receiptPath: receiptPlainAuto, report: async (r) => reportsPlainAuto.push(r) });
    await applyPlainAuto.initialize([{ type: "session.start", id: "start-plain-auto", data: { selectedModel: "auto" } }]);
    assert.equal(reportsPlainAuto.at(-1).status, "skipped_protected_model");
    assert.equal(sessionPlainAuto.current.modelId, "auto");
});

test("auto and fusion tiers work via switchTo and standalone switchAutoTier/switchFusionTier with pendingAutoTier", async () => {
    const catalog = {
        list: [],
        auto: {
            defaultTier: "balance",
            tiers: [
                { id: "efficiency", displayName: "Efficiency", status: { enabled: true } },
                { id: "balance", displayName: "Standard", fusionTier: "standard", status: { enabled: true } },
                { id: "hydrafusion", displayName: "High", fusionTier: "high", status: { enabled: true } },
                { id: "hydrafusion-max", displayName: "Max", fusionTier: "max", status: { enabled: false } },
            ],
        },
    };

    // 1. model: "fusion" + fusionTier: "high" where runtime reports modelId: "auto" and pendingAutoTier: "hydrafusion"
    const session1 = fakeSession();
    session1.rpc.model.list = async () => catalog;
    session1.rpc.model.switchTo = async (input) => {
        session1.calls.push(input);
        Object.assign(session1.current, { modelId: "auto", pendingAutoTier: "hydrafusion" });
        return { status: "applied", modelId: "auto" };
    };
    const res1 = await applyConfig(session1, enabled({ model: "fusion", fusionTier: "high" }));
    assert.equal(res1.status, "applied");
    assert.equal(session1.calls[0].modelId, "fusion");
    assert.equal(session1.calls[0].fusionTier, "high");
    assert.equal(session1.calls[0].contextTier, undefined);

    // 2. model: "auto" + autoTier: "efficiency"
    const session2 = fakeSession();
    session2.rpc.model.list = async () => catalog;
    session2.rpc.model.switchTo = async (input) => {
        session2.calls.push(input);
        Object.assign(session2.current, { modelId: "auto", activatingAutoTier: "efficiency" });
        return { status: "applied", modelId: "auto" };
    };
    const res2 = await applyConfig(session2, enabled({ model: "auto", autoTier: "efficiency" }));
    assert.equal(res2.status, "applied");
    assert.equal(session2.calls[0].modelId, "auto");
    assert.equal(session2.calls[0].autoTier, "efficiency");

    // 3. Standalone fusionTier when model is empty calls switchFusionTier and accepts pending/unchanged
    const session3 = fakeSession();
    session3.rpc.model.list = async () => catalog;
    const tierCalls = [];
    session3.rpc.model.switchFusionTier = async (input) => {
        tierCalls.push(input);
        session3.current.pendingAutoTier = "hydrafusion";
        return { status: "pending", pendingAutoTier: "hydrafusion", pendingFusionTier: "high" };
    };
    const res3 = await applyConfig(session3, enabled({ fusionTier: "high" }));
    assert.equal(res3.status, "pending");
    assert.deepEqual(tierCalls, [{ fusionTier: "high" }]);
    const res3Repeat = await applyConfig(session3, enabled({ fusionTier: "high" }));
    assert.equal(res3Repeat.status, "unchanged");
    assert.equal(tierCalls.length, 1);

    // 4. Standalone autoTier with regular model calls switchAutoTier
    const session4 = fakeSession();
    session4.rpc.model.list = async () => catalog;
    const autoCalls = [];
    session4.rpc.model.switchAutoTier = async (input) => {
        autoCalls.push(input);
        return { status: "unchanged", effectiveAutoTier: input.autoTier };
    };
    const res4 = await applyConfig(session4, enabled({ model: "target", autoTier: "efficiency" }));
    assert.equal(res4.status, "applied");
    assert.deepEqual(autoCalls, [{ autoTier: "efficiency" }]);
});

test("cleanupExpiredReceipts removes expired json and stale tmp while keeping active, recent, and lock files", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "startup-overrides-clean-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const setAge = async (name, ageMs) => {
        const p = join(dir, name);
        await writeFile(p, "{}");
        const mtime = new Date(now - ageMs);
        await utimes(p, mtime, mtime);
        return p;
    };
    await setAge("expired.json", 15 * 86_400_000);
    await setAge("current.json", 30 * 86_400_000);
    await setAge("fresh.json", 2 * 86_400_000);
    await setAge("stale.json.123.tmp", 2 * 3_600_000);
    await setAge("recent.json.456.tmp", 10 * 60_000);
    await setAge("other.json.lock", 60 * 86_400_000);

    const summary = await cleanupExpiredReceipts(dir, { retentionDays: 14, excludeFile: "current.json", now });
    assert.deepEqual(summary, { scanned: 4, removed: 2 });

    await assert.rejects(readFile(join(dir, "expired.json")), { code: "ENOENT" });
    await assert.rejects(readFile(join(dir, "stale.json.123.tmp")), { code: "ENOENT" });
    await readFile(join(dir, "current.json"));
    await readFile(join(dir, "fresh.json"));
    await readFile(join(dir, "recent.json.456.tmp"));
    await readFile(join(dir, "other.json.lock"));

    assert.deepEqual(await cleanupExpiredReceipts(join(dir, "missing-dir"), { retentionDays: 14, now }), { scanned: 0, removed: 0 });
});

test("cross-process concurrent saves are atomic and reject stale revisions", async (t) => {
    const { dir, store } = await fixture(t);
    const moduleUrl = new URL("../com.github.copilot/extensions/startup-overrides/store.mjs", import.meta.url).href;
    const configPath = join(dir, "config.json");
    const code = `import {configStore,defaults} from ${JSON.stringify(moduleUrl)};
      try { await configStore(${JSON.stringify(configPath)}).save({...defaults,model:process.argv[1]}, "missing"); }
      catch(e) { if (!e.message.includes("changed in another panel")) throw e; process.exitCode=2; }`;
    const save = (model) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", code, model], { stdio: ["ignore", "ignore", "pipe"] });
        let error = "";
        child.stderr.on("data", (data) => error += data);
        child.once("error", reject);
        child.once("exit", (exitCode) => resolve({ exitCode, error }));
    });
    const results = await Promise.all([save("one"), save("two"), save("three")]);
    assert.deepEqual(results.map((r) => r.exitCode).sort(), [0, 2, 2], JSON.stringify(results));
    assert.ok(["one", "two", "three"].includes((await store.read()).config.model));
});

test("independent concurrent lifecycle claimants cannot both apply", async (t) => {
    const { receiptPath } = await fixture(t);
    const results = await Promise.all(Array.from({ length: 10 }, () => claimLifecycle(receiptPath, "one", "session.start")));
    assert.equal(results.filter(Boolean).length, 1);
});

test("denied RPC is reported once, not retried on reload", async (t) => {
    const { store, receiptPath } = await fixture(t);
    await store.save(enabledAll({ model: "target" }), "missing");
    const session = fakeSession();
    let calls = 0;
    session.rpc.model.switchTo = async () => { calls++; throw new Error("Permission denied"); };
    const reports = [];
    const make = () => createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    const event = { type: "session.start", id: "one" };
    await make()(event);
    assert.match(reports[0].error, /Permission denied/);
    await make()(event);
    assert.equal(calls, 1);
});

test("compaction, host handoff and unexpected state are not reported as success", async () => {
    const session = fakeSession();
    session.rpc.model.switchTo = async () => ({ status: "confirmation_required", confirmation: { currentTokens: 100 } });
    await assert.rejects(applyConfig(session, enabled({ model: "target" })), /host attention/);
    session.rpc.mode.set = async () => ({ status: "changed", deferImplementation: true });
    await assert.rejects(applyConfig(session, enabled({ mode: "autopilot" })), /host attention/);
    session.rpc.model.switchTo = async () => ({ status: "success" });
    await assert.rejects(applyConfig(session, enabled({ model: "target" })), /not applied/);
    session.rpc.model.switchTo = async () => ({ deferred: true, queueId: "queue" });
    assert.equal((await applyConfig(session, enabled({ model: "target" }))).status, "queued");
});

test("loopback UI supports authenticated save/read, GET /models?refresh=1, POST /models/refresh, and rejects cross-origin writes", async (t) => {
    const { store } = await fixture(t);
    const modelCalls = [];
    const entry = await startServer({
        state: () => store.read(), save: (c, r) => store.save(c, r),
        setLanguage: (lang, r) => store.saveLanguage(lang, r),
        models: async (opts = {}) => { modelCalls.push(opts); return { list: [], fromCache: !opts.refresh }; },
        apply: async () => ({ status: "disabled" }),
    });
    t.after(() => new Promise((resolve) => entry.server.close(resolve)));
    const url = new URL(entry.url);
    assert.equal(entry.server.address().address, "127.0.0.1");
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    assert.equal((await fetch(new URL("state", url))).status, 403);
    assert.equal((await fetch(new URL("state", url), { headers: { ...headers, Origin: "https://evil.example" } })).status, 403);
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(new URL("ui.js", url))).status, 200);
    assert.deepEqual(await (await fetch(new URL("models", url), { headers })).json(), { list: [], fromCache: true });
    assert.deepEqual(await (await fetch(new URL("models?refresh=1", url), { headers })).json(), { list: [], fromCache: false });
    assert.deepEqual(await (await fetch(new URL("models/refresh", url), { method: "POST", headers })).json(), { list: [], fromCache: false });
    assert.deepEqual(modelCalls, [{ refresh: false }, { refresh: true }, { refresh: true }]);
    assert.deepEqual(await (await fetch(new URL("apply", url), {
        method: "POST", headers,
    })).json(), { status: "disabled" });
    assert.equal((await fetch(new URL("config", url), {
        method: "POST", headers, body: JSON.stringify({ config: enabled({ mode: "plan" }), revision: "missing" }),
    })).status, 200);
    const state = await (await fetch(new URL("state", url), { headers })).json();
    assert.equal(state.config.mode, "plan");
    assert.equal((await fetch(new URL("config", url), {
        method: "POST", headers, body: JSON.stringify({ config: defaults, revision: "missing" }),
    })).status, 400);
    assert.equal((await fetch(new URL("config", url), {
        method: "POST", headers, body: JSON.stringify({ config: { ...defaults, mode: "invalid" }, revision: state.revision }),
    })).status, 400);
    const langRes = await fetch(new URL("language", url), {
        method: "POST", headers, body: JSON.stringify({ language: "zh", revision: state.revision }),
    });
    assert.equal(langRes.status, 200);
    const langBody = await langRes.json();
    assert.equal(langBody.config.language, "zh");
    assert.equal(langBody.config.mode, "plan");
    assert.equal((await fetch(new URL("language", url), {
        method: "POST", headers, body: JSON.stringify({ language: "fr", revision: langBody.revision }),
    })).status, 400);
});

test("modelsCacheStore persists atomically and ignores missing or corrupt files", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "startup-overrides-mcache-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const cachePath = join(dir, "models-cache.json");
    const cache = modelsCacheStore(cachePath);
    assert.equal(await cache.read(), null);
    const written = await cache.write({ list: [{ id: "m1" }], auto: { defaultTier: "balance", tiers: [] }, selectionPolicy: { ready: true, models: [] } });
    assert.ok(written.cachedAt);
    const readBack = await cache.read();
    assert.deepEqual(readBack.list, [{ id: "m1" }]);
    assert.equal(readBack.selectionPolicy.ready, true);
    await writeFile(cachePath, "{corrupt");
    assert.equal(await cache.read(), null);
});

test("canvas script uses unified selects, supports custom model input, refreshes via POST /models/refresh, and reports errors", async () => {
    const elements = new Map();
    const element = () => ({
        children: [], handlers: {}, value: "", checked: false, disabled: false, hidden: false,
        classList: { toggle() {} },
        focus() {},
        addEventListener(name, handler) { this.handlers[name] = handler; },
        replaceChildren() { this.children = []; },
        append(child) { this.children.push(child); },
    });
    const get = (id) => {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
    };
    let catalogue = {
        list: [
            { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
            {
                id: "fallback-model",
                name: "Fallback",
                capabilities: { supports: { reasoning_effort: ["low", "high"] } },
                billing: { token_prices: { default: { max_prompt_tokens: 200000 }, long_context: { max_prompt_tokens: 1000000 } } },
            },
        ],
        auto: {
            defaultTier: "balance",
            tiers: [
                { id: "efficiency", displayName: "Efficiency", status: { enabled: true } },
                { id: "hydrafusion", displayName: "High", fusionTier: "high", status: { enabled: true } },
                { id: "hydrafusion-max", displayName: "Max", fusionTier: "max", status: { enabled: false } },
            ],
        },
        selectionPolicy: {
            ready: true,
            models: [
                {
                    modelId: "gpt-6.2-sol",
                    reasoningEfforts: ["medium", "high"],
                    defaultReasoningEffort: "medium",
                    contextTiers: [
                        { value: "default", name: "Standard 272K" },
                        { value: "long_context", name: "Long 1M" },
                    ],
                },
            ],
        },
    };
    let savedConfig = {
        ...defaults,
        enabled: true,
        model: "gpt-6.2-sol",
        reasoningEffort: "custom-saved",
        contextTier: "long_context",
        overrideModels: ["gpt-6.1-sol"],
    };
    const requests = [];
    const doc = {
        title: "",
        documentElement: { lang: "en" },
        getElementById: get,
        querySelectorAll: () => [],
        createElement: element,
    };
    runInNewContext(await readFile(new URL("../com.github.copilot/extensions/startup-overrides/ui.js", import.meta.url), "utf8"), {
        location: { hash: "#token" },
        navigator: { languages: ["en-US", "en"], language: "en-US" },
        document: doc,
        fetch: async (path, options) => {
            requests.push({ path, options });
            if (path === "/config") {
                const body = JSON.parse(options.body);
                savedConfig = body.config;
                return { ok: true, json: async () => ({ config: savedConfig, revision: "rev-2" }) };
            }
            if (path === "/language") {
                const body = JSON.parse(options.body);
                savedConfig = { ...savedConfig, language: body.language };
                return { ok: true, json: async () => ({ config: savedConfig, revision: "rev-lang" }) };
            }
            return {
                ok: true,
                json: async () => path === "/models" || path === "/models/refresh"
                    ? catalogue
                    : { config: savedConfig, revision: "rev-1", locale: "en-US", current: {}, lastAttempt: {} },
            };
        },
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    await settle();

    // Default auto language follows navigator en-US
    assert.equal(doc.documentElement.lang, "en");
    assert.equal(get("lbl-title").textContent, "Startup Overrides");
    assert.equal(get("save").textContent, "Save");

    // Auto-loaded GET /models populates #model and #overrideModelPicker selects
    assert.equal(requests.some((r) => r.path === "/models" && !r.options.method), true);
    const modelValues = get("model").children.map((c) => c.value);
    assert.deepEqual(modelValues, ["", "auto", "fusion", "gpt-6.2-sol", "fallback-model", "__custom__"]);
    assert.equal(get("model").value, "gpt-6.2-sol");
    assert.equal(get("customModelWrap").hidden, true);
    const pickerValues = get("overrideModelPicker").children.map((c) => c.value);
    assert.deepEqual(pickerValues, ["", "auto", "fusion", "gpt-6.2-sol", "fallback-model"]);

    // selectionPolicy populates reasoningEffort & contextTier AND preserves saved non-catalog value
    const effortValues = get("reasoningEffort").children.map((c) => c.value);
    assert.deepEqual(effortValues, ["", "medium", "high", "custom-saved"]);
    assert.equal(get("reasoningEffort").value, "custom-saved");
    assert.equal(get("contextTier").children.find((c) => c.value === "long_context").textContent, "Long 1M");

    // Switching to fallback model uses capabilities + billing fallback
    get("model").value = "fallback-model";
    get("reasoningEffort").value = "";
    get("contextTier").value = "";
    get("model").handlers.change();
    assert.deepEqual(get("reasoningEffort").children.map((c) => c.value), ["", "low", "high"]);
    assert.deepEqual(get("contextTier").children.map((c) => c.value), ["", "default", "long_context"]);

    // Switching to fusion hides autoTier and marks unavailable tier (English)
    get("model").value = "fusion";
    get("model").handlers.change();
    assert.equal(get("tier-row").hidden, false);
    assert.equal(get("autoTierWrap").hidden, true);
    assert.equal(get("model-params-row").hidden, true);
    const maxOptEn = get("fusionTier").children.find((c) => c.value === "max");
    assert.equal(maxOptEn.disabled, true);
    assert.match(maxOptEn.textContent, /Unavailable/);

    // Switching language to zh translates immediately, persists via POST /language, and preserves selected model
    get("language").value = "zh";
    get("language").handlers.change();
    await settle();
    assert.equal(doc.documentElement.lang, "zh-CN");
    assert.equal(get("lbl-title").textContent, "启动参数覆盖");
    assert.equal(get("save").textContent, "保存");
    assert.equal(get("model").value, "fusion");
    const maxOptZh = get("fusionTier").children.find((c) => c.value === "max");
    assert.match(maxOptZh.textContent, /不可用/);
    assert.equal(requests.at(-1).path, "/language");
    assert.deepEqual(JSON.parse(requests.at(-1).options.body), { language: "zh", revision: "rev-1" });

    // Selecting __custom__ reveals customModel input and saves its value with updated revision
    get("model").value = "__custom__";
    get("model").handlers.change();
    assert.equal(get("customModelWrap").hidden, false);
    get("customModel").value = "acme/private-model";
    get("customModel").handlers.input();
    get("settings").handlers.submit({ preventDefault() {} });
    await settle();
    assert.equal(savedConfig.model, "acme/private-model");
    assert.equal(savedConfig.language, "zh");
    assert.equal(JSON.parse(requests.at(-1).options.body).revision, "rev-lang");
    assert.equal(get("model").value, "acme/private-model");
    assert.equal(get("customModelWrap").hidden, true);
    assert.ok(get("model").children.some((c) => c.value === "acme/private-model"));

    // Quick-add picker select appends deduplicated overrideModels (including auto/fusion) and resets back to ""
    get("overrideModelPicker").value = "gpt-6.2-sol";
    get("overrideModelPicker").handlers.change();
    get("overrideModelPicker").value = "auto";
    get("overrideModelPicker").handlers.change();
    get("overrideModelPicker").value = "fusion";
    get("overrideModelPicker").handlers.change();
    get("overrideModelPicker").value = "auto";
    get("overrideModelPicker").handlers.change();
    assert.equal(get("overrideModels").value, "gpt-6.1-sol\ngpt-6.2-sol\nauto\nfusion");
    assert.equal(get("overrideModelPicker").value, "");

    // Clicking refresh calls POST /models/refresh and preserves current selected model
    get("load-models").handlers.click();
    await settle();
    assert.equal(requests.at(-1).path, "/models/refresh");
    assert.equal(requests.at(-1).options.method, "POST");
    assert.equal(get("model").value, "acme/private-model");

    // Invalid catalogue reports localized error
    catalogue = {};
    get("load-models").handlers.click();
    await settle();
    assert.match(get("message").textContent, /无法识别/);
    assert.equal(requests.at(-1).options.headers.Authorization, "Bearer token");

    // Auto language falls back to host system locale when navigator is absent (zh-CN)
    const zhElements = new Map();
    const zhGet = (id) => {
        if (!zhElements.has(id)) zhElements.set(id, element());
        return zhElements.get(id);
    };
    const zhDoc = {
        title: "",
        documentElement: { lang: "en" },
        getElementById: zhGet,
        querySelectorAll: () => [],
        createElement: element,
    };
    runInNewContext(await readFile(new URL("../com.github.copilot/extensions/startup-overrides/ui.js", import.meta.url), "utf8"), {
        location: { hash: "#token" },
        document: zhDoc,
        fetch: async (path) => ({
            ok: true,
            json: async () => path === "/models"
                ? { list: [] }
                : { config: { ...defaults, language: "auto" }, revision: "rev-z", locale: "zh-CN", current: {}, lastAttempt: {} },
        }),
    });
    await settle();
    await settle();
    assert.equal(zhDoc.documentElement.lang, "zh-CN");
    assert.equal(zhGet("lbl-title").textContent, "启动参数覆盖");

    // Verify ui.html has no datalist and wraps every select in .select-wrap
    const uiHtml = await readFile(new URL("../com.github.copilot/extensions/startup-overrides/ui.html", import.meta.url), "utf8");
    assert.doesNotMatch(uiHtml, /<datalist/i);
    const selectCount = (uiHtml.match(/<select\b/g) || []).length;
    const wrapCount = (uiHtml.match(/class="select-wrap(?:\s|")/g) || []).length;
    assert.equal(selectCount, wrapCount);
    assert.equal(selectCount, 9);
});

test("plugin.json and SKILL.md satisfy Agent Plugins 1.0.0 metadata and eager layout rules", async () => {
    const manifest = JSON.parse(await readFile(new URL("../plugin.json", import.meta.url), "utf8"));
    const allowedKeys = new Set([
        "$schema", "name", "version", "description", "author",
        "homepage", "repository", "license", "keywords", "extensions",
    ]);
    assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    assert.match(manifest.name, /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/);
    assert.equal(manifest.name, "startup-overrides");
    assert.equal(manifest.license, "MIT");
    assert.equal(manifest.homepage, manifest.repository);
    assert.ok(Object.keys(manifest).every((key) => allowedKeys.has(key)), "plugin.json contains disallowed keys");
    assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.every((k) => typeof k === "string"));

    await assert.rejects(
        readFile(new URL("../com.github.copilot/extensions/startup-overrides/extension.json", import.meta.url), "utf8"),
        { code: "ENOENT" },
    );

    const skill = await readFile(new URL("../skills/startup-overrides/SKILL.md", import.meta.url), "utf8");
    const frontmatter = skill.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(frontmatter, "SKILL.md must start with YAML frontmatter");
    assert.match(frontmatter[1], /^name:\s*startup-overrides$/m);
    assert.match(frontmatter[1], /^description:\s*.+$/m);
    assert.match(skill, /open_canvas/);
    assert.match(skill, /apply_once/);
});

test("single-file bundle is self-contained, passes syntax check, and serves inline assets with auth/CSP", async (t) => {
    const outDir = await mkdtemp(join(tmpdir(), "startup-overrides-dist-"));
    const copilotHome = await mkdtemp(join(tmpdir(), "startup-overrides-home-"));
    t.after(() => Promise.all([
        rm(outDir, { recursive: true, force: true }),
        rm(copilotHome, { recursive: true, force: true }),
    ]));

    const { bundlePath, checksumPath, sha256 } = await buildSingleFile({ outDir });
    const bundleText = await readFile(bundlePath, "utf8");
    const checksumText = await readFile(checksumPath, "utf8");
    assert.equal(checksumText, `${sha256}  extension.mjs\n`);

    const importLines = bundleText.match(/^import\b.+$/gm) || [];
    assert.ok(importLines.length >= 2);
    for (const line of importLines) {
        const specifier = line.match(/from\s+"([^"]+)"/)?.[1];
        assert.ok(
            specifier === "@microsoft/copilot-sdk/extension" || specifier?.startsWith("node:"),
            `Unexpected import in bundle: ${line}`,
        );
    }
    assert.doesNotMatch(bundleText, /from\s+["']\.\.?\//);

    const runNode = (args, env = process.env) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => stdout += d);
        child.stderr.on("data", (d) => stderr += d);
        child.once("error", reject);
        child.once("exit", (exitCode) => resolve({ exitCode, stdout, stderr }));
    });

    const syntax = await runNode(["--check", bundlePath]);
    assert.equal(syntax.exitCode, 0, syntax.stderr);

    const sourceUiHtml = (await readFile(new URL("../com.github.copilot/extensions/startup-overrides/ui.html", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
    const sourceUiCss = (await readFile(new URL("../com.github.copilot/extensions/startup-overrides/ui.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
    const sourceUiJs = (await readFile(new URL("../com.github.copilot/extensions/startup-overrides/ui.js", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

    const runner = `
        import { registerHooks } from "node:module";
        import assert from "node:assert/strict";
        import { pathToFileURL } from "node:url";

        const state = { canvas: null, hook: null, commands: null, mode: "interactive", model: { modelId: "orig" }, logs: [], listCalls: [] };
        globalThis.__mockSdk = {
            createCanvas(def) { return def; },
            async joinSession(opts) {
                state.canvas = opts.canvases.definitions[0];
                state.hook = opts.hooks.handlers.onUserPromptSubmitted;
                state.commands = opts.interaction?.commands ?? null;
                return {
                    sessionId: "bundle-smoke",
                    on() {},
                    async getEvents() { return [{ id: "start-b1", type: "session.start" }]; },
                    async log(msg, opts) { state.logs.push({ msg, opts }); },
                    rpc: {
                        mode: {
                            get: async () => state.mode,
                            set: async (input) => { state.mode = input.mode; return { status: "changed", modelChanged: false, modeApplied: true }; },
                        },
                        model: {
                            list: async (params) => {
                                state.listCalls.push(params ?? null);
                                return {
                                    list: [{ id: params?.skipCache ? "m2" : "m1" }],
                                    auto: { defaultTier: "balance", tiers: [] },
                                };
                            },
                            getSelectionPolicy: async () => ({ ready: true, models: [{ modelId: "m1", reasoningEfforts: ["high"] }] }),
                            getCurrent: async () => ({ ...state.model }),
                            switchTo: async (input) => { Object.assign(state.model, input); return { status: "success", modelId: input.modelId }; },
                        },
                        canvas: { open: async () => ({}) },
                    },
                };
            },
        };
        registerHooks({
            resolve(specifier, ctx, next) {
                if (specifier === "@microsoft/copilot-sdk/extension") return { url: "mock://sdk", shortCircuit: true };
                return next(specifier, ctx);
            },
            load(url, ctx, next) {
                if (url === "mock://sdk") {
                    return {
                        format: "module",
                        shortCircuit: true,
                        source: "export const { joinSession, createCanvas } = globalThis.__mockSdk;",
                    };
                }
                return next(url, ctx);
            },
        });

        await import(pathToFileURL(${JSON.stringify(bundlePath)}).href);
        const opened = await state.canvas.open({ instanceId: "bundle-panel" });
        const url = new URL(opened.url);
        const token = url.hash.slice(1);
        const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

        const htmlRes = await fetch(url);
        const cssRes = await fetch(new URL("ui.css", url));
        const jsRes = await fetch(new URL("ui.js", url));
        const unauth = await fetch(new URL("state", url));
        const auth = await fetch(new URL("state", url), { headers });
        const modelsFirst = await (await fetch(new URL("models", url), { headers })).json();
        const modelsCached = await (await fetch(new URL("models", url), { headers })).json();
        const modelsRefreshed = await (await fetch(new URL("models/refresh", url), { method: "POST", headers })).json();
        const modelsAfterRefresh = await (await fetch(new URL("models", url), { headers })).json();
        assert.equal(htmlRes.status, 200);
        assert.match(htmlRes.headers.get("content-security-policy") || "", /default-src 'self'/);
        assert.equal(unauth.status, 403);
        assert.equal(auth.status, 200);
        const result = {
            html: await htmlRes.text(),
            css: await cssRes.text(),
            js: await jsRes.text(),
            state: await auth.json(),
            modelsFirst,
            modelsCached,
            modelsRefreshed,
            modelsAfterRefresh,
            listCalls: state.listCalls,
            logs: state.logs,
            hasHook: typeof state.hook === "function",
            commands: state.commands,
        };
        await state.canvas.onClose({ instanceId: "bundle-panel" });
        process.stdout.write(JSON.stringify(result));
    `;
    const exec = await runNode(["--input-type=module", "-e", runner], { ...process.env, COPILOT_HOME: copilotHome });
    assert.equal(exec.exitCode, 0, exec.stderr);
    const parsed = JSON.parse(exec.stdout);
    assert.equal(parsed.html, sourceUiHtml);
    assert.equal(parsed.css, sourceUiCss);
    assert.equal(parsed.js, sourceUiJs);
    assert.equal(parsed.hasHook, true);
    assert.equal(parsed.commands, null, "extension must not register a duplicate /startup-overrides slash command alongside SKILL.md");
    assert.equal(parsed.state.config.enabled, false);
    assert.equal(parsed.state.config.enableLogging, false);
    assert.equal(parsed.logs.length, 0, "default enableLogging: false must emit zero session.log calls");
    assert.equal(parsed.modelsFirst.fromCache, false);
    assert.equal(parsed.modelsFirst.list[0].id, "m1");
    assert.equal(parsed.modelsFirst.selectionPolicy.ready, true);
    assert.deepEqual(parsed.modelsFirst.selectionPolicy.models[0].reasoningEfforts, ["high"]);
    assert.equal(parsed.modelsCached.fromCache, true);
    assert.equal(parsed.modelsCached.list[0].id, "m1");
    assert.equal(parsed.modelsRefreshed.fromCache, false);
    assert.equal(parsed.modelsRefreshed.list[0].id, "m2");
    assert.equal(parsed.modelsAfterRefresh.fromCache, true);
    assert.equal(parsed.modelsAfterRefresh.list[0].id, "m2");
    assert.deepEqual(parsed.listCalls, [null, { skipCache: true }]);
    const cacheOnDisk = JSON.parse(await readFile(join(copilotHome, "extensions", "startup-overrides", "artifacts", "models-cache.json"), "utf8"));
    assert.equal(cacheOnDisk.list[0].id, "m2");
});

test("enableLogging toggle controls session.log emission in the extension entrypoint", async (t) => {
    const outDir = await mkdtemp(join(tmpdir(), "startup-overrides-log-dist-"));
    const copilotHome = await mkdtemp(join(tmpdir(), "startup-overrides-log-home-"));
    t.after(() => Promise.all([
        rm(outDir, { recursive: true, force: true }),
        rm(copilotHome, { recursive: true, force: true }),
    ]));
    const { bundlePath } = await buildSingleFile({ outDir });
    const configPath = join(copilotHome, "extensions", "startup-overrides", "artifacts", "config.json");
    const store = configStore(configPath);
    await store.save(enabled({ model: "target", enableLogging: false }), "missing");

    const runOnce = (sessionId, eventId) => new Promise((resolve, reject) => {
        const runner = `
            import { registerHooks } from "node:module";
            import { pathToFileURL } from "node:url";
            const logs = [];
            let model = {};
            globalThis.__mockSdk = {
                createCanvas(def) { return def; },
                async joinSession() {
                    return {
                        sessionId: ${JSON.stringify(sessionId)},
                        on() {},
                        async getEvents() { return [{ id: ${JSON.stringify(eventId)}, type: "session.start" }]; },
                        async log(msg, opts) { logs.push({ msg, opts }); },
                        rpc: {
                            mode: { get: async () => "interactive", set: async () => ({ status: "changed", modelChanged: false, modeApplied: true }) },
                            model: {
                                list: async () => ({ list: [] }),
                                getCurrent: async () => ({ ...model }),
                                switchTo: async (input) => { model = { modelId: input.modelId }; return { status: "applied", modelId: input.modelId }; },
                            },
                            canvas: { open: async () => ({}) },
                        },
                    };
                },
            };
            registerHooks({
                resolve(specifier, ctx, next) {
                    if (specifier === "@microsoft/copilot-sdk/extension") return { url: "mock://sdk", shortCircuit: true };
                    return next(specifier, ctx);
                },
                load(url, ctx, next) {
                    if (url === "mock://sdk") {
                        return { format: "module", shortCircuit: true, source: "export const { joinSession, createCanvas } = globalThis.__mockSdk;" };
                    }
                    return next(url, ctx);
                },
            });
            await import(pathToFileURL(${JSON.stringify(bundlePath)}).href);
            process.stdout.write(JSON.stringify({ logs, model }));
        `;
        const child = spawn(process.execPath, ["--input-type=module", "-e", runner], {
            env: { ...process.env, COPILOT_HOME: copilotHome },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => stdout += d);
        child.stderr.on("data", (d) => stderr += d);
        child.once("error", reject);
        child.once("exit", (code) => resolve({ code, stdout, stderr }));
    });

    const offRun = await runOnce("sess-log-off", "start-log-off");
    assert.equal(offRun.code, 0, offRun.stderr);
    const offData = JSON.parse(offRun.stdout);
    assert.equal(offData.model.modelId, "target");
    assert.equal(offData.logs.length, 0);

    const cur = await store.read();
    await store.save({ ...cur.config, enableLogging: true }, cur.revision);
    const onRun = await runOnce("sess-log-on", "start-log-on");
    assert.equal(onRun.code, 0, onRun.stderr);
    const onData = JSON.parse(onRun.stdout);
    assert.equal(onData.model.modelId, "target");
    assert.equal(onData.logs.length, 1);
    assert.match(onData.logs[0].msg, /applied/);
});
