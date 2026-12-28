---
description: "The one-shot DevEco Code subagent provider for users and maintainers choosing a delegation backend, installing a Profile bundle, or configuring an unattended DevEco Code delegation."
kind: "package-bundle"
---

# @deer-ai/dsh-subagent-deveco

English | [中文](README.zh.md)

## Summary

Install `@deer-ai/dsh-subagent-deveco` into a Profile when delegated work should run in a genuine, unattended DevEco Code session in the parent Session's workspace. Each delegation spawns a fresh `deveco acp` (ACP v1 over stdio) for one self-contained text task and returns only the selected answer or a safe failure diagnostic. The locally signed-in `deveco` CLI stays authoritative for authentication, so this provider creates no DSH credential, while `permissionMode` chooses how any unattended permission request is answered. The bundle registers the provider and adds its delegation tool as a global tool.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Known limitations and deferred work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Enable **DevEco Code Subagent** in the Web or Desktop Plugins page when a task should be delegated to the model behind the local DevEco Code CLI login.

### Prerequisites

The local `deveco` CLI must be installed and signed in (verified against 0.3.1-stable). DevEco Code is an opencode-derived agent CLI: login and configuration live in `~/.config/deveco` (opencode-compatible layout), and the model directory is served by the CLI itself — check it with `deveco models`.

The provider resolves this machine's install automatically, in order:

1. `DEVECO_HOME` pointing at a package root;
2. the Volta tools layout (`%LOCALAPPDATA%\Volta\tools\shared\@deveco\deveco-code` on Windows, `~/.volta/tools/shared/@deveco/deveco-code` elsewhere);
3. the npm global layout (`%APPDATA%\npm\node_modules\@deveco\deveco-code` on Windows, `~/.npm-global` or `/usr/local/lib/node_modules` elsewhere);
4. a `DEVECO_BIN_PATH` binary, matching the official `bin/deveco` launcher's own override.

The launch plan runs the package's official `bin/deveco` launcher with Node (`node <launcher> acp`); the launcher selects the native binary, including the baseline variant when AVX2 is missing. Shell shims such as `deveco.cmd`/`deveco.ps1` cannot be used directly — the subprocess seam spawns argv without a shell. Override with `command` (absolute path to the native executable, the `bin/deveco` launcher, or another JavaScript entry) and, for JavaScript entries, `node`.

### Install the bundle

Enabling the bundle installs the package through the normal bundle installer and selects its profile layer. That layer registers the `deveco` provider and adds `subagent_deveco` as a global tool to every Agent; no child process starts before a delegation occurs. Restart only when the installer says a restart is needed.

Disabling deselects the layer and keeps the installed package. Enabling or disabling registers or removes the global tool in the running Host, so live Agents see the change on their next request.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `providerName` | `deveco` | Non-empty registry name on `ctx.subagents`; each mounted instance needs a unique value |
| `command` | this machine's install (see Prerequisites) | Absolute path to the native deveco executable, the `bin/deveco` launcher, or a JavaScript entry. Shell shims such as `.cmd`/`.ps1` are rejected |
| `node` | the Host Node | Node executable used when `command` points at a JavaScript entry |
| `model` | DevEco Code's own default | Optional model fixed for every run of this provider instance, e.g. `deveco/DeepSeek-V4.1-Flash-1214`; validated against the account model directory |
| `effort` | the model's default | Optional thinking effort (`low` / `medium` / `high` / `max`), validated against the selected model |
| `mode` | `build` | DevEco Code session mode fixed for every run: `build` (full agent), `goal` (goal-driven), `plan` (read-only planning), `ask` (HarmonyOS Q&A, read-only) |
| `permissionMode` | `auto-approve` | Unattended posture for server `session/request_permission` offers |
| `env` | `{}` | Explicit child environment layered over the credential-scrubbed parent environment |
| `disposeGraceMs` | `3000` | Grace between subprocess termination tiers of the shared managed range |

| `permissionMode` value | Behaviour |
|---|---|
| `auto-approve` | Answers every permission offer with its `allow_once` option (falling back to `allow_always` or any allow-kind option); offers with no allow option are cancelled |
| `deny` | Denies every server permission request, so runs needing permissions are denied |

DevEco Code exposes no `permissionMode` config option — unlike MiniMax Code — so the posture is answered client-side on the ACP channel. Whether a request even arrives depends on the CLI's own permission configuration.

The configured `model` is checked against the `model` config option returned by `session/new`; if it is not in the account directory the run fails during startup instead of silently falling back. The configured `effort` is sent through the `effort` config option, which the server validates against the options advertised for the selected model; an unadvertised level fails during startup. The mode is applied first, then the model, then the effort.

### Exposed tool

The bundle inserts the Host row `tool-subagent-deveco`, so `subagent_deveco` is a global tool visible to every preset, including minimal. Later user patches can configure or disable that row by id. To mount the provider and tool without selecting the bundle layer, insert the same rows in `cordis.patch.yml`:

```yaml
- insert:
    - id: subagent-deveco
      name: '@deer-ai/dsh-subagent-deveco'
    - id: tool-subagent-deveco
      name: '@deepseek-ai/dsh-tool-subagent'
      config:
        provider: deveco
        toolName: subagent_deveco
        maxDepth: provider-managed
```

The tool returns the subagent name when it accepts the task and delivers the result to the parent Agent on completion. Each external activation runs once and accepts no further input or resumption.

### What you get

