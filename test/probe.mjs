// Live check of the Settings probe against this machine's real DevEco Code CLI.
// It starts `deveco acp` in a throwaway directory, performs the initialize +
// session/new handshake, and prints the model list and the reasoning levels
// the account actually advertises.
//
// Usage: node test/probe.mjs
import { probeDeveco, resolveProbeLaunch } from '../lib/probe.js'
import { createTestSubprocess } from './support/test-subprocess.js'

const seamHost = {}
createTestSubprocess().apply(seamHost)

const launch = resolveProbeLaunch()
if (launch.missing !== undefined) {
  console.error('DEVECO_MISSING', launch.missing)
  process.exit(1)
}
console.log('CLI:', launch.entry)

const started = Date.now()
const result = await probeDeveco({
  launch,
  spawn: (spec) => seamHost.subprocess.spawn(spec),
  signal: new AbortController().signal,
})
console.log(`elapsed: ${((Date.now() - started) / 1000).toFixed(1)}s`)

if (!result.ok) {
  console.error('PROBE_FAILED', result.reason, '-', result.detail)
  process.exit(1)
}

console.log(`models: ${result.models.length}`)
for (const model of result.models) {
  const efforts = (result.modelEfforts[model.value] ?? []).map(e => e.value).join(',')
  console.log(`  ${model.value} | ${model.name} | efforts: ${efforts}`)
}
console.log('default model:', result.modelCurrent)
console.log('default efforts:', (result.efforts ?? []).map(e => e.value).join(','))
console.log('PROBE_OK')
