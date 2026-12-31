import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sha256 } from './blackbox.mjs'

// Subtract only #213's independently tested additions. Historical snapshots still
// cover all pre-existing rules, dashboards, pool configuration and pod fields.
const hashes = JSON.parse(readFileSync(new URL('../../fixtures/rc1-runtime-render.json', import.meta.url)))
export function withPriorRuntimeObservability(objects) {
  const prior = structuredClone(objects)
  const config = prior.find(o => o.kind === 'ConfigMap' && o.metadata.name === 'falcone-bbx-prometheus-config')
  const rules = config.data['baseline.rules.yml']
  const boundary = rules.indexOf('  - name: falcone-runtime\n')
  assert.ok(boundary > 0)
  assert.equal(sha256(rules.slice(boundary)), hashes.runtimeRules)
  config.data['baseline.rules.yml'] = rules.slice(0, boundary)
  const job = /  - job_name: falcone-functions-pool\n[\s\S]*?(?=  - job_name: falcone-apisix\n)/
  assert.doesNotMatch(config.data['prometheus.yml'], job)
  config.data['prometheus.yml'] = config.data['prometheus.yml'].replace(job, '')
  const dashboards = prior.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-grafana-dashboards'))
  assert.equal(sha256(dashboards.data['falcone-runtime.json']), hashes.dashboard)
  delete dashboards.data['falcone-runtime.json']
  const prometheus = prior.find(o => o.kind === 'Deployment' && o.metadata.name === 'falcone-bbx-observability')
  const key = 'in-falcone.io/alert-rules-checksum'
  assert.equal(prometheus.spec.template.metadata.annotations[key], hashes.defaults.checksum)
  prometheus.spec.template.metadata.annotations[key] = hashes.defaults.priorChecksum
  assert.ok(!prior.some(o => o.kind === 'Deployment' && o.metadata.labels?.['falcone.dev/functions-pool']))
  return prior
}
