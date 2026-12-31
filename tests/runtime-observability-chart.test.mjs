import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { render, run, assertSuccess, umbrellaChart, yamlDocuments } from './blackbox/fixtures/blackbox.mjs'

const staging = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', `${umbrellaChart}/values/${n}.yaml`])
const config = objects => objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-prometheus-config'))
const groups = objects => yamlDocuments(config(objects).data['baseline.rules.yml'])[0].groups

test('runtime rules are identical in both evaluators and thresholds remain configurable', () => {
  const { objects } = render(umbrellaChart, ['--api-versions', 'monitoring.coreos.com/v1/PrometheusRule'])
  const runtime = groups(objects)[1]
  assert.equal(runtime.name, 'falcone-runtime')
  assert.equal(runtime.rules.length, 7)
  assert.deepEqual(objects.find(o => o.kind === 'PrometheusRule' && o.metadata.name.endsWith('-baseline')).spec.groups, groups(objects))
  const critical = runtime.rules.find(r => r.labels.severity === 'critical')
  assert.match(critical.annotations.summary, /last request.*may be old/)
  assert.doesNotMatch(critical.expr, /max|sum|absent/)
  const changed = groups(render(umbrellaChart, ['--set', 'observability.alerts.runtime.oldestRunSeconds=42', '--set', 'observability.alerts.runtime.dependencyFor=7m']).objects)[1]
  assert.equal(changed.rules[4].expr, 'max(falcone_flow_oldest_active_run_age_seconds) > 42')
  assert.equal(changed.rules[6].for, '7m')
  assert.deepEqual(groups(render(umbrellaChart, ['--set', 'observability.alerts.runtime=null']).objects), groups(objects))
})

for (const podDiscovery of [false, true]) test(`staging pool scraping is exclusive and restricted (pod discovery ${podDiscovery})`, () => {
  const { objects } = render(umbrellaChart, [...staging, '--set', `observability.serviceAccount.automountToken=${podDiscovery}`])
  const jobs = yamlDocuments(config(objects).data['prometheus.yml'])[0].scrape_configs
  assert.equal(jobs.filter(j => j.job_name === 'falcone-functions-pool').length, 1)
  const job = jobs.find(j => j.job_name === 'falcone-functions-pool')
  const pools = objects.filter(o => o.kind === 'Deployment' && o.metadata.labels?.['falcone.dev/functions-pool'])
  assert.ok(pools.length)
  for (const deployment of pools) {
    const worker = deployment.spec.template.spec.containers.find(c => c.name === 'worker')
    assert.deepEqual(worker.ports, [
      { name: 'execute', containerPort: 8080 },
      { name: 'probes', containerPort: 8081 },
      { name: 'metrics', containerPort: 9090 },
    ])
    assert.equal(deployment.spec.template.metadata.annotations['prometheus.io/scrape'], undefined)
    const service = objects.find(o => o.kind === 'Service' && o.metadata.name === `${deployment.metadata.name}-metrics`)
    assert.equal(service.spec.clusterIP, 'None')
    assert.deepEqual(service.spec.selector, deployment.spec.selector.matchLabels)
    assert.deepEqual(service.spec.ports, [{ name: 'metrics', port: 9090, targetPort: 'metrics' }])
    const policy = objects.find(o => o.kind === 'NetworkPolicy' && o.metadata.name === deployment.metadata.name)
    const ingress = policy.spec.ingress.filter(r => r.ports.some(p => p.port === 9090))
    assert.equal(ingress.length, 1)
    assert.deepEqual(ingress[0].from, [{ podSelector: objects.find(o => o.kind === 'Deployment' && o.metadata.labels?.['app.kubernetes.io/name'] === 'observability').spec.selector }])
    if (!podDiscovery) assert.ok(job.dns_sd_configs[0].names.includes(`${deployment.metadata.name}-metrics.falcone-bbx.svc.cluster.local`))
  }
  if (podDiscovery) {
    assert.equal(job.dns_sd_configs, undefined)
    assert.ok(job.relabel_configs.some(r => r.regex === 'metrics' && r.action === 'keep'))
  } else assert.equal(job.kubernetes_sd_configs, undefined)
  const alpha = objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'falcone-bbx-alpha-functions')
  assert.ok(alpha)
  assert.ok(!alpha.spec.template.spec.containers.flatMap(c => c.ports ?? []).some(p => p.containerPort === 9090))
})

