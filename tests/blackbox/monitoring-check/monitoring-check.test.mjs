import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { render, run, umbrellaChart } from '../fixtures/blackbox.mjs'

const off = render(umbrellaChart).objects
const on = render(umbrellaChart, ['-f', `${umbrellaChart}/values/staging.yaml`]).objects
const find = (objects, kind, suffix) => objects.find(o => o.kind === kind && o.metadata.name.endsWith(suffix))
const cron = find(on, 'CronJob', '-monitoring-check')
const pod = cron.spec.jobTemplate.spec.template
const container = pod.spec.containers[0]
const script = container.args[0]
const queries = script.split("done <<'QUERIES'\n")[1].split('\nQUERIES')[0].split('\n').map(l => l.split('|'))

test('disabled by default, staging schedules a hardened check using the observability image', () => {
  assert.ok(!off.some(o => o.metadata.name.endsWith('-monitoring-check')))
  const explicitOff = render(umbrellaChart, ['--set', 'observability.check.enabled=false']).objects
  assert.deepEqual(find(off, 'NetworkPolicy', '-observability-internal-only'), find(explicitOff, 'NetworkPolicy', '-observability-internal-only'))
  assert.equal(cron.spec.schedule, '*/10 * * * *')
  assert.equal(cron.spec.concurrencyPolicy, 'Forbid')
  assert.equal(cron.spec.successfulJobsHistoryLimit, 6)
  assert.equal(cron.spec.failedJobsHistoryLimit, 1)
  assert.equal(cron.spec.startingDeadlineSeconds, 60)
  assert.equal(cron.spec.jobTemplate.spec.backoffLimit, 0)
  assert.equal(cron.spec.jobTemplate.spec.activeDeadlineSeconds, 120)
  assert.equal(cron.metadata.annotations?.['helm.sh/hook'], undefined)
  assert.equal(pod.spec.automountServiceAccountToken, false)
  assert.equal(pod.spec.securityContext.runAsNonRoot, true)
  assert.deepEqual(pod.spec.securityContext.seccompProfile, { type: 'RuntimeDefault' })
  assert.equal(container.securityContext.readOnlyRootFilesystem, true)
  assert.equal(container.securityContext.allowPrivilegeEscalation, false)
  assert.deepEqual(container.securityContext.capabilities.drop, ['ALL'])
  assert.deepEqual(container.resources, {requests: {cpu: '10m', memory: '32Mi'}, limits: {cpu: '100m', memory: '128Mi'}})
  for (const objects of [on, render(umbrellaChart, ['--set', 'observability.check.enabled=true', '--set', 'global.imageRegistry=registry.example', '--set', 'observability.image.digest=', '--set', 'observability.image.tag=custom', '--set', 'observability.image.pullPolicy=Always', '--set', 'observability.wrapper.componentId=metrics-custom']).objects]) {
    const check = find(objects, 'CronJob', '-monitoring-check').spec.jobTemplate.spec.template.spec.containers[0]
    const deployment = objects.find(o => o.kind === 'Deployment' && o.metadata.labels['helm.sh/chart'].startsWith('observability-'))
    const prometheus = deployment.spec.template.spec.containers[0]
    assert.equal(check.image, prometheus.image)
    assert.equal(check.imagePullPolicy, prometheus.imagePullPolicy)
    const service = objects.find(o => o.kind === 'Service' && o.metadata.name === deployment.metadata.name)
    assert.equal(check.args[2], `http://${service.metadata.name}:${service.spec.ports[0].port}`)
  }
})

