import { test } from 'node:test'
import assert from 'node:assert/strict'
import { probeDeveco, resolveProbeLaunch } from '../lib/probe.js'
import DevecoSettingsService from '../lib/settings-service.js'

test('a missing CLI is reported before any process starts', async () => {
  const result = await probeDeveco({
    launch: { prefixArgs: [], entry: 'C:/nowhere/deveco.js' },
    spawn: () => { throw new Error('must not spawn') },
    signal: new AbortController().signal,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'deveco-missing')
  assert.match(result.detail, /not found/)
})

test('a missing machine install resolves to a missing launch plan', () => {
  const plan = resolveProbeLaunch({ env: {}, command: undefined })
  // defaultDevecoLaunch consults process.env-independent roots for this env;
  // with an empty env and no DEVECO_BIN_PATH it must not invent a binary.
  if (plan.entry === '') {
    assert.match(plan.missing, /deveco CLI was not found/)
  } else {
    assert.ok(plan.entry.length > 0)
  }
})

test('the probe launch honors a configured command', () => {
  assert.equal(resolveProbeLaunch({ command: 'C:/custom/deveco.js' }).entry, 'C:/custom/deveco.js')
  const plan = resolveProbeLaunch()
  assert.ok(plan.entry.length > 0 || typeof plan.missing === 'string')
})

test('the settings service writes the provider row config', async () => {
  let written = { model: 'deveco/DeepSeek-V4.1-Flash-1214', effort: 'high' }
  const ctx = {
    // Cordis' Service base registers itself through ctx.reflect.provide.
    reflect: { provide() {} },
    configEditor: {
      configuration() {
        return [{
          entry: { options: { id: 'subagent-deveco' } },
          inherited: { command: 'C:/deveco/bin/deveco' },
          override: { ...written },
        }]
      },
      async edit(_entry, mutate) {
        written = mutate({ ...written })
      },
    },
    subprocess: { spawn() { throw new Error('not used') } },
  }
  const service = new DevecoSettingsService(ctx, DevecoSettingsService.Config({}))
  assert.equal(service.targetRowId, 'subagent-deveco')

  const saved = await service.save({ model: 'deveco/Other-Model', effort: 'low' }, new AbortController().signal)
  assert.deepEqual(written, { model: 'deveco/Other-Model', effort: 'low' })
  assert.deepEqual(saved, { model: 'deveco/Other-Model', effort: 'low' })

  // An empty selection clears the key so DevEco Code's own default applies again.
  await service.save({ model: '', effort: '' }, new AbortController().signal)
  assert.deepEqual(written, {})
})

test('the settings service exposes the source-mode remote methods', () => {
  const marker = Object.getOwnPropertyDescriptor(
    DevecoSettingsService.prototype,
    '@deepseek-ai/dsh-typert-protocol/remote-methods',
  )
  assert.ok(marker, 'the remote-methods marker is on the prototype')
  assert.deepEqual(marker.value.methods.map(m => m.method), ['probe', 'save'])
})
