---
name: startup-overrides
description: Open and manage startup-overrides canvas settings for default Copilot session model, mode, reasoning effort, and context tier. Use for /startup-overrides, opening startup override settings, 打开启动参数设置/启动参数覆盖, or changing default startup model, mode, reasoning effort, or context tier (修改默认启动模型、模式、推理深度、上下文).
---

# Startup Overrides

Configure user-level one-shot startup and resume overrides (`model`, `mode`, `reasoningEffort`, `contextTier`).

## Open configuration panel

```json
open_canvas({ "canvasId": "startup-overrides", "instanceId": "startup-overrides-settings", "input": {} })
```

## View or update settings

After opening the canvas, call `invoke_canvas_action` with `instanceId: "startup-overrides-settings"`:

- `status`: read persisted `config`, current `revision`, live `current` model/mode, and `lastAttempt`.
- `models`: list models available to the current session.
- `save`: pass `{ config: { enabled, model, mode, reasoningEffort, contextTier }, revision }` using the latest `revision` from `status`. Use `""` for fields not overridden. Saved settings apply to future session starts/resumes and do not change the current session.
- `apply_once`: invoke **only** when the user explicitly asks to apply the saved configuration immediately to the current session.
