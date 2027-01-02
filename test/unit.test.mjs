import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import {
  DevecoAcpWire,
  DEVECO_PERMISSION_MODES,
  DEVECO_MODES,
  DEFAULT_DEVECO_PERMISSION_MODE,
  DEFAULT_DEVECO_MODE,
} from '../lib/wire.js'
import {
  textTask,
  resolveDevecoLaunch,
  defaultDevecoLaunch,
  devecoInstallRoots,
  isNodeScript,
  devecoArgv,
  DevecoRunFailure,
  devecoStartupFailure,
} from '../lib/run.js'
import { Config } from '../lib/index.js'

/** Collect JSON lines written by the wire into parsed messages. */
function attachPeer(stream) {
  const messages = []
  let buffer = ''
  stream.on('data', (chunk) => {
    buffer += chunk.toString()
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (line.trim()) messages.push(JSON.parse(line))
    }
  })
  return messages
}

function makeWire({ permissionMode = 'auto-approve', model, effort, mode = 'build' } = {}) {
  const input = new PassThrough() // server -> client
  const output = new PassThrough() // client -> server
  const fromClient = attachPeer(output)
  const wire = new DevecoAcpWire(input, output, permissionMode, model, effort, mode)
  const reply = (id, result) => input.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  const notify = (method, params) => input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  const request = (id, method, params) => input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  return { wire, input, output, fromClient, reply, notify, request }
}

const DEVECO_CONFIG_OPTIONS = [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'deveco/DeepSeek-V4.1-Flash-1214',
    options: [{ value: 'deveco/DeepSeek-V4.1-Flash-1214', name: 'DevEco Code/DeepSeek-V4.1-Flash-1214' }] },
  { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }] },
  { id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: 'build',
    options: [{ value: 'build' }, { value: 'goal' }, { value: 'plan' }, { value: 'ask' }] },
]

test('Config defaults and validation', () => {
  const parsed = Config({})
  assert.equal(parsed.providerName, 'deveco')
  assert.equal(parsed.permissionMode, 'auto-approve')
  assert.equal(parsed.mode, 'build')
  assert.equal(parsed.disposeGraceMs, 3000)
  assert.deepEqual(parsed.env, {})
  assert.throws(() => Config({ permissionMode: 'yolo' }))
  assert.throws(() => Config({ mode: 'chaos' }))
  assert.deepEqual([...DEVECO_PERMISSION_MODES], ['auto-approve', 'deny'])
  assert.deepEqual([...DEVECO_MODES], ['build', 'goal', 'plan', 'ask'])
  assert.equal(DEFAULT_DEVECO_PERMISSION_MODE, 'auto-approve')
  assert.equal(DEFAULT_DEVECO_MODE, 'build')
})

