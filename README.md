# copilot-startup-overrides

A standard GitHub Copilot Agent Plugin that applies one-shot `model`, `mode`, `reasoningEffort`, and `contextTier` overrides when a session starts or resumes, configured via a built-in side-panel canvas.

- **One-shot**: applies at most once per startup/resume lifecycle; manual switches afterward are always respected.
- **Model protection**: protects explicitly chosen models by default (`unmatchedModelBehavior: "protect"`).
- **Canvas UI & i18n**: run `/startup-overrides` to open the settings panel; English & Chinese UI with automatic system/app language detection and instant switching.
- **Safe defaults**: disabled out of the box, with all override fields unset.

## Install

```bash
copilot plugin install zzy0302/copilot-startup-overrides
```

- Update: `copilot plugin update startup-overrides`
- Uninstall: `copilot plugin uninstall startup-overrides`

Config is stored at `$COPILOT_HOME/extensions/startup-overrides/artifacts/config.json` (default `~/.copilot/extensions/startup-overrides/artifacts/config.json`) and preserved across updates.

<details>
<summary>Alternative: standalone / offline extension install</summary>

Use only one installation method per machine (do not install alongside the plugin).

- **Offline single file**: download `extension.mjs` from [Releases](https://github.com/zzy0302/copilot-startup-overrides/releases) into `~/.copilot/extensions/startup-overrides/extension.mjs` and reload extensions.
- **Local checkout (Windows)**: run `.\install.ps1`.

</details>

## Usage

Run `/startup-overrides` in Copilot App (or ask Copilot to open the `startup-overrides` canvas).

- **Save**: applies to future session starts/resumes without changing the current session.
- **Apply once**: immediately tests saved settings in the current session.

## Configuration

| Field | Default | Values |
| --- | --- | --- |
| `enabled` | `false` | `true` / `false` |
| `applyOnStart` / `applyOnResume` | `true` / `false` | Trigger on new session / resume |
| `model` | `""` | `""`, `"auto"`, `"fusion"`, or model ID |
| `autoTier` / `fusionTier` | `""` / `""` | Tier ID (mutually exclusive) |
| `mode` | `""` | `""`, `"interactive"`, `"plan"`, `"autopilot"` |
| `reasoningEffort` | `""` | Model-supported effort level |
| `contextTier` | `""` | `""`, `"default"`, `"long_context"` |
| `overrideModels` | `[]` | Source model IDs allowed to be overridden |
| `unmatchedModelBehavior` | `"protect"` | `"protect"` or `"override"` |
| `enableLogging` | `false` | Emit session timeline logs |
| `receiptRetentionDays` | `14` | `1`–`365` days |
| `language` | `"auto"` | `"auto"`, `"en"`, `"zh"` |

## Development

```powershell
node --test tests\startup.test.mjs
node scripts\build-single-file.mjs
```

Plugin layout: `plugin.json` (manifest), `skills/startup-overrides/SKILL.md` (slash command skill), and `com.github.copilot/extensions/startup-overrides/` (eager extension & canvas).


