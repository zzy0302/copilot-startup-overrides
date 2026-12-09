import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { runInNewContext } from "node:vm";
import { configStore, defaults, validateConfig, claimLifecycle } from "../extension/store.mjs";
import { applyConfig, createLifecycle } from "../extension/lifecycle.mjs";
import { startServer } from "../extension/server.mjs";

async function fixture(t) {
    const dir = await mkdtemp(join(tmpdir(), "startup-overrides-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return { dir, store: configStore(join(dir, "config.json")), receiptPath: join(dir, "receipt.json") };
}
function fakeSession() {
    const current = { modelId: "original", contextTier: "long_context", reasoningEffort: "medium" };
    const calls = [];
    let mode = "interactive";
    return {
        current, calls,
        rpc: {
            mode: {
                get: async () => mode,
                set: async (input) => { calls.push(input); mode = input.mode; return { status: "changed", modelChanged: false }; },
            },
            model: {
                getCurrent: async () => ({ ...current }),
                switchTo: async (input) => {
                    calls.push(input);
                    Object.assign(current, input);
                    return { status: "success", modelId: input.modelId };
                },
            },
        },
    };
}
const enabled = (extra = {}) => ({ ...defaults, enabled: true, ...extra });

test("disabled defaults make no RPC calls; model and mode are independently optional", async () => {
    const session = fakeSession();
    assert.deepEqual(await applyConfig(session, defaults), { status: "disabled" });
    await applyConfig(session, enabled());
    assert.equal(session.calls.length, 0);
    await applyConfig(session, enabled({ mode: "plan" }));
    assert.deepEqual(session.calls, [{ mode: "plan" }]);
    await applyConfig(session, enabled({ model: "target" }));
    assert.equal(session.current.modelId, "target");
    assert.equal(session.calls[1].contextTier, "long_context");
    assert.equal(session.calls[1].runCompactionPreflight, true);
    assert.equal(session.calls[1].requireAvailable, true);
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
    await store.save(enabled({ model: "target", mode: "plan" }), "missing");
    const session = fakeSession();
    const reports = [];
    const make = () => createLifecycle({ session, store, receiptPath, report: async (r) => reports.push(r) });
    const start = { type: "session.start", id: "start" };
    const apply = make();
    await Promise.all([apply(start), apply(start)]);
    session.current.modelId = "manual";
    await apply({ type: "user.message", id: "turn" });
    await make()(start);
    assert.equal(session.current.modelId, "manual");
    assert.equal(session.calls.length, 2);
    await make()({ type: "session.resume", id: "resume" });
    assert.equal(session.current.modelId, "target");
    assert.equal(session.calls.length, 4);
    assert.equal(reports.at(-1).status, "applied");
});

test("saving only changes future lifecycles, including disabled startup receipts", async (t) => {
    const { store, receiptPath } = await fixture(t);
    const session = fakeSession();
    const apply = createLifecycle({ session, store, receiptPath, report: async () => {} });
    await apply({ type: "session.start", id: "start" });
    await store.save(enabled({ model: "target" }), "missing");
    await apply({ type: "session.start", id: "start" });
    assert.equal(session.calls.length, 0);
    await apply({ type: "session.resume", id: "resume" });
    assert.equal(session.calls.length, 1);
});

test("invalid configuration is explicit and never silently replaced", async (t) => {
    const { dir, store } = await fixture(t);
    for (const config of [null, [], {}, enabled({ enabled: "yes" }), enabled({ mode: "yolo" }),
        enabled({ contextTier: "huge" }), enabled({ model: " bad " }), enabled({ reasoningEffort: "\n" }),
        { ...defaults, toString: "bad" }, { ...defaults, extra: true }]) {
        assert.throws(() => validateConfig(config));
    }
    await writeFile(join(dir, "config.json"), "{bad");
    await assert.rejects(store.read(), SyntaxError);
    await assert.rejects(store.save(defaults, "missing"), SyntaxError);
    assert.equal(await readFile(join(dir, "config.json"), "utf8"), "{bad");
});

test("cross-process concurrent saves are atomic and reject stale revisions", async (t) => {
    const { dir, store } = await fixture(t);
    const moduleUrl = new URL("../extension/store.mjs", import.meta.url).href;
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
    await store.save(enabled({ model: "target" }), "missing");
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

test("loopback UI supports authenticated save/read and rejects cross-origin writes", async (t) => {
    const { store } = await fixture(t);
    const entry = await startServer({
        state: () => store.read(), save: (c, r) => store.save(c, r),
        models: async () => ({ list: [] }), apply: async () => ({ status: "disabled" }),
    });
    t.after(() => new Promise((resolve) => entry.server.close(resolve)));
    const url = new URL(entry.url);
    assert.equal(entry.server.address().address, "127.0.0.1");
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, "Content-Type": "application/json" };
    assert.equal((await fetch(new URL("state", url))).status, 403);
    assert.equal((await fetch(new URL("state", url), { headers: { ...headers, Origin: "https://evil.example" } })).status, 403);
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(new URL("ui.js", url))).status, 200);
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
});

test("canvas script renders the actual SDK list shape and reports catalogue errors", async () => {
    const elements = new Map();
    const element = () => ({
        children: [], handlers: {}, classList: { toggle() {} },
        addEventListener(name, handler) { this.handlers[name] = handler; },
        replaceChildren() { this.children = []; },
        append(child) { this.children.push(child); },
    });
    const get = (id) => {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
    };
    let catalogue = { list: [{ id: "real-model", name: "Real model" }] };
    const requests = [];
    runInNewContext(await readFile(new URL("../extension/ui.js", import.meta.url), "utf8"), {
        location: { hash: "#token" },
        document: { getElementById: get, querySelectorAll: () => [], createElement: element },
        fetch: async (path, options) => {
            requests.push({ path, options });
            return { ok: true, json: async () => path === "/models" ? catalogue :
                { config: defaults, revision: "missing", current: {}, lastAttempt: {} } };
        },
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    get("load-models").handlers.click();
    await settle();
    assert.equal(get("models").children[0].value, "real-model");
    assert.match(get("message").textContent, /1/);
    assert.equal(requests.at(-1).options.headers.Authorization, "Bearer token");
    catalogue = {};
    get("load-models").handlers.click();
    await settle();
    assert.match(get("message").textContent, /无法识别/);
});
