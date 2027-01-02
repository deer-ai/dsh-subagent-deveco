/**
 * Minimal ACP v1 protocol adapter for `deveco acp`. The shared
 * JsonRpcLineTransport owns framing and request correlation; this module owns
 * the ACP method calls, the one session/prompt per run, unattended
 * permission responses, and terminal-answer selection.
 *
 * Wire facts verified against DevEco Code (deveco) 0.3.1-stable, an
 * opencode-derived ACP server:
 * - `initialize` negotiates protocolVersion 1 and advertises no client
 *   capabilities (no fs/terminal/elicitation). The server reports
 *   `agentInfo` `{ name: "DevEco Code", version }` and `authMethods` that
 *   point at the CLI's own login flow.
 * - `session/new` returns `sessionId`, `configOptions` with ids `model`
 *   (select, values like `deveco/DeepSeek-V4.1-Flash-1214`), `effort`
 *   (select `low`/`medium`/`high`/`max`, category `thought_level`) and
 *   `mode` (select `build`/`goal`/`plan`/`ask`), plus `modes` with
 *   `availableModes` and `currentModeId`. There is no `permissionMode`
 *   config option: an unknown configId is rejected with JSON-RPC -32602
 *   (`Invalid params: unknown config option`).
 * - `session/set_config_option` returns the updated `configOptions` array.
 *   Model and effort options are per model; an unadvertised value is
 *   rejected with -32602.
 * - `session/prompt` takes the content array under the param name `prompt`.
 * - Assistant text streams as `session/update` notifications with
 *   sessionUpdate `agent_message_chunk` and a per-message `messageId`;
 *   thoughts stream separately as `agent_thought_chunk` (sometimes under
 *   the same messageId as the answer). `tool_call`, `tool_call_update`,
 *   `usage_update` and `available_commands_update` are non-answer traffic.
 * - `session/cancel` is a client NOTIFICATION (`notify`), not a request: a
 *   JSON-RPC request is rejected with -32601 (`Method not found`). After
 *   the notification the in-flight `session/prompt` resolves with
 *   `{ stopReason: 'refusal' }` and zeroed usage; it is treated as a local
 *   abort below.
 * - A server `session/request_permission` offers options with `kind`
 *   `allow_once` / `allow_always` / reject variants. Whether one arrives
 *   depends on the CLI's own permission configuration; when it does, the
 *   provider answers it from its unattended posture.
 *
 * @module @deer-ai/dsh-subagent-deveco/wire
 */

import { errorMessage } from '@deepseek-ai/dsh-error'
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol'

/** @type {readonly string[]} Product-level permission postures for unattended runs. */
export const DEVECO_PERMISSION_MODES = [
  'auto-approve',
  'deny',
]

/** Safe default for unattended runs: answer permission requests with an allow option. */
export const DEFAULT_DEVECO_PERMISSION_MODE = 'auto-approve'

/** @type {readonly string[]} DevEco Code session modes (config id `mode`). */
export const DEVECO_MODES = [
  'build',
  'goal',
  'plan',
  'ask',
]

/** Default session mode: the full agent that executes tools. */
export const DEFAULT_DEVECO_MODE = 'build'

const CLIENT_NAME = 'dsh-subagent-deveco'
const CLIENT_VERSION = '0.1.0'

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`subagent-deveco: ACP server returned invalid ${label}`)
  }
  return value
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function string(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`subagent-deveco: ACP server returned invalid ${label}`)
  }
  return value
}

/** @param {unknown} value */
function thrown(value) {
  return value instanceof Error ? value : new Error(String(value))
}

/** @param {AbortSignal} signal */
function abortError(signal) {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(`subagent-deveco: ACP request aborted: ${errorMessage(signal.reason)}`)
}