test('textTask accepts only non-empty text blocks', () => {
  assert.deepEqual(textTask([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), ['a', 'b'])
  assert.throws(() => textTask([]), /only text blocks/)
  assert.throws(() => textTask([{ type: 'image', data: 'x' }]), /only text blocks/)
  assert.throws(() => textTask([{ type: 'text', text: '   ' }]), /must not be empty/)
})

test('launch plan resolution', () => {
  const js = resolveDevecoLaunch('C:/x/cli.js', 'C:/node/node.exe')
  assert.deepEqual(js, { prefixArgs: ['C:/node/node.exe'], entry: 'C:/x/cli.js' })
  assert.deepEqual(devecoArgv(js), ['C:/node/node.exe', 'C:/x/cli.js', 'acp'])
  const native = resolveDevecoLaunch('C:/x/deveco.exe')
  assert.deepEqual(native, { prefixArgs: [], entry: 'C:/x/deveco.exe' })
  assert.deepEqual(devecoArgv(native), ['C:/x/deveco.exe', 'acp'])
  assert.throws(() => resolveDevecoLaunch('C:/x/deveco.cmd'), /shell shim/)
  assert.throws(() => resolveDevecoLaunch('C:/x/deveco.ps1'), /shell shim/)
  // Extensionless: shebang marks the package launcher, no shebang marks a native binary.
  const launcher = resolveDevecoLaunch('C:/x/deveco', 'C:/node/node.exe', {
    readFile: () => '#!/usr/bin/env node\nconst x = 1\n',
  })
  assert.deepEqual(launcher, { prefixArgs: ['C:/node/node.exe'], entry: 'C:/x/deveco' })
  const binary = resolveDevecoLaunch('C:/x/deveco', undefined, {
    readFile: () => '\x7fELF-not-a-script',
  })
  assert.deepEqual(binary, { prefixArgs: [], entry: 'C:/x/deveco' })
  assert.equal(isNodeScript('C:/does/not/exist'), false)
})

test('default launch resolves this machine\'s install', () => {
  const plan = defaultDevecoLaunch()
  assert.ok(plan !== undefined, 'an install root or DEVECO_BIN_PATH must be found on this machine')
  assert.match(plan.entry, /[\\/]deveco(\.exe)?$/)
  assert.ok(plan.prefixArgs.length === 1 || plan.prefixArgs.length === 0)
})

test('launch resolution prefers the postinstall native binary', () => {
  const root = 'C:/deveco/pkg'
  const native = join(root, 'bin', 'deveco.exe')
  const launcher = join(root, 'bin', 'deveco')
  // A package root with the native copy beside the launcher resolves to the
  // direct native spawn (no Node prefix): that keeps the child on the Host's
  // hidden-console launch path instead of the launcher's visible child.
  const plan = defaultDevecoLaunch({ env: {}, roots: [root], exists: (p) => p === native })
  assert.deepEqual(plan, { prefixArgs: [], entry: native })
  // Without the native copy, the launcher plan with the Node prefix is kept.
  const fallback = defaultDevecoLaunch({ env: {}, roots: [root], exists: (p) => p === launcher })
  assert.deepEqual(fallback, { prefixArgs: [process.execPath], entry: launcher })
  // A configured launcher entry with the native binary beside it resolves to it.
  const configured = resolveDevecoLaunch(launcher, 'C:/node/node.exe', {
    exists: (p) => p === native,
    readFile: () => '#!/usr/bin/env node\n',
  })
  assert.deepEqual(configured, { prefixArgs: [], entry: native })
  // A configured entry without the sibling resolves unchanged.
  const plain = resolveDevecoLaunch(launcher, 'C:/node/node.exe', {
    exists: () => false,
    readFile: () => '#!/usr/bin/env node\n',
  })
  assert.deepEqual(plain, { prefixArgs: ['C:/node/node.exe'], entry: launcher })
})

test('install roots honour DEVECO_HOME and DEVECO_BIN_PATH', () => {
  const env = {
    DEVECO_HOME: 'C:/custom',
    HOME: '/home/u',
    LOCALAPPDATA: 'C:/lda',
    APPDATA: 'C:/app',
  }
  const roots = devecoInstallRoots(env)
  assert.equal(roots[0], 'C:/custom')
  if (process.platform === 'win32') {
    assert.ok(roots.includes(join('C:/lda', 'Volta', 'tools', 'shared', '@deveco', 'deveco-code')))
  } else {
    assert.ok(roots.includes(join('/home/u', '.volta', 'tools', 'shared', '@deveco', 'deveco-code')))
  }

  // DEVECO_BIN_PATH must point at an existing file, as in production.
  const fakeBinary = process.execPath
  const binPlan = defaultDevecoLaunch({
    env: { DEVECO_BIN_PATH: fakeBinary },
    roots: [],
  })
  assert.deepEqual(binPlan, { prefixArgs: [], entry: fakeBinary })
  const missing = defaultDevecoLaunch({
    env: {},
    roots: [join('nope', 'deveco-code')],
  })
  assert.equal(missing, undefined)
})

test('initialize, session, configure and prompt (happy path)', async () => {
  const { wire, fromClient, reply, notify } = makeWire({
    model: 'deveco/DeepSeek-V4.1-Flash-1214',
    effort: 'high',
    mode: 'plan',
  })
  wire.start()
  const ac = new AbortController()

  const init = wire.initialize(ac.signal)
  await new Promise(r => setImmediate(r))
  assert.equal(fromClient[0].method, 'initialize')
  assert.equal(fromClient[0].params.protocolVersion, 1)
  reply(fromClient[0].id, {
    protocolVersion: 1,
    agentInfo: { name: 'DevEco Code', version: '0.3.1-stable' },
  })
  await init

  const sess = wire.startSession('C:/work', ac.signal)
  await new Promise(r => setImmediate(r))
  const newReq = fromClient[1]
  assert.equal(newReq.method, 'session/new')
  assert.deepEqual(newReq.params, { cwd: 'C:/work', mcpServers: [] })
  reply(newReq.id, {
    sessionId: 'ses_1',
    configOptions: DEVECO_CONFIG_OPTIONS,
    modes: { availableModes: [{ id: 'build' }], currentModeId: 'build' },
  })
  await sess

  const cfg = wire.configure(ac.signal)
  await new Promise(r => setImmediate(r))
  assert.equal(fromClient[2].method, 'session/set_config_option')
  assert.deepEqual(fromClient[2].params, { sessionId: 'ses_1', configId: 'mode', value: 'plan' })
  reply(fromClient[2].id, { configOptions: DEVECO_CONFIG_OPTIONS })
  await new Promise(r => setImmediate(r))
  assert.deepEqual(fromClient[3].params, { sessionId: 'ses_1', configId: 'model', value: 'deveco/DeepSeek-V4.1-Flash-1214' })
  reply(fromClient[3].id, { configOptions: DEVECO_CONFIG_OPTIONS })
  await new Promise(r => setImmediate(r))
  assert.deepEqual(fromClient[4].params, { sessionId: 'ses_1', configId: 'effort', value: 'high' })
  reply(fromClient[4].id, { configOptions: DEVECO_CONFIG_OPTIONS })
  await cfg

  const prompt = wire.runPrompt(['hello', 'world'], ac.signal)
  await new Promise(r => setImmediate(r))
  assert.equal(fromClient[5].method, 'session/prompt')
  assert.deepEqual(fromClient[5].params, {
    sessionId: 'ses_1',
    prompt: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }],
  })
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'agent_thought_chunk', messageId: 't', content: { type: 'text', text: 'thinking...' } } })
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'first ' } } })
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'answer' } } })
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'image', data: 'x' } } })
  notify('session/update', { sessionId: 'othersess', update: { sessionUpdate: 'agent_message_chunk', messageId: 'x', content: { type: 'text', text: 'LEAK' } } })
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'tool_call', toolCallId: 'c1' } })
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'usage_update', used: 10, size: 1000 } })
  reply(fromClient[5].id, { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 4 } })
  const terminal = await prompt
  assert.deepEqual(terminal, { stopReason: 'completed' })
  assert.deepEqual(wire.collectOutput(), [{ type: 'text', text: 'first answer' }])
  wire.close()
})

