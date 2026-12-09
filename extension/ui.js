const token = location.hash.slice(1);
const fields = ["enabled", "model", "mode", "reasoningEffort", "contextTier"];
let revision;
const message = document.getElementById("message");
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
async function refresh() {
    const state = await request("/state");
    revision = state.revision;
    for (const name of fields) {
        document.getElementById(name)[name === "enabled" ? "checked" : "value"] = state.config[name];
    }
    document.getElementById("status").textContent = JSON.stringify({ current: state.current, lastAttempt: state.lastAttempt }, null, 2);
}
async function run(action) {
    for (const button of document.querySelectorAll("button")) button.disabled = true;
    try { await action(); } catch (error) { notify(error.message, true); }
    finally { for (const button of document.querySelectorAll("button")) button.disabled = false; }
}
document.getElementById("settings").addEventListener("submit", (event) => {
    event.preventDefault();
    void run(async () => {
        const config = Object.fromEntries(fields.map((name) =>
            [name, document.getElementById(name)[name === "enabled" ? "checked" : "value"]]));
        const result = await request("/config", { config, revision });
        revision = result.revision;
        notify("已保存；仅下次启动/恢复生效，当前会话未修改。");
    });
});
document.getElementById("refresh").addEventListener("click", () => void run(async () => {
    await refresh(); notify("已重新读取。");
}));
document.getElementById("load-models").addEventListener("click", () => void run(async () => {
    const catalog = await request("/models");
    if (!Array.isArray(catalog.list)) throw new Error("运行时返回了无法识别的模型目录。");
    const list = document.getElementById("models");
    list.replaceChildren();
    for (const model of catalog.list) {
        const option = document.createElement("option");
        option.value = model.id;
        option.label = model.name || model.id;
        list.append(option);
    }
    notify(`已读取 ${list.children.length} 个模型；运行时仍会校验可用性和策略。`);
}));
document.getElementById("apply").addEventListener("click", () => void run(async () => {
    const state = await request("/apply", {});
    document.getElementById("status").textContent = JSON.stringify({ current: state.current, lastAttempt: state.lastAttempt }, null, 2);
    notify(`手动应用结果：${state.lastAttempt.status}。后续不会自动撤回手动切换。`);
}));
void run(refresh);
