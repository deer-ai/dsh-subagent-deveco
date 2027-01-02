/**
 * One-shot DevEco Code child lifecycle: spawn the real `deveco acp` through
 * the subprocess seam, publish only after initialization, session creation and
 * configuration, flatten post-publication failures into results, and dispose
 * to whole-range quiescence.
 *
 * @module @deer-ai/dsh-subagent-deveco/run
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  settleRunResult,
  subprocessRunHandle,
} from '@deepseek-ai/dsh-subagent'
import { DevecoAcpWire, DEFAULT_DEVECO_PERMISSION_MODE, DEFAULT_DEVECO_MODE } from './wire.js'

/** Default grace between subprocess termination tiers. */
export const DEFAULT_DISPOSE_GRACE_MS = 3_000

/**
 * File name of the native binary the package's postinstall copies beside the
 * launcher (`bin/deveco.exe` on every platform): a hard copy of the platform
 * variant already selected for this machine at install time, baseline build
 * included. Spawning it directly keeps the child on the Host's hidden-console
 * launch path; the Node launcher would re-spawn the binary as its own
 * `stdio: 'inherit'` child, which allocates a visible console on Windows
 * because the launcher process has none.
 */
export const DEVECO_NATIVE_BINARY = 'deveco.exe'

/**
 * @typedef {{
 *   stage: 'initialize'|'session-start'|'configure'|'prompt'|'process'|'teardown',
 *   category: 'unknown'|'process'|'transport'|'product-error'|'invalid-result'|'limit',
 *   httpStatus?: number,
 *   outcome?: {exitCode?: number|null, signal?: string|null},
 *   detail?: string
 * }} DevecoFailureFacts
 */

/**
 * @param {DevecoFailureFacts} facts
 * @returns {string}
 */
function failureDiagnostic(facts) {
  const fields = [
    'product: DevEco Code',
    `stage: ${facts.stage}`,
    `category: ${facts.category}`,
  ]
  if (facts.httpStatus !== undefined) {
    fields.push(`HTTP status: ${facts.httpStatus}`)
  }
  if (facts.outcome !== undefined && facts.outcome !== null) {
    if (facts.outcome.exitCode !== null && facts.outcome.exitCode !== undefined) {
      fields.push(`exit code: ${facts.outcome.exitCode}`)
    }
    if (facts.outcome.signal !== null && facts.outcome.signal !== undefined) {
      fields.push(`signal: ${facts.outcome.signal}`)
    }
  }
  const base = `Product subagent failure (${fields.join('; ')})`
  return facts.detail === undefined ? base : `${base}: ${facts.detail}`
}

/** Fixed safe startup facts for an unpublished Host failure. */
export class DevecoRunFailure extends Error {
  /**
   * @param {DevecoFailureFacts} facts
   * @param {unknown} [cause]
   */
  constructor(facts, cause) {
    super(`subagent-deveco: ${failureDiagnostic(facts)}`, cause === undefined ? undefined : { cause })
    this.name = 'DevecoRunFailure'
    this.facts = facts
  }
}

/**
 * Hide an unpublished Host failure behind fixed safe startup facts.
 * @param {unknown} cause
 * @returns {Error}
 */
export function devecoStartupFailure(cause) {
  return new DevecoRunFailure({ stage: 'initialize', category: 'unknown' }, cause)
}

/**
 * Candidate package roots holding an installed `@deveco/deveco-code`, in
 * priority order. The install is npm-shape (`bin/deveco` launcher plus a
 * platform package under `node_modules/@deveco`); the launcher resolves the
 * native binary itself, so the root is enough to build a launch plan.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
export function devecoInstallRoots(env = process.env) {
  const roots = []
  if (env.DEVECO_HOME) roots.push(env.DEVECO_HOME)
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA
    if (localAppData) {
      roots.push(join(localAppData, 'Volta', 'tools', 'shared', '@deveco', 'deveco-code'))
    }
    const appData = env.APPDATA
    if (appData) {
      roots.push(join(appData, 'npm', 'node_modules', '@deveco', 'deveco-code'))
    }
  } else {
    const home = env.HOME || homedir()
    roots.push(
      join(home, '.volta', 'tools', 'shared', '@deveco', 'deveco-code'),
      join(home, '.npm-global', 'lib', 'node_modules', '@deveco', 'deveco-code'),
      '/usr/local/lib/node_modules/@deveco/deveco-code',
    )
  }
  return roots
}

/**
 * The deveco binary override honored by the official `bin/deveco` launcher:
 * a direct absolute path to the native executable.
 * @param {NodeJS.ProcessEnv} env
 * @returns {string|undefined}
 */
