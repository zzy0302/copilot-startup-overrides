const token = location.hash.slice(1);
const CUSTOM_MODEL = "__custom__";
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

const MESSAGES = {
    en: {
        htmlLang: "en",
        title: "Startup Overrides",
        enabled: "Enabled",
        applyOnStart: "Apply on start",
        applyOnResume: "Apply on resume",
        enableLogging: "Session logs",
        model: "Model",
        loadModels: "Refresh models",
        customModel: "Custom model ID",
        customModelPlaceholder: "Enter model ID",
        customModelOption: "Custom model…",
        noOverride: "No override",
        autoTier: "Auto tier",
        fusionTier: "Fusion tier",
        reasoningEffort: "Reasoning effort",
        contextTier: "Context",
        mode: "Mode",
        unmatchedModelBehavior: "Unmatched model",
        protect: "Protect",
        override: "Override",
        overrideModels: "Allowed source models",
        overrideModelsPlaceholder: "Comma or newline separated",
        overrideModelPicker: "Quick-add source model",
        pickModelToAdd: "Select model to add",
        receiptRetentionDays: "Receipt retention (days)",
        save: "Save",
        refresh: "Refresh",
        apply: "Apply once",
        unavailable: "Unavailable",
        saved: "Saved",
        refreshed: "Refreshed",
        applied: (status) => `Applied: ${status}`,
        modelsRefreshed: (count) => `Refreshed ${count} models`,
        invalidCatalog: "Unrecognized model catalog from runtime.",
        langAuto: "Auto",
    },
    zh: {
        htmlLang: "zh-CN",
        title: "启动参数覆盖",
        enabled: "启用",
        applyOnStart: "新会话启动应用",
        applyOnResume: "恢复会话应用",
        enableLogging: "写入会话日志",
        model: "模型",
        loadModels: "刷新模型",
        customModel: "自定义模型 ID",
        customModelPlaceholder: "输入模型 ID",
        customModelOption: "自定义模型…",
        noOverride: "不覆盖",
        autoTier: "Auto 档位",
        fusionTier: "Fusion 档位",
        reasoningEffort: "推理强度",
        contextTier: "上下文",
        mode: "模式",
        unmatchedModelBehavior: "未匹配模型",
        protect: "保护",
        override: "覆盖",
        overrideModels: "允许覆盖的源模型",
        overrideModelsPlaceholder: "逗号或换行分隔",
        overrideModelPicker: "快捷加入源模型",
        pickModelToAdd: "选择模型追加",
        receiptRetentionDays: "记录保留天数",
        save: "保存",
        refresh: "刷新",
        apply: "立即应用一次",
        unavailable: "不可用",
        saved: "已保存",
        refreshed: "已刷新",
        applied: (status) => `已应用：${status}`,
        modelsRefreshed: (count) => `已刷新 ${count} 个模型`,
        invalidCatalog: "运行时返回了无法识别的模型目录。",
        langAuto: "跟随系统",
    },
};

let revision;
let catalogData = null;
let savedModelId = "";
let languagePref = "auto";
let hostSystemLocale = "";
let hostAcceptLanguage = "";

const el = (id) => document.getElementById(id);
const message = el("message");

function parseAcceptLanguage(header) {
    if (typeof header !== "string" || !header.trim()) return [];
    return header.split(",").map((part) => part.split(";")[0].trim()).filter(Boolean);
}

function detectAutoLocale() {
    const candidates = [];
    if (typeof navigator !== "undefined" && navigator) {
        if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
        if (typeof navigator.language === "string") candidates.push(navigator.language);
    }
    candidates.push(...parseAcceptLanguage(hostAcceptLanguage));
    if (hostSystemLocale) candidates.push(hostSystemLocale);
    const first = candidates.find((item) => typeof item === "string" && item.trim());
    return first && /^zh\b/i.test(first.trim()) ? "zh" : "en";
}

function activeLang() {
    return languagePref === "en" || languagePref === "zh" ? languagePref : detectAutoLocale();
}

function t(key, ...args) {
    const entry = MESSAGES[activeLang()][key];
    return typeof entry === "function" ? entry(...args) : entry;
}

function setText(id, text) {
    const node = el(id);
    if (node) node.textContent = text;
}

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