test('policies allow only the check selector and DNS/Prometheus destinations', () => {
  const policy = find(on, 'NetworkPolicy', '-monitoring-check')
  assert.deepEqual(policy.spec.podSelector.matchLabels, pod.metadata.labels)
  assert.deepEqual(policy.spec.policyTypes, ['Ingress', 'Egress'])
  assert.deepEqual(policy.spec.ingress, [])
  assert.deepEqual(policy.spec.egress[0], {
    to: [{namespaceSelector: {matchLabels: {'kubernetes.io/metadata.name': 'kube-system'}}, podSelector: {matchLabels: {'k8s-app': 'kube-dns'}}}],
    ports: [{protocol: 'UDP', port: 53}, {protocol: 'TCP', port: 53}],
  })
  const before = find(off, 'NetworkPolicy', '-observability-internal-only')
  const after = structuredClone(find(on, 'NetworkPolicy', '-observability-internal-only'))
  assert.deepEqual(after.spec.ingress[0].from.pop(), {podSelector: policy.spec.podSelector})
  assert.deepEqual(after, before)
  assert.deepEqual(policy.spec.egress.slice(1), [{to: [{podSelector: before.spec.podSelector}], ports: before.spec.ingress[0].ports}])
  assert.deepEqual(find(on, 'NetworkPolicy', '-grafana-internal-only'), find(off, 'NetworkPolicy', '-grafana-internal-only'))
})

test('query list tracks runtime metrics and dashboard duration expressions', () => {
  const names = ['up', 'ALERTS', 'falcone_flow_runs_ended_total', 'falcone_flow_runs_active', 'falcone_flow_oldest_active_run_age_seconds', 'falcone_flow_starts_rejected_total', 'falcone_flow_scheduled_start_delay_seconds', 'falcone_flow_engine_last_request_success', 'falcone_function_calls_ended_total', 'falcone_function_pool_full_total', 'falcone_function_pool_last_request_success', 'falcone_function_builds_ended_total', 'code_cache_size_bytes', 'code_cache_removals_total']
  assert.deepEqual(queries.slice(0, names.length), names.map(n => [n, n]))
  const dashboard = JSON.parse(readFileSync(`${umbrellaChart}/files/grafana/falcone-runtime.json`, 'utf8'))
  const expressions = dashboard.panels.flatMap(p => p.targets.map(t => t.expr))
  for (const metric of names.slice(2)) assert.ok(expressions.some(e => new RegExp(`\\b${metric}\\b`).test(e)), `runtime metric disappeared: ${metric}`)
  const replaceVariables = e => e.replace(/\$\{[^}]+\}|\$[A-Za-z_]\w*/g, '15m')
  assert.deepEqual(queries.slice(names.length, names.length + 2).map(q => q[1]), expressions.filter(e => e.startsWith('histogram_quantile(')).map(replaceVariables))
})

for (const mode of ['answer', 'empty', 'failure', 'hang']) test(`script exits successfully for ${mode}`, () => {
  const dir = mkdtempSync(`${tmpdir()}/monitoring-check-`)
  try {
    const stub = {answer: 'printf \'up{job="test"} => 1 @[123]\\n\'', empty: ':', failure: 'echo private-error >&2; exit 1', hang: 'exec sleep 30'}[mode]
    writeFileSync(`${dir}/promtool`, `#!/bin/sh\n${stub}\n`, {mode: 0o755})
    const start = Date.now()
    const result = run('/bin/sh', ['-c', script, 'check', 'http://prometheus:9090'], {env: {...process.env, PATH: `${dir}:${process.env.PATH}`}, timeout: 8000})
    assert.equal(result.status, 0)
    assert.equal(result.stderr, '')
    assert.match(result.stdout, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\nCHECK up\n/)
    assert.doesNotMatch(result.stdout + result.stderr, /private-error/)
    if (['failure', 'hang'].includes(mode)) {
      assert.match(result.stdout, /UNREACHABLE\n$/)
      assert.equal((result.stdout.match(/CHECK /g) ?? []).length, 1)
      assert.ok(Date.now() - start < 6000)
    } else {
      assert.equal((result.stdout.match(/CHECK /g) ?? []).length, queries.length)
      assert.equal((result.stdout.match(mode === 'answer' ? /up\{job="test"\}/g : /\(none\)/g) ?? []).length, queries.length)
    }
  } finally { rmSync(dir, {recursive: true, force: true}) }
})