test('runtime dashboard uses only documented metrics and correct replica aggregation', () => {
  const { objects } = render(umbrellaChart)
  assert.ok(!yamlDocuments(config(objects).data['prometheus.yml'])[0].scrape_configs.some(j => j.job_name === 'falcone-functions-pool'))
  const dashboards = Object.values(objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-grafana-dashboards')).data).map(JSON.parse)
  assert.equal(new Set(dashboards.map(d => d.uid)).size, 3)
  const runtime = dashboards.find(d => d.uid === 'falcone-runtime')
  assert.equal(runtime.title, 'Falcone - Flows and Functions')
  const allowed = new Set(['falcone_flow_runs_started_total', 'falcone_flow_runs_ended_total', 'falcone_flow_runs_active', 'falcone_flow_oldest_active_run_age_seconds', 'falcone_flow_starts_rejected_total', 'falcone_flow_scheduled_start_delay_seconds', 'falcone_flow_engine_last_request_success', 'falcone_function_calls_ended_total', 'falcone_function_pool_full_total', 'falcone_function_call_duration_seconds_bucket', 'falcone_function_builds_ended_total', 'falcone_function_pool_last_request_success', 'code_cache_size_bytes', 'code_cache_removals_total'])
  for (const panel of runtime.panels) for (const { expr } of panel.targets) {
    for (const metric of expr.match(/(?:falcone_|code_cache_)\w+/g) ?? []) assert.ok(allowed.has(metric), metric)
    if (/falcone_flow_runs_active|falcone_flow_oldest_active_run_age_seconds|falcone_function_builds_ended_total/.test(expr)) assert.match(expr, /^max[ (]/)
    if (/code_cache_/.test(expr)) assert.ok(expr.includes('job="falcone-functions-pool"'))
    if (/sum.*_total/.test(expr) && !expr.includes('builds')) assert.match(expr, /sum.*(?:rate|increase)\(/)
  }
})

test('named pools outside staging retain their ports and network policy', () => {
  const { objects } = render(umbrellaChart, [...staging, '--set', 'global.environment=dev', '--set', 'global.functionBuilds.enabled=false'])
  const pools = objects.filter(o => o.kind === 'Deployment' && o.metadata.labels?.['falcone.dev/functions-pool'])
  assert.ok(pools.length)
  for (const deployment of pools) {
    assert.ok(!deployment.spec.template.spec.containers.flatMap(c => c.ports ?? []).some(p => p.containerPort === 9090))
    const policy = objects.find(o => o.kind === 'NetworkPolicy' && o.metadata.name === deployment.metadata.name)
    assert.equal(policy.spec.ingress.length, 1)
    assert.ok(!objects.some(o => o.kind === 'Service' && o.metadata.name === `${deployment.metadata.name}-metrics`))
  }
  assert.ok(!yamlDocuments(config(objects).data['prometheus.yml'])[0].scrape_configs.some(j => j.job_name === 'falcone-functions-pool'))
})


test('long pool metrics Service names remain valid, unique and discoverable', () => {
  const release = 'r'.repeat(39)
  const result = run('helm', ['template', release, umbrellaChart, '--namespace', 'falcone-bbx', ...staging,
    '--set-json', 'global.functionsPools=[{"name":"a","tenantId":"t","workspaceId":"a"},{"name":"b","tenantId":"t","workspaceId":"b"}]'])
  assertSuccess(result, 'long release render')
  const objects = yamlDocuments(result.stdout)
  const services = objects.filter(o => o.kind === 'Service' && o.metadata.labels?.['falcone.dev/functions-pool'] && o.spec.clusterIP === 'None')
  assert.equal(services.length, 2)
  assert.equal(new Set(services.map(s => s.metadata.name)).size, 2)
  const prometheus = objects.find(o => o.kind === 'ConfigMap' && o.metadata.name === `${release}-prometheus-config`)
  const job = yamlDocuments(prometheus.data['prometheus.yml'])[0].scrape_configs.find(j => j.job_name === 'falcone-functions-pool')
  for (const service of services) {
    assert.ok(service.metadata.name.length <= 63)
    assert.match(service.metadata.name, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/)
    assert.ok(job.dns_sd_configs[0].names.includes(`${service.metadata.name}.falcone-bbx.svc.cluster.local`))
  }
})

// Keep the promtool fixture tied to the expressions actually shipped in Grafana.
test('promtool covers each lazy dashboard counter with its shipped expression', () => {
  const dashboard = JSON.parse(readFileSync(new URL('../charts/in-falcone/files/grafana/falcone-runtime.json', import.meta.url)))
  const fixture = yamlDocuments(readFileSync(new URL('./fixtures/alert-rules/baseline.rules.test.yml', import.meta.url), 'utf8'))[0]
  for (const id of [1, 2, 5, 7]) {
    const expr = dashboard.panels.find(p => p.id === id).targets[0].expr
    for (const scenario of ['first event appears at one', 'established counter reset']) {
      assert.ok(fixture.tests.some(t => t.name.includes(scenario) && t.promql_expr_test.some(t => t.expr === expr)), `${id}: ${scenario}`)
    }
  }
})