function setSelectOptions(select, options, currentValue, { allowEmpty = true, emptyLabel = t("noOverride") } = {}) {
    const prev = currentValue ?? select.value ?? "";
    select.replaceChildren();
    if (allowEmpty) {
        const empty = document.createElement("option");
        empty.value = "";
        empty.textContent = emptyLabel;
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

function selectedModelId() {
    const picked = el("model").value;
    if (picked === CUSTOM_MODEL) return el("customModel").value.trim();
    return picked.trim();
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
            contextTiers: fallbackContextTiers.map((tier) => ({ value: tier.value, label: tier.name })),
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
                ? entry.contextTiers.map((tier) => ({ value: tier.value, label: tier.name || tier.value }))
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
                contextTiers = entry.supportedContextTiers.map((tier) => (
                    typeof tier === "string"
                        ? { value: tier, label: tier === "long_context" ? "Long context" : tier }
                        : { value: tier.value, label: tier.name || tier.value }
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
        contextTiers: fallbackContextTiers.map((tier) => ({ value: tier.value, label: tier.name })),
    };
}

function buildTierOptions() {
    const rawTiers = catalogData?.auto?.tiers;
    const autoOptions = [];
    const fusionOptions = [];
    const unavailableTag = t("unavailable");
    if (Array.isArray(rawTiers) && rawTiers.length > 0) {
        for (const tier of rawTiers) {
            if (!tier || typeof tier.id !== "string") continue;
            const unavailable = tier.status && tier.status.enabled === false;
            const labelBase = tier.displayName || tier.id;
            const label = unavailable ? `${labelBase} [${unavailableTag}]` : labelBase;
            autoOptions.push({ value: tier.id, label, disabled: Boolean(unavailable) });
            if (tier.fusionTier) {
                fusionOptions.push({
                    value: tier.fusionTier,
                    label: unavailable ? `${tier.fusionTier} [${unavailableTag}]` : `${tier.fusionTier} - ${labelBase}`,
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

function renderModelSelects(desiredModel) {
    const modelSelect = el("model");
    const pickerSelect = el("overrideModelPicker");
    const currentSelection = desiredModel ?? modelSelect.value;
    const isCustomMode = currentSelection === CUSTOM_MODEL;

    const catalogEntries = [];
    const seen = new Set(["", "auto", "fusion", CUSTOM_MODEL]);
    for (const model of catalogData?.list || []) {
        if (model && typeof model.id === "string" && !seen.has(model.id)) {
            seen.add(model.id);
            catalogEntries.push({ value: model.id, label: model.name || model.id });
        }
    }

    const baseModels = [
        { value: "auto", label: "Auto" },
        { value: "fusion", label: "Copilot Fusion" },
        ...catalogEntries,
    ];
    const modelOptions = [...baseModels];
    const extraSaved = [currentSelection, savedModelId].find(
        (id) => id && id !== CUSTOM_MODEL && !seen.has(id),
    );
    if (extraSaved) {
        modelOptions.push({ value: extraSaved, label: extraSaved });
    }
    modelOptions.push({ value: CUSTOM_MODEL, label: t("customModelOption") });

    setSelectOptions(modelSelect, modelOptions, currentSelection, { allowEmpty: true, emptyLabel: t("noOverride") });
    el("customModelWrap").hidden = !isCustomMode;

    const pickerOptions = baseModels.map((m) => ({ value: m.value, label: m.label }));
    setSelectOptions(pickerSelect, pickerOptions, "", { allowEmpty: true, emptyLabel: t("pickModelToAdd") });
    pickerSelect.disabled = pickerOptions.length === 0;
}

function syncDynamicControls(values = {}) {
    const isCustom = el("model").value === CUSTOM_MODEL;
    el("customModelWrap").hidden = !isCustom;
    const modelId = selectedModelId();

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

function applyTranslations({ desiredModel, dynamicValues } = {}) {
    if (document.documentElement) document.documentElement.lang = t("htmlLang");
    document.title = t("title");
    setText("lbl-title", t("title"));
    setText("lbl-enabled", t("enabled"));
    setText("lbl-applyOnStart", t("applyOnStart"));
    setText("lbl-applyOnResume", t("applyOnResume"));
    setText("lbl-enableLogging", t("enableLogging"));
    setText("lbl-model", t("model"));
    setText("load-models", t("loadModels"));
    setText("lbl-customModel", t("customModel"));
    setText("lbl-autoTier", t("autoTier"));
    setText("lbl-fusionTier", t("fusionTier"));
    setText("lbl-reasoningEffort", t("reasoningEffort"));
    setText("lbl-contextTier", t("contextTier"));
    setText("lbl-mode", t("mode"));
    setText("lbl-unmatchedModelBehavior", t("unmatchedModelBehavior"));
    setText("lbl-overrideModels", t("overrideModels"));
    setText("lbl-overrideModelPicker", t("overrideModelPicker"));
    setText("lbl-receiptRetentionDays", t("receiptRetentionDays"));
    setText("save", t("save"));
    setText("refresh", t("refresh"));
    setText("apply", t("apply"));

    el("customModel").placeholder = t("customModelPlaceholder");
    el("overrideModels").placeholder = t("overrideModelsPlaceholder");

    setSelectOptions(el("language"), [
        { value: "auto", label: t("langAuto") },
        { value: "en", label: "English" },
        { value: "zh", label: "中文" },
    ], languagePref, { allowEmpty: false });

    setSelectOptions(el("mode"), [
        { value: "interactive", label: "Interactive" },
        { value: "plan", label: "Plan" },
        { value: "autopilot", label: "Autopilot" },
    ], el("mode").value, { allowEmpty: true, emptyLabel: t("noOverride") });

    setSelectOptions(el("unmatchedModelBehavior"), [
        { value: "protect", label: t("protect") },
        { value: "override", label: t("override") },
    ], el("unmatchedModelBehavior").value || "protect", { allowEmpty: false });

    renderModelSelects(desiredModel);
    syncDynamicControls(dynamicValues);
}

async function loadModels({ refresh = false, silent = false } = {}) {
    const catalog = refresh
        ? await request("/models/refresh", {})
        : await request("/models");
    if (!Array.isArray(catalog.list)) throw new Error(t("invalidCatalog"));
    catalogData = catalog;
    renderModelSelects();
    syncDynamicControls();
    if (!silent) {
        notify(t("modelsRefreshed", catalog.list.length));
    }
}

async function refresh() {
    const state = await request("/state");
    revision = state.revision;
    hostSystemLocale = typeof state.locale === "string" ? state.locale : "";
    hostAcceptLanguage = typeof state.acceptLanguage === "string" ? state.acceptLanguage : "";
    const cfg = state.config;
    languagePref = cfg.language || "auto";
    savedModelId = cfg.model || "";
    el("enabled").checked = Boolean(cfg.enabled);
    el("applyOnStart").checked = Boolean(cfg.applyOnStart);
    el("applyOnResume").checked = Boolean(cfg.applyOnResume);
    el("enableLogging").checked = Boolean(cfg.enableLogging);
    el("customModel").value = "";
    el("mode").value = cfg.mode || "";
    el("unmatchedModelBehavior").value = cfg.unmatchedModelBehavior || "protect";
    el("overrideModels").value = Array.isArray(cfg.overrideModels) ? cfg.overrideModels.join("\n") : "";
    el("receiptRetentionDays").value = String(cfg.receiptRetentionDays ?? 14);
    applyTranslations({
        desiredModel: savedModelId,
        dynamicValues: {
            autoTier: cfg.autoTier || "",
            fusionTier: cfg.fusionTier || "",
            reasoningEffort: cfg.reasoningEffort || "",
            contextTier: cfg.contextTier || "",
        },
    });
    el("status").textContent = JSON.stringify({ current: state.current, lastAttempt: state.lastAttempt }, null, 2);
}

async function run(action) {
    for (const button of document.querySelectorAll("button")) button.disabled = true;
    try { await action(); } catch (error) { notify(error.message, true); }
    finally { for (const button of document.querySelectorAll("button")) button.disabled = false; }
}

el("language").addEventListener("change", () => {
    languagePref = el("language").value || "auto";
    applyTranslations();
    if (revision !== undefined) {
        void run(async () => {
            const result = await request("/language", { language: languagePref, revision });
            revision = result.revision;
        });
    }
});

el("model").addEventListener("change", () => {
    syncDynamicControls();
    if (el("model").value === CUSTOM_MODEL && typeof el("customModel").focus === "function") {
        el("customModel").focus();
    }
});
el("customModel").addEventListener("input", () => syncDynamicControls());
el("customModel").addEventListener("change", () => syncDynamicControls());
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
        const model = selectedModelId();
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
            language: languagePref,
        };
        const result = await request("/config", { config, revision });
        revision = result.revision;
        languagePref = result.config.language || "auto";
        savedModelId = result.config.model || "";
        el("customModel").value = "";
        applyTranslations({
            desiredModel: savedModelId,
            dynamicValues: {
                autoTier: result.config.autoTier || "",
                fusionTier: result.config.fusionTier || "",
                reasoningEffort: result.config.reasoningEffort || "",
                contextTier: result.config.contextTier || "",
            },
        });
        notify(t("saved"));
    });
});

el("refresh").addEventListener("click", () => void run(async () => {
    await refresh();
    notify(t("refreshed"));
}));

el("load-models").addEventListener("click", () => void run(() => loadModels({ refresh: true, silent: false })));

el("apply").addEventListener("click", () => void run(async () => {
    const state = await request("/apply", {});
    el("status").textContent = JSON.stringify({ current: state.current, lastAttempt: state.lastAttempt }, null, 2);
    notify(t("applied", state.lastAttempt.status));
}));

applyTranslations();
void run(async () => {
    await refresh();
    try {
        await loadModels({ refresh: false, silent: true });
    } catch (error) {
        notify(error.message, true);
    }
});
