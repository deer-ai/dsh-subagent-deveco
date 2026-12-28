/**
 * Profile-named DevEco Code one-shot subagent provider. Every accepted run
 * starts a fresh `deveco acp` (ACP v1 over stdio) in the delegating Session's
 * workspace and publishes only after initialization, session creation and
 * configuration succeed.
 *
 * @module @deer-ai/dsh-subagent-deveco
 */

import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  assertPositiveFinite,
  NO_START_CAPABILITIES,
  assertUsableCwd,
} from '@deepseek-ai/dsh-subagent'
import {
  DEFAULT_DISPOSE_GRACE_MS,
  defaultDevecoLaunch,
  devecoStartupFailure,
  resolveDevecoLaunch,
  startDevecoRun,
} from './run.js'
import {
  DEFAULT_DEVECO_MODE,
  DEFAULT_DEVECO_PERMISSION_MODE,
  DEVECO_MODES,
  DEVECO_PERMISSION_MODES,
} from './wire.js'

export const name = 'subagent-deveco'
export const inject = ['subagents', 'subprocess']

const DEFAULT_PROVIDER_NAME = 'deveco'

/** Deployment-owned command, model, mode, permission, environment, and release settings. */
export const Config = z.object({
  /** Provider name on `ctx.subagents` (default `deveco`). */
  providerName: z.string().min(1).default(DEFAULT_PROVIDER_NAME),
  /**
   * Absolute path to the native deveco executable, to the official
   * `bin/deveco` package launcher, or to another JavaScript entry. Omitted
   * resolves this machine's install (Volta tools layout, then the npm
   * global, then a `DEVECO_BIN_PATH` binary).
   */
  command: z.string().min(1),
  /** Node executable used when `command` points at a JavaScript entry; defaults to the Host Node. */
  node: z.string().min(1),
  /** DevEco Code model fixed for this instance (`provider/model`, as advertised by the account). Omitted keeps DevEco Code's own default. */
  model: z.string().min(1),
  /** Thinking effort for the selected model (`low`/`medium`/`high`/`max`). Omitted keeps the model default. */
  effort: z.string().min(1),
  /**
   * DevEco Code session mode fixed for this instance
   * (`build`/`goal`/`plan`/`ask`; default `build`).
   */
  mode: z.union([...DEVECO_MODES])
    .default(DEFAULT_DEVECO_MODE),
  /**
   * Explicit environment entries layered over the subprocess seam's
   * credential-scrubbed parent environment.
   */
  env: z.dict(z.string()).default({}),
  /** Unattended permission posture fixed for this Provider instance. */
  permissionMode: z.union([...DEVECO_PERMISSION_MODES])
    .default(DEFAULT_DEVECO_PERMISSION_MODE),
  /** Grace in milliseconds between subprocess termination tiers. */
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
})

/**
 * @typedef {{
 *   providerName: string,
 *   command: {prefixArgs: string[], entry: string}|undefined,
 *   model?: string,
 *   effort?: string,
 *   mode: string,
 *   env: Record<string, string>,
 *   permissionMode: string,
 *   disposeGraceMs: number
 * }} ResolvedConfig
 */

/**
 * One registered DevEco Code transport: a fresh `deveco acp` per run.
 */
class DevecoProvider {
  /**
   * @param {string} name
   * @param {import('@deepseek-ai/cordis').Context} ctx
   * @param {ResolvedConfig} config
   */
  constructor(name, ctx, config) {
    this.name = name
    this.ctx = ctx
    this.config = config
    this.capabilities = NO_START_CAPABILITIES
    this.inheritsParentContext = false
  }

  /**
   * @param {import('@deepseek-ai/dsh-subagent').ResolvedSubagentStartRequest} request
   */
  start(request) {
    let cwd
    try {
      cwd = assertUsableCwd('subagent-deveco', 'child cwd', request.cwd)
    } catch (error) {
      if (request.signal.aborted) {
        throw new Error('subagent-deveco: request was aborted before ACP server startup')
      }
      throw devecoStartupFailure(error)
    }
    const command = this.config.command
    if (command === undefined) {
      throw devecoStartupFailure(new Error(
        'subagent-deveco: no deveco install found; install the deveco CLI or set the plugin command config',
      ))
    }
    const spec = {
      cwd,
      command,
      ...(this.config.model === undefined ? {} : { model: this.config.model }),
      ...(this.config.effort === undefined ? {} : { effort: this.config.effort }),
      mode: this.config.mode,
      permissionMode: this.config.permissionMode,
      env: this.config.env,
      disposeGraceMs: this.config.disposeGraceMs,
      spawn: (spawnSpec) => this.ctx.subprocess.spawn(spawnSpec),
      onError: (error, stopReason) => {
        this.ctx.logger.warn(
          `subagent-deveco "${this.name}": child run failed (${stopReason}): ${error.message}`,
        )
      },
    }
    return startDevecoRun(request, spec)
  }
}

/**
 * Register one Profile-named DevEco Code provider.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context carrying shared
 *   subagent and subprocess services.
 * @param {object} config - registry name, optional command/model/effort/mode,
 *   permission mode, child environment, and disposal grace.
 */
export function apply(ctx, config) {
  let command
  if (typeof config.command === 'string' && config.command.length > 0) {
    const node = typeof config.node === 'string' && config.node.length > 0
      ? config.node
      : undefined
    command = resolveDevecoLaunch(config.command, node)
  } else {
    command = defaultDevecoLaunch()
  }
  const resolved = {
    providerName: config.providerName,
    command,
    ...(typeof config.model === 'string' && config.model.length > 0 ? { model: config.model } : {}),
    ...(typeof config.effort === 'string' && config.effort.length > 0 ? { effort: config.effort } : {}),
    mode: config.mode,
    env: config.env,
    permissionMode: config.permissionMode,
    disposeGraceMs: config.disposeGraceMs,
  }
  assertPositiveFinite('subagent-deveco', 'disposeGraceMs', resolved.disposeGraceMs)
  if (resolved.disposeGraceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `subagent-deveco: disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  ctx.subagents.registerProvider(new DevecoProvider(
    resolved.providerName,
    ctx,
    resolved,
  ))
}