export function devecoBinPath(env = process.env) {
  return typeof env.DEVECO_BIN_PATH === 'string' && env.DEVECO_BIN_PATH.length > 0
    ? env.DEVECO_BIN_PATH
    : undefined
}

/**
 * Resolve the default launch plan for this machine's deveco install:
 * `{ prefixArgs, entry }` where the child argv is
 * `[...prefixArgs, entry, 'acp']`. Prefers the native binary postinstall
 * copies to `bin/deveco.exe` of an installed package (the platform variant
 * already selected for this machine, baseline included); falls back to the
 * official `bin/deveco` launcher run with Node, then to a `DEVECO_BIN_PATH`
 * binary. Returns `undefined` when no install is found.
 * @param {{env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, node?: string, roots?: string[], exists?: typeof existsSync}} [options]
 * @returns {{prefixArgs: string[], entry: string}|undefined}
 */
export function defaultDevecoLaunch(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const node = options.node ?? process.execPath
  const exists = options.exists ?? existsSync
  const roots = options.roots ?? devecoInstallRoots(env)
  for (const root of roots) {
    const native = join(root, 'bin', DEVECO_NATIVE_BINARY)
    if (exists(native)) {
      return { prefixArgs: [], entry: native }
    }
    const launcher = join(root, 'bin', platform === 'win32' ? 'deveco' : 'deveco')
    if (exists(launcher)) {
      return { prefixArgs: [node], entry: launcher }
    }
  }
  const binary = devecoBinPath(env)
  if (binary !== undefined && exists(binary)) {
    return { prefixArgs: [], entry: binary }
  }
  return undefined
}

/**
 * Whether a file is a Node script by its shebang line.
 * @param {string} file
 * @param {{readFile?: typeof readFileSync}} [options]
 * @returns {boolean}
 */
export function isNodeScript(file, options = {}) {
  const readFile = options.readFile ?? readFileSync
  let head
  try {
    head = readFile(file, 'utf8')
  } catch (_unreadable) {
    return false
  }
  return head.slice(0, 2).startsWith('#!')
}

/**
 * When `command` names a Node entry (the package launcher or another script),
 * the native binary postinstall places beside it is the better spawn target:
 * it keeps the Host's hidden-console launch semantics (the launcher's own
 * `stdio: 'inherit'` child allocates a visible console on Windows). Entries
 * without that sibling resolve unchanged.
 * @param {string} command
 * @param {{exists?: typeof existsSync}} [options]
 * @returns {{prefixArgs: string[], entry: string}|undefined}
 */
function siblingNativeLaunch(command, options = {}) {
  const exists = options.exists ?? existsSync
  const candidate = join(dirname(command), DEVECO_NATIVE_BINARY)
  return exists(candidate) ? { prefixArgs: [], entry: candidate } : undefined
}

/**
 * Normalize a configured `command` (absolute path to the native deveco
 * executable, the official `bin/deveco` launcher, or a JavaScript entry) into
 * a launch plan. A launcher or script entry with the postinstall native
 * binary beside it resolves to that binary.
 * @param {string} command
 * @param {string|undefined} node override used for a JavaScript entry
 * @param {{readFile?: typeof readFileSync, exists?: typeof existsSync}} [options]
 * @returns {{prefixArgs: string[], entry: string}}
 */