/**
 * @template T
 * @param {Promise<T>} pending
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
async function raceAbort(pending, signal) {
  if (signal.aborted) {
    void pending.catch(() => {})
    throw abortError(signal)
  }
  /** @type {(error: Error) => void} */
  let rejectAbort
  const aborted = new Promise((_, reject) => { rejectAbort = reject })
  const onAbort = () => { rejectAbort(abortError(signal)) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * One ACP connection and its single session/prompt.
 *
 * The class deliberately exposes no generic request surface. Supporting
 * another ACP method must first become part of the provider contract.
 */
export class DevecoAcpWire {
  /**
   * @param {import('node:stream').Readable} input
   * @param {import('node:stream').Writable} output
   * @param {string} permissionMode one of DEVECO_PERMISSION_MODES
   * @param {string} [model]
   * @param {string} [effort]
   * @param {string} [mode] one of DEVECO_MODES
   */
  constructor(input, output, permissionMode, model, effort, mode) {
    /** @type {import('node:stream').Readable} */
    this.input = input
    /** @type {string} */
    this.permissionMode = permissionMode
    /** @type {string|undefined} */
    this.model = model
    /** @type {string|undefined} */
    this.effort = effort
    /** @type {string} */
    this.mode = mode
    /** @type {JsonRpcLineTransport} */
    this.transport = new JsonRpcLineTransport(input, output)
    /** @type {PromiseWithResolvers<never>} */
    this.fatal = Promise.withResolvers()
    void this.fatal.promise.catch(() => {})
    /** @type {string|undefined} */
    this.sessionId = undefined
    /** @type {Array<Record<string, unknown>>} config options advertised by session/new */
    this.configOptions = []
    /** Ordered assistant message texts keyed by messageId (thoughts excluded). @type {Map<string, string>} */
    this.messages = new Map()
    /** @type {string|undefined} */
    this.diagnostic = undefined
    /** @type {string|undefined} bounded server-authored detail for a JSON-RPC error response. @type {string|undefined} */
    this.detail = undefined
    /** @type {boolean} */
    this.inputEnded = false
    /** @type {boolean} */
    this.terminalObserved = false
    /** @type {boolean} */
    this.closed = false

    this.transport.onRequest((method, params) => this.handleServerRequest(method, params))
    this.transport.onNotification((method, params) => {
      try {
        this.handleNotification(method, params)
      } catch (error) {
        this.fail(thrown(error))
      }
    })
    // Stable bound references so close() can detach exactly what start
    // attached.
    this._onInputError = this.onInputError.bind(this)
    this._onInputEnd = this.onInputEnd.bind(this)
    this._onOutputError = this.onOutputError.bind(this)
    this.input.on('error', this._onInputError)
    this.input.on('end', this._onInputEnd)
    output.on('error', this._onOutputError)
  }

  /** Start reading ACP frames. */
  start() {
    this.transport.start()
  }

  /**
   * Whether protocol output ended before a terminal prompt result.
   * @returns {boolean} `true` only for an early protocol close without a terminal result.
   */
  endedBeforeTerminal() {
    return this.inputEnded && !this.terminalObserved
  }

  /**
   * Perform the ACP initialize handshake.
   * @param {AbortSignal} signal - unpublished-start cancellation.
   */
  async initialize(signal) {
    await this.guarded(this.transport.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
    }, signal), signal)
  }

  /**
   * Open the run's private session, retain its identity, and remember the
   * config selects this account advertises. A configured model absent from
   * the `model` config option fails startup before any configuration
   * request is sent.
   * @param {string} cwd - selected child working directory.
   * @param {AbortSignal} signal - unpublished-start cancellation.
   */
  async startSession(cwd, signal) {
    const response = object(
      await this.guarded(this.transport.request('session/new', { cwd, mcpServers: [] }, signal), signal),
      'session/new response',
    )
    this.sessionId = string(response.sessionId, 'session/new session id')
    this.configOptions = Array.isArray(response.configOptions)
      ? response.configOptions.filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
      : []
    if (this.model !== undefined) {
      const options = this.configOptions
      if (Array.isArray(options)) {
        const modelOption = options.find((entry) =>
          entry !== null && typeof entry === 'object' && entry.id === 'model')
        const advertised = modelOption !== null && typeof modelOption === 'object'
          && Array.isArray(modelOption.options)
          ? modelOption.options
          : []
        if (advertised.length > 0) {
          const known = advertised.some((entry) =>
            entry !== null && typeof entry === 'object' && entry.value === this.model)
          if (!known) {
            throw new Error(
              `subagent-deveco: model "${this.model}" is not in the account's model directory (${advertised.length} models available)`,
            )
          }
        }
      }
    }
  }

  /**
   * Apply the configured session mode, model, and thinking effort before the
   * turn. Each is a startup request whose failure rejects the delegation.
   * Mode is applied first so the run executes in the requested agent; model
   * before effort because the advertised effort options depend on the
   * selected model.
   * @param {AbortSignal} signal - unpublished-start cancellation.
   */
  async configure(signal) {
    const sessionId = this.sessionId
    if (!DEVECO_MODES.includes(this.mode)) {
      throw new Error(`subagent-deveco: unsupported session mode "${this.mode}"`)
    }
    await this.guarded(this.transport.request('session/set_config_option', {
      sessionId,
      configId: 'mode',
      value: this.mode,
    }, signal), signal)
    if (this.model !== undefined) {
      await this.guarded(this.transport.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: this.model,
      }, signal), signal)
    }
    if (this.effort !== undefined) {
      // DevEco Code names its reasoning-effort select `effort`; its options
      // are per model (low/medium/high/max) and an unadvertised value is
      // rejected by the server with -32602.
      await this.guarded(this.transport.request('session/set_config_option', {
        sessionId,
        configId: 'effort',
        value: this.effort,
      }, signal), signal)
    }
  }

  /**
   * Set one session config option and refresh the cached `configOptions` when
   * the server echoes them back. Used by the settings probe to enumerate the
   * effort options each model advertises.
   * @param {string} configId
   * @param {unknown} value
   * @param {AbortSignal} signal
   * @returns {Promise<unknown>} the server's response, when it carries one.
   */
  async setConfigOption(configId, value, signal) {
    const sessionId = this.sessionId
    if (sessionId === undefined) {
      throw new Error('subagent-deveco: no session to set config option on')
    }
    const response = await this.guarded(this.transport.request('session/set_config_option', {
      sessionId,
      configId,
      value,
    }, signal), signal)
    if (response !== null && typeof response === 'object' && Array.isArray(response.configOptions)) {
      this.configOptions = response.configOptions
        .filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
    }
    return response
  }

  /**
   * Submit the one text-only task and wait for the terminal prompt result.
   * @param {readonly string[]} texts - already validated task text blocks.
   * @param {AbortSignal} signal - local cancellation for the published run.
   * @returns {Promise<{stopReason: string, category?: string}>}
   */
  async runPrompt(texts, signal) {
    const sessionId = this.sessionId
    const response = object(await this.guarded(
      this.transport.request('session/prompt', {
        sessionId,
        prompt: texts.map(text => ({ type: 'text', text })),
      }, signal),
      signal,
    ), 'session/prompt response')
    this.terminalObserved = true
    const stopReason = typeof response.stopReason === 'string' ? response.stopReason : 'unknown'
    switch (stopReason) {
      case 'end_turn':
        return { stopReason: 'completed' }
      case 'max_tokens':
        return { stopReason: 'max-tokens', category: 'limit' }
      case 'max_turn_requests':
        return { stopReason: 'error', category: 'limit' }
      case 'cancelled':
        return { stopReason: 'aborted' }
      case 'refusal':
        // DevEco Code 0.3.1 reports a locally cancelled turn as `refusal`
        // with zeroed usage; the local abort signal is authoritative.
        return signal.aborted
          ? { stopReason: 'aborted' }
          : { stopReason: 'refusal', category: 'product-error' }
      default:
        return { stopReason: 'error', category: 'invalid-result' }
    }
  }

  /**
   * Best-effort remote cancellation of the in-flight prompt. DevEco Code
   * implements `session/cancel` as a client notification; sending it as a
   * request would fail with -32601. Local settlement and process teardown
   * remain authoritative when the child no longer accepts protocol messages.
   */
  cancel() {
    if (this.sessionId === undefined || this.closed) return
    try {
      this.transport.notify('session/cancel', { sessionId: this.sessionId })
    } catch (_transportClosed) {
      // Local settlement and teardown own the outcome.
    }
  }

  /**
   * The last non-empty assistant message observed for this prompt, preserving
   * exact bytes. Thoughts never count as the answer.
   * @returns {Array<{type: 'text', text: string}>}
   */
  collectOutput() {
    let selected
    for (const text of this.messages.values()) {
      if (text.trim().length > 0) selected = text
    }
    return selected !== undefined ? [{ type: 'text', text: selected }] : []
  }

  /**
   * The latest safe unattended permission fact observed for this run.
   * @returns {string|undefined}
   */
  collectDiagnostic() {
    return this.diagnostic
  }

  /**
   * A bounded, single-line server-authored message from the latest JSON-RPC
   * error response (for example an invalid model or an account balance error),
   * suitable for a failure diagnostic. Transport and stream errors are not
   * surfaced here.
   * @returns {string|undefined}
   */
  safeDetail() {
    return this.detail
  }

  /** @param {unknown} error */
  observeError(error) {
    if (!(error instanceof JsonRpcResponseError) || typeof error.message !== 'string') return
    // Strip control characters and bound the length so a server message cannot
    // break the diagnostic frame or balloon the tool result.
    const cleaned = error.message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
    if (cleaned.length === 0) return
    this.detail = cleaned.length > 500 ? `${cleaned.slice(0, 497)}...` : cleaned
  }

  /** Detach JSON-RPC listeners and reject outstanding requests. Idempotent. */
  close() {
    if (this.closed) return
    this.closed = true
    this.input.off('error', this._onInputError)
    this.input.off('end', this._onInputEnd)
    this.transport.close()
  }

  /**
   * @template T
   * @param {Promise<T>} pending
   * @param {AbortSignal} signal
   * @returns {Promise<T>}
   */
  async guarded(pending, signal) {
    const withFatal = Promise.race([this.fatal.promise, pending])
    try {
      return await raceAbort(withFatal, signal)
    } catch (error) {
      this.observeError(error)
      throw error
    }
  }

  /** @param {Error} error */
  fail(error) {
    this.fatal.reject(error)
  }

  /** @param {Error} error */
  onInputError(error) {
    this.fail(error)
  }

  /** @param {Error} error */
  onOutputError(error) {
    this.fail(error)
  }

  onInputEnd() {
    this.inputEnded = true
    this.fail(new Error('subagent-deveco: ACP protocol stream closed'))
  }

  /**
   * @param {'approved'|'denied'} decision
   * @param {string} detail
   */
  recordPermissionDecision(decision, detail) {
    this.diagnostic = `DevEco Code unattended decision (mode: ${this.permissionMode}; decision: ${decision}): ${detail}`
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @returns {Promise<unknown>}
   */
  handleServerRequest(method, params) {
    try {
      if (method === 'session/request_permission') {
        if (this.sessionId !== undefined && params.sessionId !== this.sessionId) {
          throw new Error('subagent-deveco: ACP permission request referenced another session')
        }
        if (this.permissionMode === 'deny') {
          this.recordPermissionDecision('denied', 'the provider denies tool permissions in unattended mode')
          return Promise.resolve({ outcome: { outcome: 'cancelled' } })
        }
        const options = params.options
        // Select an allow option by its advertised kind rather than trusting
        // option order; anything that is not an allow option is not granted.
        const allowed = Array.isArray(options)
          ? options.filter((entry) => entry !== null
            && typeof entry === 'object'
            && (entry.kind === 'allow_once' || entry.kind === 'allow_always'))
          : []
        const first = allowed.find(entry => entry.kind === 'allow_once') ?? allowed[0]
        const optionId = first !== undefined && typeof first.optionId === 'string' ? first.optionId : undefined
        if (optionId === undefined) {
          this.recordPermissionDecision('denied', 'the server offered no selectable allow option')
          return Promise.resolve({ outcome: { outcome: 'cancelled' } })
        }
        const name = typeof first.name === 'string' ? first.name : optionId
        this.recordPermissionDecision('approved', `selected "${name}" without an interactive user`)
        return Promise.resolve({ outcome: { outcome: 'selected', optionId } })
      }
      // No fs/terminal/elicitation client capabilities are advertised; any
      // other server request is a protocol violation for this provider.
      throw new Error(`subagent-deveco: unsupported ACP request ${JSON.stringify(method)}`)
    } catch (error) {
      const normalized = thrown(error)
      this.fail(normalized)
      return Promise.reject(normalized)
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   */
  handleNotification(method, params) {
    if (method !== 'session/update') return
    if (this.sessionId !== undefined && params.sessionId !== this.sessionId) return
    const update = object(params.update, 'session/update update')
    if (update.sessionUpdate === 'agent_message_chunk') {
      const messageId = string(update.messageId, 'agent_message_chunk message id')
      const content = object(update.content, 'agent_message_chunk content')
      if (content.type !== 'text' || typeof content.text !== 'string') {
        // Non-text chunks (for example image payloads) are not part of the
        // one-shot text answer; skip them instead of failing the run.
        return
      }
      this.messages.set(messageId, (this.messages.get(messageId) ?? '') + content.text)
      return
    }
    // agent_thought_chunk, tool_call, tool_call_update, plan,
    // config_option_update, current_mode_update, available_commands_update,
    // session_info_update, usage_update: non-answer traffic; the last
    // non-empty assistant message stays the answer authority. Unknown
    // forward-compat variants are tolerated.
  }
}

/** True when a wire rejection is a JSON-RPC error response from DevEco Code. */
export function isJsonRpcResponseError(error) {
  return error instanceof JsonRpcResponseError
}