The completion notification carries the last non-empty assistant message produced by DevEco Code, or a stop reason plus an optional safe diagnostic. DevEco Code runs its own agent loop and tools, so its reasoning, tool activity and raw stderr never enter the parent Session; only the final answer is returned. No local child session is created.

### Failure and recovery

Startup failures happen before the run is published and reject the delegation with a fixed diagnostic naming the stage (`initialize`, `session-start`, `configure`, `prompt`, `process` or `teardown`) and a coarse category. Product-level messages that DevEco Code returns in JSON-RPC error responses (for example a model outside the directory or an invalid effort level) are flattened to one line, bounded in length, and appended to the diagnostic; raw protocol text stays on Host stderr. Cancelled runs settle as `aborted`; a turn that completes without a non-empty answer settles as an error.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation details — click to expand</summary>

This section explains how the provider drives `deveco acp` and where the observable behaviour comes from; the full contract is in [Use this package](#use-this-package).

### Design concept

- **A fresh process and session per run.** Every run starts a new ACP server and opens one session for one prompt; there is no resumption, continuation or pooling.
- **CLI login is authoritative.** The provider creates no credential and adds no API key; it reuses the account already signed in to the local CLI, including that account's model directory.
- **Unattended by default.** Runs never prompt the user: the `auto-approve` posture answers server permission requests with an allow option, and `deny` cancels them. Any other server request fails the run.

### Source map

| File | Role |
|---|---|
| [`lib/index.js`](lib/index.js) | Plugin entry: config schema, install discovery, provider registration |
| [`lib/run.js`](lib/run.js) | Run lifecycle: launch-plan resolution, spawn, publication, settlement, cancellation, disposal |
| [`lib/wire.js`](lib/wire.js) | Minimal ACP v1 JSON-RPC protocol implementation |
| [`cordis.patch.yml`](cordis.patch.yml) | Profile layer registering the provider and contributing the delegation tool |

### Run flow

Start accepts only a non-empty sequence of text blocks and uses the child working directory selected by the subagent service. It spawns `node <bin/deveco> acp` there through the subprocess seam, performs the `initialize` handshake, opens a session with `session/new`, and then sets `mode`, `model` and `effort` in that order. Only after every one of those steps succeeds is the run published; any earlier failure rejects the delegation with a safe diagnostic.

A published run sends exactly one `session/prompt` and aggregates `agent_message_chunk` updates by `messageId`. The last non-empty assistant message is the answer authority; thought chunks, tool traffic and non-text chunks are never selected. Terminal `stopReason` values map to `completed`, `max-tokens`, `refusal`, `aborted` or error (`max_turn_requests` also maps to error with the `limit` category). Cancellation sends `session/cancel` as a notification before terminating the managed process range.

### Protocol facts

Verified against DevEco Code (deveco) 0.3.1-stable, an opencode-derived ACP server:

- `initialize` negotiates protocolVersion 1; the server reports `agentInfo` `{ name: "DevEco Code", version }` and `authMethods` pointing at the CLI's own login flow.
- `session/new` returns `sessionId`, `configOptions` (ids `model`, `effort`, `mode`) and `modes` (`availableModes`, `currentModeId`). There is no `models.availableModels` field; model validation uses the `model` option's `options[].value`.
- `session/set_config_option` takes config ids `mode` / `model` / `effort` and returns the updated `configOptions` array; an unknown config id (including `permissionMode`) is rejected with JSON-RPC `-32602` (`Invalid params: unknown config option`).
- `session/prompt` takes the content array under the param name `prompt`. Assistant text streams as `session/update` notifications with `sessionUpdate` `"agent_message_chunk"` and a per-message `messageId`; thoughts stream as `"agent_thought_chunk"` (sometimes under the same messageId). `tool_call`, `tool_call_update`, `usage_update` and `available_commands_update` are non-answer traffic.
- `session/cancel` is a client notification, not a request: sending it as a request is rejected with `-32601` (`Method not found`). After the notification, the in-flight `session/prompt` resolves with `{ stopReason: "refusal" }` and zeroed usage; the provider maps it to `aborted` when the cancellation was local.
- A server `session/request_permission` offers options with `kind` values `allow_once` / `allow_always` (plus reject variants). Whether one arrives depends on the CLI's own permission configuration; on a default local install, simple tool use (for example a shell command) completed without any offer. The `auto-approve` posture selects an allow option by kind; `deny` replies `cancelled`.

</details>

-----

<a id="known-limitations-and-deferred-work"></a>
## Known limitations and deferred work

- **Delegation only.** DevEco Code models cannot be selected as the primary Session model. DevEco Code runs its own agent loop, so DSH does not see its per-tool steps; only the final answer returns to the parent Session.
- **One model per instance.** The directory binds subagent model selection to DSH's own LLM providers, so an external provider cannot offer per-call model selection. To expose multiple models, mount multiple instances with different `providerName` and tool names.
- **Requires local login.** Delegation fails during startup when the CLI is missing, not signed in, or the configured model is outside the account directory. Runtime errors such as insufficient account balance are returned as an error diagnostic at the prompt stage.
- **Actual permission prompts depend on the CLI's own policy.** The plugin answers ACP-level requests as described above; the local `~/.config/deveco` permission configuration decides whether any arrive.
- **Not an LLM provider bridge.** Registering these models in the DSH main-model selector requires a different mechanism (for example the sibling `@deer-ai/dsh-connect-deveco` relay); that approach is deliberately out of scope for this provider.