export function resolveDevecoLaunch(command, node, options = {}) {
  const ext = extname(command).toLowerCase()
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return siblingNativeLaunch(command, options)
      ?? { prefixArgs: [node ?? process.execPath], entry: command }
  }
  if (ext === '.cmd' || ext === '.bat' || ext === '.ps1' || ext === '.sh') {
    // The subprocess seam spawns argv directly without a shell, so installer
    // shims cannot be executed. Point `command` at the package launcher or
    // the native binary instead.
    throw new Error(
      `subagent-deveco: command "${command}" is a shell shim; pass the absolute path to bin/deveco or the native deveco executable`,
    )
  }
  if (ext === '') {
    // `bin/deveco` (launcher) is extensionless on every platform; a native
    // binary is not. A shebang marks the launcher.
    if (isNodeScript(command, options)) {
      return siblingNativeLaunch(command, options)
        ?? { prefixArgs: [node ?? process.execPath], entry: command }
    }
    return { prefixArgs: [], entry: command }
  }
  return { prefixArgs: [], entry: command }
}

/** True when the entry is a script that needs a JavaScript runtime. */
export function needsNodeRuntime(entry) {
  const ext = extname(entry).toLowerCase()
  return ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === ''
}

/**
 * Fully resolved inputs for one `deveco acp` run.
 * @typedef {{
 *   cwd: string,
 *   command: {prefixArgs: string[], entry: string},
 *   model?: string,
 *   effort?: string,
 *   mode: string,
 *   permissionMode: string,
 *   env: Record<string, string>,
 *   disposeGraceMs: number,
 *   spawn: (spec: any) => any,
 *   onError?: (error: Error, stopReason: string) => void
 * }} DevecoRunSpec
 */

/**
 * @param {unknown} value
 * @returns {Error}
 */