test('configure always sends mode and skips model/effort when omitted', async () => {
  const { wire, fromClient, reply } = makeWire({ mode: 'ask' })
  wire.start()
  wire.sessionId = 'ses_1'
  const p = wire.configure(new AbortController().signal)
  await new Promise(r => setImmediate(r))
  assert.equal(fromClient.length, 1)
  assert.deepEqual(fromClient[0].params, { sessionId: 'ses_1', configId: 'mode', value: 'ask' })
  reply(fromClient[0].id, { configOptions: DEVECO_CONFIG_OPTIONS })
  await p
  wire.close()

  const bad = makeWire({ mode: 'chaos' })
  bad.wire.start()
  bad.wire.sessionId = 'ses_1'
  await assert.rejects(bad.wire.configure(new AbortController().signal), /unsupported session mode/)
  bad.wire.close()
})

test('unknown model fails before configure requests are sent', async () => {
  const { wire, fromClient, reply } = makeWire({ model: 'deveco/Nope' })
  wire.start()
  const p = wire.startSession('C:/work', new AbortController().signal)
  await new Promise(r => setImmediate(r))
  reply(fromClient[0].id, { sessionId: 'ses_1', configOptions: DEVECO_CONFIG_OPTIONS })
  await assert.rejects(p, /not in the account's model directory/)
  wire.close()
})

test('startSession retains the advertised config options', async () => {
  const { wire, fromClient, reply } = makeWire()
  wire.start()
  const p = wire.startSession('C:/work', new AbortController().signal)
  await new Promise(r => setImmediate(r))
  reply(fromClient[0].id, {
    sessionId: 'ses_1',
    configOptions: DEVECO_CONFIG_OPTIONS,
    modes: { availableModes: [{ id: 'build' }], currentModeId: 'build' },
  })
  await p
  assert.deepEqual(wire.configOptions, DEVECO_CONFIG_OPTIONS)
  wire.close()
})

test('setConfigOption sends the selection and adopts the refreshed options', async () => {
  const { wire, fromClient, reply } = makeWire()
  wire.start()
  wire.sessionId = 'ses_1'
  const refreshed = DEVECO_CONFIG_OPTIONS.map(option => option.id === 'model'
    ? { ...option, currentValue: 'deveco/Other-Model' }
    : option)
  const p = wire.setConfigOption('model', 'deveco/Other-Model', new AbortController().signal)
  await new Promise(r => setImmediate(r))
  assert.equal(fromClient[0].method, 'session/set_config_option')
  assert.deepEqual(fromClient[0].params, { sessionId: 'ses_1', configId: 'model', value: 'deveco/Other-Model' })
  reply(fromClient[0].id, { configOptions: refreshed })
  await p
  assert.equal(wire.configOptions.find(o => o.id === 'model').currentValue, 'deveco/Other-Model')
  wire.close()
})

test('setConfigOption without a session rejects before sending', async () => {
  const { wire } = makeWire()
  wire.start()
  await assert.rejects(
    wire.setConfigOption('model', 'x', new AbortController().signal),
    /no session to set config option on/,
  )
  wire.close()
})

test('stopReason mapping', async () => {
  const cases = {
    end_turn: { stopReason: 'completed' },
    max_tokens: { stopReason: 'max-tokens', category: 'limit' },
    max_turn_requests: { stopReason: 'error', category: 'limit' },
    refusal: { stopReason: 'refusal', category: 'product-error' },
    cancelled: { stopReason: 'aborted' },
    mystery: { stopReason: 'error', category: 'invalid-result' },
  }
  for (const [raw, mapped] of Object.entries(cases)) {
    const { wire, fromClient, reply } = makeWire()
    wire.start()
    wire.sessionId = 'ses_1'
    const p = wire.runPrompt(['x'], new AbortController().signal)
    await new Promise(r => setImmediate(r))
    reply(fromClient[0].id, { stopReason: raw })
    assert.deepEqual(await p, mapped, raw)
    wire.close()
  }
  // 0.3.1 reports a locally cancelled turn as `refusal` with zeroed usage.
  // In the real cancel flow the local abort rejects the in-flight request
  // first and the run settles as `aborted` through the shared service's
  // cancelled predicate (covered by the e2e cancel mode); the wire-level
  // refusal+aborted branch only guards the narrow response-before-abort race.
})

test('cancel is sent as a notification, not a request', async () => {
  const { wire, fromClient } = makeWire()
  wire.start()
  wire.sessionId = 'ses_1'
  wire.cancel()
  await new Promise(r => setImmediate(r))
  assert.equal(fromClient.length, 1)
  assert.equal(fromClient[0].method, 'session/cancel')
  assert.equal(fromClient[0].id, undefined, 'must not carry an id')
  assert.deepEqual(fromClient[0].params, { sessionId: 'ses_1' })
  wire.close()
})

test('JSON-RPC error responses are captured as bounded single-line details', async () => {
  const { wire, fromClient, reply } = makeWire({ effort: 'bogus', mode: 'build' })
  wire.start()
  wire.sessionId = 'ses_1'
  const p = wire.configure(new AbortController().signal)
  await new Promise(r => setImmediate(r))
  assert.equal(fromClient[0].params.configId, 'mode')
  reply(fromClient[0].id, { configOptions: DEVECO_CONFIG_OPTIONS })
  await new Promise(r => setImmediate(r))
  assert.equal(fromClient[1].params.configId, 'effort')
  const req = fromClient[1]
  wire.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid params: unknown config option: effort\nline2' } })}\n`)
  await assert.rejects(p, /unknown config option/)
  assert.equal(wire.safeDetail(), 'Invalid params: unknown config option: effort line2')
  wire.close()
})

test('permission requests: auto-approve selects allow options, deny cancels', async () => {
  const options = [
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  ]
  const approve = makeWire({ permissionMode: 'auto-approve' })
  approve.wire.sessionId = 'ses_1'
  const chosen = await approve.wire.handleServerRequest('session/request_permission', { sessionId: 'ses_1', options })
  assert.deepEqual(chosen, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
  assert.match(approve.wire.collectDiagnostic(), /decision: approved/)

  const always = makeWire({ permissionMode: 'auto-approve' })
  always.wire.sessionId = 'ses_1'
  assert.deepEqual(
    await always.wire.handleServerRequest('session/request_permission', { sessionId: 'ses_1', options: [{ optionId: 'deny', kind: 'reject_once' }, { optionId: 'allow-always', kind: 'allow_always' }] }),
    { outcome: { outcome: 'selected', optionId: 'allow-always' } },
  )

  const deny = makeWire({ permissionMode: 'deny' })
  deny.wire.sessionId = 'ses_1'
  assert.deepEqual(
    await deny.wire.handleServerRequest('session/request_permission', { sessionId: 'ses_1', options: [{ optionId: 'allow-once', kind: 'allow_once' }] }),
    { outcome: { outcome: 'cancelled' } },
  )
  assert.match(deny.wire.collectDiagnostic(), /decision: denied/)

  const none = makeWire({ permissionMode: 'auto-approve' })
  none.wire.sessionId = 'ses_1'
  assert.deepEqual(
    await none.wire.handleServerRequest('session/request_permission', { sessionId: 'ses_1', options: [{ optionId: 'deny', kind: 'reject_once' }] }),
    { outcome: { outcome: 'cancelled' } },
  )

  const other = makeWire()
  other.wire.sessionId = 'ses_1'
  await assert.rejects(
    other.wire.handleServerRequest('session/request_permission', { sessionId: 'other', options: [] }),
    /another session/,
  )
  await assert.rejects(
    approve.wire.handleServerRequest('fs/read_text_file', { sessionId: 'ses_1' }),
    /unsupported ACP request/,
  )
  approve.wire.close(); always.wire.close(); deny.wire.close(); none.wire.close(); other.wire.close()
})

test('output selection ignores thoughts and non-text chunks', async () => {
  const { wire, notify } = makeWire()
  wire.sessionId = 'ses_1'
  wire.start()
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'agent_thought_chunk', messageId: 't', content: { type: 'text', text: 'THOUGHT' } } })
  await new Promise(r => setImmediate(r))
  assert.deepEqual(wire.collectOutput(), [])
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'a', content: { type: 'text', text: 'answer' } } })
  notify('session/update', { sessionId: 'ses_1', update: { sessionUpdate: 'agent_message_chunk', messageId: 'b', content: { type: 'diff', text: 'ignored' } } })
  await new Promise(r => setImmediate(r))
  assert.deepEqual(wire.collectOutput(), [{ type: 'text', text: 'answer' }])
  wire.close()
})

test('startup failure helper produces safe fixed facts', () => {
  const failure = devecoStartupFailure(new Error('secret detail'))
  assert.ok(failure instanceof DevecoRunFailure)
  assert.equal(failure.message, 'subagent-deveco: Product subagent failure (product: DevEco Code; stage: initialize; category: unknown)')
  assert.ok(!failure.message.includes('secret detail'))
})
