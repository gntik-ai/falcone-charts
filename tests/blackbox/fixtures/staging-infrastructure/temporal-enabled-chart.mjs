import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { umbrellaChart as sourceChart } from '../blackbox.mjs'

// Recovery contracts describe the historical staging release, before Temporal
// was removed. Package and execute an isolated copy with that topology intact.
let chart
export function temporalEnabledChart() {
  if (chart) return chart
  const work = mkdtempSync(resolve(tmpdir(), 'falcone-temporal-recovery-bbx-'))
  process.once('exit', () => rmSync(work, { recursive: true, force: true }))
  chart = resolve(work, 'in-falcone')
  cpSync(sourceChart, chart, { recursive: true })
  const stagingValues = resolve(chart, 'values/staging.yaml')
  const staging = readFileSync(stagingValues, 'utf8')
  assert.match(staging, /^temporal:\n  enabled: false$/m)
  writeFileSync(stagingValues, staging.replace(/^temporal:\n  enabled: false$/m, 'temporal:\n  enabled: true'))
  return chart
}
