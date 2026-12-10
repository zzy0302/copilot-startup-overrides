const token = location.hash.slice(1);
const fallbackEfforts = ["none", "low", "medium", "high", "xhigh", "max"];
const fallbackContextTiers = [
    { value: "default", name: "Default" },
    { value: "long_context", name: "Long context" },
];
const fallbackFusionTiers = [
    { value: "standard", label: "Standard" },
    { value: "high", label: "High" },
    { value: "max", label: "Max" },
];

let revision;
let catalogData = null;

const el = (id) => document.getElementById(id);
const message = el("message");

function notify(text, error = false) {
    message.textContent = text;
    message.classList.toggle("error", error);
}

async function request(path, body) {
    const response = await fetch(path, {
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error);
    return value;
}

function setSelectOptions(select, options, currentValue, { allowEmpty = true } = {}) {
    const prev = currentValue ?? select.value ?? "";
    select.replaceChildren();
    if (allowEmpty) {
        const empty = document.createElement("option");
        empty.value = "";
        empty.textContent = "不覆盖";
        select.append(empty);
    }
    const values = new Set([""]);
    for (const opt of options) {
        const option = document.createElement("option");
        option.value = opt.value;
        option.textContent = opt.label || opt.value;
        if (opt.disabled) option.disabled = true;
        select.append(option);
        values.add(opt.value);
    }
    if (prev && !values.has(prev)) {
        const preserved = document.createElement("option");
        preserved.value = prev;
        preserved.textContent = prev;
        select.append(preserved);
        values.add(prev);
    }
    select.value = prev;
    select.disabled = options.length === 0 && !prev;
}

function parseOverrideModels(text) {
    const result = [];
    const seen = new Set();
    for (const raw of String(text || "").split(/[,\r\n]+/u)) {
        const item = raw.trim();
        if (item && !seen.has(item)) {
            seen.add(item);
            result.push(item);
        }
    }
    return result;
}

function formatTokens(n) {
    if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "";
    if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`;
    return `${Math.round(n / 1000)}K`;
}

function resolveModelCapabilities(modelId) {
    if (!modelId) {
        return {
            efforts: fallbackEfforts.map((v) => ({ value: v, label: v })),
            contextTiers: fallbackContextTiers.map((t) => ({ value: t.value, label: t.name })),
        };
    }
    const policyModels = catalogData?.selectionPolicy?.models;
    if (Array.isArray(policyModels)) {
        const entry = policyModels.find((m) => m && m.modelId === modelId);
        if (entry) {
            const efforts = Array.isArray(entry.reasoningEfforts)
                ? entry.reasoningEfforts.map((v) => ({
                    value: v,
                    label: v === entry.defaultReasoningEffort ? `${v} *` : v,
                }))
                : [];
            const contextTiers = Array.isArray(entry.contextTiers)
                ? entry.contextTiers.map((t) => ({ value: t.value, label: t.name || t.value }))
                : [];
            return { efforts, contextTiers };
        }
    }
    const listModels = catalogData?.list;
    if (Array.isArray(listModels)) {
        const entry = listModels.find((m) => m && m.id === modelId);
        if (entry) {
            const rawEfforts = entry.capabilities?.supports?.reasoning_effort;
            const efforts = Array.isArray(rawEfforts) ? rawEfforts.map((v) => ({ value: v, label: v })) : [];
            let contextTiers = [];
            if (Array.isArray(entry.supportedContextTiers) && entry.supportedContextTiers.length > 0) {
                contextTiers = entry.supportedContextTiers.map((t) => (
                    typeof t === "string"
                        ? { value: t, label: t === "long_context" ? "Long context" : t }
                        : { value: t.value, label: t.name || t.value }
                ));
            } else if (entry.billing?.token_prices?.long_context) {
                const defMax = formatTokens(entry.billing.token_prices.default?.max_prompt_tokens);
                const longMax = formatTokens(entry.billing.token_prices.long_context?.max_prompt_tokens);
                contextTiers = [
                    { value: "default", label: defMax ? `Default ${defMax}` : "Default" },
                    { value: "long_context", label: longMax ? `Long context ${longMax}` : "Long context" },
                ];
            }
            return { efforts, contextTiers };
        }
    }
    return {
        efforts: fallbackEfforts.map((v) => ({ value: v, label: v })),
        contextTiers: fallbackContextTiers.map((t) => ({ value: t.value, label: t.name })),
    };
}

function buildTierOptions() {
    const rawTiers = catalogData?.auto?.tiers;
    const autoOptions = [];
    const fusionOptions = [];
    if (Array.isArray(rawTiers) && rawTiers.length > 0) {
        for (const tier of rawTiers) {
            if (!tier || typeof tier.id !== "string") continue;
            const unavailable = tier.status && tier.status.enabled === false;
            const labelBase = tier.displayName || tier.id;
            const label = unavailable ? `${labelBase} [不可用]` : labelBase;
            autoOptions.push({ value: tier.id, label, disabled: Boolean(unavailable) });
            if (tier.fusionTier) {
                fusionOptions.push({
                    value: tier.fusionTier,
                    label: unavailable ? `${tier.fusionTier} [不可用]` : `${tier.fusionTier} - ${labelBase}`,
                    disabled: Boolean(unavailable),
                });
            }
        }
    }
    return {
        autoOptions,
        fusionOptions: fusionOptions.length > 0 ? fusionOptions : fallbackFusionTiers,
    };
}

function syncDynamicControls(values = {}) {
    const modelId = el("model").value.trim();
    const autoTierEl = el("autoTier");
    const fusionTierEl = el("fusionTier");
    const effortEl = el("reasoningEffort");
    const contextEl = el("contextTier");

    const curAutoTier = values.autoTier ?? autoTierEl.value;
    const curFusionTier = values.fusionTier ?? fusionTierEl.value;
    const curEffort = values.reasoningEffort ?? effortEl.value;
    const curContext = values.contextTier ?? contextEl.value;

    const isAuto = modelId === "auto";
    const isFusion = modelId === "fusion";
    const isVirtual = isAuto || isFusion;

    const { autoOptions, fusionOptions } = buildTierOptions();
    setSelectOptions(autoTierEl, autoOptions, isFusion ? "" : curAutoTier);
    setSelectOptions(fusionTierEl, fusionOptions, curFusionTier);

    el("autoTierWrap").hidden = isFusion;
    if (isFusion) {
        autoTierEl.value = "";
        autoTierEl.disabled = true;
    }

    const showTiers = isVirtual || Boolean(autoTierEl.value || fusionTierEl.value);
    el("tier-row").hidden = !showTiers;

    if (isVirtual) {
        setSelectOptions(effortEl, [], curEffort);
        setSelectOptions(contextEl, [], curContext);
        el("model-params-row").hidden = !curEffort && !curContext;
    } else {
        const caps = resolveModelCapabilities(modelId);
        setSelectOptions(effortEl, caps.efforts, curEffort);
        setSelectOptions(contextEl, caps.contextTiers, curContext);
        el("model-params-row").hidden = false;
    }
}

function renderCatalog() {
    const list = el("models");
    list.replaceChildren();
    const seen = new Set();
    const add = (id, label) => {
        if (!id || seen.has(id)) return;
        seen.add(id);
        const option = document.createElement("option");
        option.value = id;
        option.label = label || id;
        list.append(option);
    };
    add("auto", "Auto");
    add("fusion", "Copilot Fusion");
    for (const model of catalogData?.list || []) {
        if (model && typeof model.id === "string") add(model.id, model.name || model.id);
    }
}

async function loadModels({ silent = false } = {}) {
    const catalog = await request("/models");
    if (!Array.isArray(catalog.list)) throw new Error("运行时返回了无法识别的模型目录。");
    catalogData = catalog;
    renderCatalog();
    syncDynamicControls();
    if (!silent) notify(`已加载 ${el("models").children.length} 个模型`);
}

async function refresh() {
    const state = await request("/state");
    revision = state.revision;
    const cfg = state.config;
    el("enabled").checked = Boolean(cfg.enabled);
    el("applyOnStart").checked = Boolean(cfg.applyOnStart);
    el("applyOnResume").checked = Boolean(cfg.applyOnResume);
    el("enableLogging").checked = Boolean(cfg.enableLogging);
    el("model").value = cfg.model || "";
    el("mode").value = cfg.mode || "";
    el("unmatchedModelBehavior").value = cfg.unmatchedModelBehavior || "protect";
    el("overrideModels").value = Array.isArray(cfg.overrideModels) ? cfg.overrideModels.join("\n") : "";
    el("receiptRetentionDays").value = String(cfg.receiptRetentionDays ?? 14);
    syncDynamicControls({
        autoTier: cfg.autoTier || "",
        fusionTier: cfg.fusionTier || "",
        reasoningEffort: cfg.reasoningEffort || "",
        contextTier: cfg.contextTier || "",
    });
    el("status").textContent = JSON.stringify({ current: state.current, lastAttempt: state.lastAttempt }, null, 2);
}

async function run(action) {
    for (const button of document.querySelectorAll("button")) button.disabled = true;
    try { await action(); } catch (error) { notify(error.message, true); }
    finally { for (const button of document.querySelectorAll("button")) button.disabled = false; }
}

el("model").addEventListener("input", () => syncDynamicControls());
el("model").addEventListener("change", () => syncDynamicControls());
el("autoTier").addEventListener("change", () => {
    if (el("autoTier").value) el("fusionTier").value = "";
});
el("fusionTier").addEventListener("change", () => {
    if (el("fusionTier").value) el("autoTier").value = "";
});
el("overrideModelPicker").addEventListener("change", () => {
    const picked = el("overrideModelPicker").value.trim();
    if (!picked) return;
    const items = parseOverrideModels(el("overrideModels").value);
    if (!items.includes(picked)) items.push(picked);
    el("overrideModels").value = items.join("\n");
    el("overrideModelPicker").value = "";
});

el("settings").addEventListener("submit", (event) => {
    event.preventDefault();
    void run(async () => {
        const model = el("model").value.trim();
        const config = {
            enabled: el("enabled").checked,
            applyOnStart: el("applyOnStart").checked,
            applyOnResume: el("applyOnResume").checked,
            model,
            autoTier: model === "fusion" ? "" : el("autoTier").value.trim(),
            fusionTier: el("fusionTier").value.trim(),
            mode: el("mode").value,
            reasoningEffort: el("reasoningEffort").value,
            contextTier: el("contextTier").value,
            overrideModels: parseOverrideModels(el("overrideModels").value),
            unmatchedModelBehavior: el("unmatchedModelBehavior").value,
            enableLogging: el("enableLogging").checked,
            receiptRetentionDays: Number.parseInt(el("receiptRetentionDays").value, 10),
        };
        const result = await request("/config", { config, revision });
        revision = result.revision;
        notify("已保存");
    });
});

el("refresh").addEventListener("click", () => void run(async () => {
    await refresh();
    notify("已刷新");
}));

el("load-models").addEventListener("click", () => void run(() => loadModels({ silent: false })));

el("apply").addEventListener("click", () => void run(async () => {
    const state = await request("/apply", {});
    el("status").textContent = JSON.stringify({ current: state.current, lastAttempt: state.lastAttempt }, null, 2);
    notify(`已应用：${state.lastAttempt.status}`);
}));

void run(async () => {
    await refresh();
    try {
        await loadModels({ silent: true });
    } catch (error) {
        notify(error.message, true);
    }
});