function thrown(value) {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * Validate and preserve the one-shot task before crossing the process
 * boundary.
 * @param {readonly Array<{type: string, text?: string}>} prompt
 * @returns {string[]} the exact non-empty text block sequence.
 */
export function textTask(prompt) {
  if (prompt.length === 0) {
    throw new Error('subagent-deveco: the one-shot task must contain only text blocks')
  }
  const texts = []
  for (const block of prompt) {
    if (block.type !== 'text') {
      throw new Error('subagent-deveco: the one-shot task must contain only text blocks')
    }
    texts.push(block.text)
  }
  if (texts.every(text => text.trim().length === 0)) {
    throw new Error('subagent-deveco: the one-shot task must not be empty')
  }
  return texts
}

/**
 * Close the private wire, terminate the managed range, and wait for the
 * subprocess owner to prove it is quiescent.
 * @param {DevecoAcpWire} wire
 * @param {any} child
 */
async function disposeDevecoChild(wire, child) {
  wire.close()
  /** @type {{exitCode?: number|null, signal?: string|null}|undefined} */
  let outcome
  void child.done.then(
    (value) => { outcome = value },
    () => {},
  )
  try {
    child.stdin?.end()
  } catch (_stdinAlreadyClosed) {
    // A concurrently closed stdin does not change range ownership below.
  }
  child.terminate()
  try {
    await child.waitForExit()
  } catch (error) {
    throw new DevecoRunFailure({ stage: 'teardown', category: 'unknown', outcome }, thrown(error))
  }
  await child.done.catch(() => {})
}

/**
 * Build child argv from the launch plan.
 * @param {{prefixArgs: string[], entry: string}} command
 * @returns {string[]}
 */
export function devecoArgv(command) {
  return [...command.prefixArgs, command.entry, 'acp']
}

/**
 * Start the real `deveco acp` child and publish its one-shot run.
 * @param {{prompt: readonly Array<{type: string, text?: string}>, cwd: string, signal: AbortSignal}} request
 * @param {DevecoRunSpec} spec
 * @returns {Promise<import('@deepseek-ai/dsh-subagent').SubagentRun>}
 */
export async function startDevecoRun(request, spec) {
  const texts = textTask(request.prompt)
  if (request.signal.aborted) {
    throw new Error('subagent-deveco: request was aborted before ACP server startup')
  }
  if (!existsSync(spec.command.entry)) {
    throw new DevecoRunFailure({
      stage: 'initialize',
      category: 'process',
    }, new Error(
      `subagent-deveco: deveco entry not found at ${spec.command.entry}; install the deveco CLI or set the plugin's command config`,
    ))
  }
  for (const binary of spec.command.prefixArgs) {
    if (!existsSync(binary)) {
      throw new DevecoRunFailure({
        stage: 'initialize',
        category: 'process',
      }, new Error(`subagent-deveco: deveco runtime not found at ${binary}`))
    }
  }

  let child
  try {
    child = spec.spawn({
      argv: devecoArgv(spec.command),
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: spec.disposeGraceMs,
      env: spec.env,
    })
  } catch (error) {
    throw new DevecoRunFailure({ stage: 'initialize', category: 'process' }, thrown(error))
  }

  const wire = new DevecoAcpWire(
    child.stdout,
    child.stdin,
    spec.permissionMode,
    spec.model,
    spec.effort,
    spec.mode,
  )
  const onStderr = (chunk) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    try {
      // Synchronous fd forwarding preserves byte order without owning a
      // backpressure queue.
      writeFileSync(process.stderr.fd, bytes)
    } catch (_hostStderrWriteFailed) {
      // Host stderr is an observation sink, not a child-run failure authority.
    }
  }
  const onStderrError = () => {
    // Stderr observation is auxiliary. JSON-RPC and child.done remain the
    // only terminal authorities if the diagnostic stream itself fails.
  }
  child.stderr?.on('data', onStderr)
  child.stderr?.on('error', onStderrError)
  /** @returns {Promise<void>} */
  const disposeProcess = async () => {
    try {
      await disposeDevecoChild(wire, child)
      // Let stderr already queued by the process close reach the Host before
      // its forwarding listeners are detached.
      await new Promise((resolve) => { setImmediate(resolve) })
    } finally {
      child.stderr?.off('data', onStderr)
      child.stderr?.off('error', onStderrError)
    }
  }

  /** @type {DevecoFailureFacts|undefined} */
  let processFailureFacts
  const processFailure = child.done.then(
    (outcome) => {
      processFailureFacts = { stage: 'process', category: 'process', outcome }
      throw new DevecoRunFailure(processFailureFacts)
    },
    (error) => {
      processFailureFacts = { stage: 'process', category: 'unknown' }
      throw new DevecoRunFailure(processFailureFacts, thrown(error))
    },
  )
  // A normal post-result dispose also closes the process. Keep its expected
  // late rejection observed when the terminal result settles first.
  processFailure.catch(() => {})

  const runAbort = new AbortController()
  const requestCancel = () => {
    if (runAbort.signal.aborted) return
    runAbort.abort(new Error('subagent-deveco: run cancelled locally'))
    wire.cancel()
  }
  const onAbort = () => { requestCancel() }
  request.signal.addEventListener('abort', onAbort, { once: true })

  let startupStage = /** @type {'initialize'|'session-start'|'configure'} */ ('initialize')
  try {
    wire.start()
    await Promise.race([wire.initialize(request.signal), processFailure])
    startupStage = 'session-start'
    await Promise.race([wire.startSession(spec.cwd, request.signal), processFailure])
    startupStage = 'configure'
    await Promise.race([wire.configure(request.signal), processFailure])
  } catch (error) {
    request.signal.removeEventListener('abort', onAbort)
    const cancelledBeforeCleanup = runAbort.signal.aborted
    if (!(error instanceof DevecoRunFailure) && !cancelledBeforeCleanup) {
      // Node reports stdout EOF before the child close that owns its outcome.
      await new Promise((resolve) => { setImmediate(resolve) })
    }
    const failure = new DevecoRunFailure({
      stage: startupStage,
      category: 'unknown',
      ...(wire.safeDetail() === undefined ? {} : { detail: wire.safeDetail() }),
      outcome: error instanceof DevecoRunFailure
        ? error.facts.outcome
        : processFailureFacts?.outcome,
    }, thrown(error))
    try {
      await disposeProcess()
    } catch (disposeError) {
      const cleanupFailure = thrown(disposeError)
      throw new AggregateError(
        [failure, cleanupFailure],
        `${failure.message}; ${cleanupFailure.message}`,
      )
    }
    if (cancelledBeforeCleanup) {
      throw new Error('subagent-deveco: request was aborted before run publication')
    }
    try {
      request.signal.throwIfAborted()
    } catch {
      throw new Error('subagent-deveco: request was aborted before run publication')
    }
    throw failure
  }

  const collectOutput = () => wire.collectOutput()
  /** @type {string|undefined} */
  let diagnostic
  /**
   * @param {DevecoFailureFacts} facts
   * @returns {string}
   */
  const recordFailureDiagnostic = (facts) => {
    const failure = failureDiagnostic(facts)
    const permission = wire.collectDiagnostic()
    diagnostic = permission === undefined
      ? failure
      : `${failure}\n${permission}`
    return diagnostic
  }
  /**
   * @param {DevecoFailureFacts} facts
   * @returns {DevecoFailureFacts}
   */
  const withProcessOutcome = (facts) => {
    const outcome = processFailureFacts?.outcome
    return outcome === undefined ? facts : { ...facts, outcome }
  }
  const publishedProcessFailure = processFailure.catch(
    async (error) => {
      // Frames already queued by the exiting server remain authoritative.
      await new Promise((resolve) => { setImmediate(resolve) })
      throw error
    },
  )
  const result = settleRunResult({
    attempt: async () => {
      try {
        const terminal = await Promise.race([
          wire.runPrompt(texts, runAbort.signal),
          publishedProcessFailure,
        ])
        if (terminal.stopReason === 'completed') {
          const output = collectOutput()
          if (output.length === 0) {
            throw new DevecoRunFailure({
              stage: 'prompt',
              category: 'invalid-result',
            }, new Error('subagent-deveco: DevEco Code completed without an answer'))
          }
          return { output, stopReason: 'completed' }
        }
        if (terminal.stopReason === 'aborted') {
          return { output: collectOutput(), stopReason: 'aborted' }
        }
        // Let stderr already queued with the terminal frame reach the Host
        // before the non-completed result settles.
        await new Promise((resolve) => { setImmediate(resolve) })
        const facts = withProcessOutcome({
          stage: 'prompt',
          category: terminal.category === undefined ? 'unknown' : terminal.category,
        })
        const output = collectOutput()
        return {
          output,
          stopReason: terminal.stopReason === 'error' ? 'error' : terminal.stopReason,
          diagnostic: recordFailureDiagnostic(facts),
        }
      } catch (error) {
        // Give stderr data already queued in Node one turn to reach the Host
        // before error settlement.
        await new Promise((resolve) => { setImmediate(resolve) })
        const endedBeforeTerminal = wire.endedBeforeTerminal()
        const facts = error instanceof DevecoRunFailure
          ? error.facts
          : withProcessOutcome({
            stage: 'prompt',
            category: endedBeforeTerminal && processFailureFacts !== undefined
              ? 'process'
              : 'transport',
            ...(wire.safeDetail() === undefined ? {} : { detail: wire.safeDetail() }),
          })
        recordFailureDiagnostic(facts)
        throw error instanceof DevecoRunFailure
          ? error
          : new DevecoRunFailure(facts, thrown(error))
      }
    },
    collectOutput,
    collectDiagnostic: () => diagnostic,
    cancelled: () => runAbort.signal.aborted,
    onError: spec.onError,
    signal: request.signal,
    onAbort,
  })

  return subprocessRunHandle({
    id: brandString(randomUUID()),
    result,
    signal: request.signal,
    onAbort,
    requestCancel,
    teardown: disposeProcess,
  })
}

export { DEFAULT_DEVECO_PERMISSION_MODE, DEFAULT_DEVECO_MODE }
