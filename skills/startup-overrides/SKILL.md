---
name: startup-overrides
description: Open and manage startup-overrides canvas settings for default Copilot session model, mode, reasoning effort, and context tier. Use for /startup-overrides, opening startup override settings, 打开启动参数设置/启动参数覆盖, or changing default startup model, mode, reasoning effort, or context tier (修改默认启动模型、模式、推理深度、上下文).
---

# Startup Overrides

Configure user-level one-shot startup and resume overrides (`model`, `autoTier`, `fusionTier`, `mode`, `reasoningEffort`, `contextTier`), trigger switches (`applyOnStart`, `applyOnResume`), explicit-model protection (`overrideModels`, `unmatchedModelBehavior`), and maintenance (`enableLogging`, `receiptRetentionDays`).

## Open configuration panel

```json
open_canvas({ "canvasId": "startup-overrides", "instanceId": "startup-overrides-settings", "input": {} })
```

## View or update settings

After opening the canvas, call `invoke_canvas_action` with `instanceId: "startup-overrides-settings"`:

- `status`: read persisted `config`, current `revision`, live `current` model/mode, and `lastAttempt`.
- `models`: list models available to the current session together with `auto.tiers` and best-effort `selectionPolicy` (`reasoningEfforts`, `contextTiers`). Reads local cache (`artifacts/models-cache.json`) by default; pass `{ refresh: true }` to force-refresh from the runtime.
- `save`: pass `{ config, revision }` using the latest `revision` from `status`. Supported `config` fields:
  - `enabled` (boolean), `applyOnStart` (boolean, default `true`), `applyOnResume` (boolean, default `false`)
  - `model` (`""`, `"auto"`, `"fusion"`, or concrete model ID), `autoTier` (`""` or tier ID), `fusionTier` (`""` | `"standard"` | `"high"` | `"max"`; mutually exclusive with `autoTier`, and `autoTier` cannot be set when `model === "fusion"`)
  - `mode` (`""` | `"interactive"` | `"plan"` | `"autopilot"`), `reasoningEffort` (`""` or model-supported level), `contextTier` (`""` | `"default"` | `"long_context"`)
  - `overrideModels` (string[], source model IDs allowed to be overridden), `unmatchedModelBehavior` (`"protect"` | `"override"`, default `"protect"`)
  - `enableLogging` (boolean, default `false`), `receiptRetentionDays` (integer `1`..`365`, default `14`), `language` (`"auto"` | `"en"` | `"zh"`, default `"auto"`)
  Use `""` for fields not overridden. Saved settings apply to future session starts/resumes and do not change the current session.
- `apply_once`: invoke **only** when the user explicitly asks to apply the saved configuration immediately to the current session (bypasses `applyOnStart`/`applyOnResume`).
