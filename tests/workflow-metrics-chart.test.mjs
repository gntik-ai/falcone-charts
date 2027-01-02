import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { render, umbrellaChart, yamlDocuments, run, assertSuccess } from './blackbox/fixtures/blackbox.mjs'

const staging = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', `${umbrellaChart}/values/${n}.yaml`])
const find = (objects, kind, suffix) => objects.find(o => o.kind === kind && o.metadata.name.endsWith(suffix))
const config = objects => find(objects, 'ConfigMap', '-prometheus-config')
const jobs = objects => yamlDocuments(config(objects).data['prometheus.yml'])[0].scrape_configs
const groups = objects => yamlDocuments(config(objects).data['baseline.rules.yml'])[0].groups
const newJobs = ['falcone-workflow-engine', 'falcone-flow-worker']
const catalogue = JSON.parse(readFileSync(`${umbrellaChart}/files/monitoring/workflow-metrics-catalogue.json`))
const dashboard = JSON.parse(readFileSync(`${umbrellaChart}/files/grafana/falcone-workflows.json`))
const on = render(umbrellaChart, staging).objects
const off = render(umbrellaChart, [...staging, '--set', 'observability.workflowMetrics.enabled=false']).objects
const workflowRules = groups(on).find(g => g.name === 'falcone-workflows')

test('workflow monitoring defaults off and leaves existing runtime rules unchanged', () => {
  for (const objects of [render(umbrellaChart).objects, off, render(umbrellaChart, [...staging, '--set', 'observability.workflowMetrics=null', '--api-versions', 'monitoring.coreos.com/v1/ServiceMonitor']).objects]) {
    assert.ok(!jobs(objects).some(j => newJobs.includes(j.job_name)))
    assert.ok(!objects.some(o => o.kind === 'Service' && newJobs.includes(o.metadata.labels?.['in-falcone.io/metrics'])))
    assert.ok(!objects.some(o => o.kind === 'ServiceMonitor' && o.spec.endpoints.some(e => e.relabelings?.some(r => r.targetLabel === 'job' && newJobs.includes(r.replacement)))))
    assert.ok(!groups(objects).some(g => g.name === 'falcone-workflows'))
    assert.ok(!find(objects, 'ConfigMap', '-grafana-dashboards').data['falcone-workflows.json'])
    for (const d of objects.filter(o => o.kind === 'Deployment')) {
      for (const c of d.spec.template.spec.containers) {
        assert.ok(!(c.ports ?? []).some(p => [9464,9465].includes(p.containerPort)))
        assert.ok(!(c.env ?? []).some(e => ['FW_METRICS_PORT','NATIVE_WORKER_METRICS_PORT'].includes(e.name)))
      }
    }
  }
  assert.deepEqual(groups(on).find(g => g.name === 'falcone-runtime'), groups(off).find(g => g.name === 'falcone-runtime'))
  const before = groups(off)[0].rules
  const after = groups(on)[0].rules
  assert.deepEqual(after, before)
})

for (const podDiscovery of [false, true]) test(`workflow listeners and discovery are isolated (pods ${podDiscovery})`, () => {
  const objects = podDiscovery ? render(umbrellaChart, [...staging, '--set', 'observability.serviceAccount.automountToken=true', '--set', 'observability.serviceMonitors.enabled=false']).objects : on
  for (const [index, suffix, envName, port] of [[0,'-alpha-workflow-engine','FW_METRICS_PORT',9464],[1,'-native-workflow-worker','NATIVE_WORKER_METRICS_PORT',9465]]) {
    const deployment = find(objects, 'Deployment', suffix)
    const previous = find(off, 'Deployment', suffix)
    const container = deployment.spec.template.spec.containers[0]
    assert.deepEqual(container.ports.find(p => p.name === 'metrics'), {name:'metrics',containerPort:port})
    assert.equal(container.env.find(e => e.name === envName).value, String(port))
    const policy = find(objects, 'NetworkPolicy', suffix)
    const ingress = policy.spec.ingress.filter(r => r.ports.some(p => p.port === port))
    assert.equal(ingress.length, 1)
    const prometheus = find(objects,'NetworkPolicy','-observability-internal-only').spec.podSelector
    assert.deepEqual(ingress[0].from[0], {podSelector:prometheus})
    const operator = on.find(o => o.kind === 'NetworkPolicy' && o.metadata.name.endsWith('-apisix-metrics')).spec.ingress[0].from.slice(1)
    assert.deepEqual(ingress[0].from.slice(1), podDiscovery ? [] : operator)
    assert.equal(operator.length, 1)
    assert.deepEqual(policy.spec.egress, find(off, 'NetworkPolicy', suffix).spec.egress)
    assert.deepEqual(policy.spec.ingress.filter(r => !r.ports.some(p => p.port === port)), find(off,'NetworkPolicy',suffix).spec.ingress)
    const restored = structuredClone(deployment)
    restored.spec.template.spec.containers[0].env = container.env.filter(e => e.name !== envName)
    restored.spec.template.spec.containers[0].ports = container.ports.filter(p => p.name !== 'metrics')
    assert.deepEqual(restored, previous)
    const job = jobs(objects).find(j => j.job_name === newJobs[index])
    assert.equal(jobs(objects).filter(j => j.job_name === job.job_name).length, 1)
    assert.equal(job.scrape_interval, '30s')
    assert.equal(job.sample_limit, 1000000)
    assert.equal(job.label_value_length_limit, 512)
    const service = objects.find(o => o.kind === 'Service' && o.metadata.labels?.['in-falcone.io/metrics'] === job.job_name)
    if (podDiscovery) {
      assert.equal(service, undefined)
      assert.equal(job.dns_sd_configs, undefined)
      assert.ok(job.relabel_configs.some(r => r.regex === 'metrics' && r.action === 'keep'))
      for (const [key,value] of Object.entries(deployment.spec.selector.matchLabels)) assert.ok(job.relabel_configs.some(r => r.source_labels.includes(`__meta_kubernetes_pod_label_${key.replace(/[^a-zA-Z0-9_]/g,'_')}`) && r.regex === value))
    } else {
      assert.equal(service.spec.clusterIP, 'None')
      assert.equal(service.spec.publishNotReadyAddresses, true)
      assert.deepEqual(service.spec.selector, deployment.spec.selector.matchLabels)
      assert.deepEqual(service.spec.ports, [{name:'metrics',port,targetPort:'metrics',protocol:'TCP'}])
      assert.deepEqual(job.dns_sd_configs, [{names:[`${service.metadata.name}.falcone-bbx.svc.cluster.local`], type:'A',port}])
      assert.equal(job.kubernetes_sd_configs, undefined)
    }
    // Existing application Services must not acquire either metrics port.
    for (const service of objects.filter(o => o.kind === 'Service' && !newJobs.includes(o.metadata.labels?.['in-falcone.io/metrics']))) assert.ok(!service.spec.ports.some(p => [9464,9465].includes(p.port)))
  }
})

test('operator monitors use the same jobs and limits, each selecting one headless Service', () => {
  const objects = render(umbrellaChart, [...staging, '--api-versions', 'monitoring.coreos.com/v1/ServiceMonitor', '--api-versions','monitoring.coreos.com/v1/PrometheusRule']).objects
  for (const name of newJobs) {
    const service = objects.find(o => o.kind === 'Service' && o.metadata.labels?.['in-falcone.io/metrics'] === name)
    const monitor = objects.find(o => o.kind === 'ServiceMonitor' && o.spec.selector.matchLabels['in-falcone.io/metrics'] === name)
    assert.equal(service.spec.publishNotReadyAddresses, true)
    assert.ok(Object.entries(monitor.spec.selector.matchLabels).every(([k,v]) => service.metadata.labels[k] === v))
    assert.equal(monitor.spec.sampleLimit, 1000000)
    assert.equal(monitor.spec.labelValueLengthLimit, 512)
    assert.deepEqual(monitor.spec.endpoints,[{port:'metrics',path:'/metrics',interval:'30s',relabelings:[{targetLabel:'job',replacement:name}]}])
  }
  assert.deepEqual(find(objects,'PrometheusRule','-baseline').spec.groups, groups(objects))
})

test('workflow rules, dashboard and check use only the supplied metric catalogue', () => {
  const script = find(on,'CronJob','-monitoring-check').spec.jobTemplate.spec.template.spec.containers[0].args[0]
  const additions = script.split('\n').filter(l => /^(workflow_|flow_worker_)/.test(l))
  assert.ok(additions.length >= 10)
  assert.ok(!find(off,'CronJob','-monitoring-check').spec.jobTemplate.spec.template.spec.containers[0].args[0].includes('workflow_targets|'))
  const expressions = [...workflowRules.rules.map(r => r.expr),...dashboard.panels.flatMap(p => p.targets.map(t => t.expr)),...additions.map(l => l.slice(l.indexOf('|')+1))]
  for (const expr of expressions) {
    const identifiers = expr.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/\{[^}]*\}|\[[^\]]*\]/g, '')
      .replace(/\b(?:by|without|on|ignoring)\s*\([^)]*\)/g, '')
    const builtin = new Set(['up', 'ALERTS', 'prometheus_rule_group_rules', 'and', 'or', 'unless'])
    for (const match of identifiers.matchAll(/\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b/g)) {
      const metric = match[1]
      if (/^\s*\(/.test(identifiers.slice(match.index + metric.length))) continue
      assert.ok(metric in catalogue.metrics || builtin.has(metric), `unknown metric ${metric}`)
    }
    assert.doesNotMatch(expr, /\b(?:tenant|workspace|flow|run)_(?:name|id)\b/)
  }
  for (const rule of workflowRules.rules) {
    assert.ok(rule.annotations.summary)
    assert.ok(rule.annotations.first_check)
    assert.equal(rule.labels.severity, 'warning')
  }
  assert.equal(dashboard.title, 'Workflows')
  for (const panel of dashboard.panels) assert.equal(panel.fieldConfig.defaults.noValue, 'No data')
  for (const expr of expressions.filter(e => /falcone_workflow_(ready_task_queue_age_seconds|timer_lag_seconds|running_activities|waiting_runs)/.test(e))) assert.match(expr,/^max[ (]/)
  for (const rule of workflowRules.rules.filter(r => /DatabaseUnavailable|MetricsStale/.test(r.alert))) assert.doesNotMatch(rule.expr,/max|absent/)
})

test('workflow thresholds remain values and schema rejects invalid settings', () => {
  const objects = render(umbrellaChart, [...staging,'--set','observability.workflowMetrics.queueAgeSeconds=42','--set','observability.workflowMetrics.databaseFor=7m','--set','observability.workflowMetrics.workerMissingFor=8m']).objects
  const rules = groups(objects).find(g => g.name === 'falcone-workflows').rules
  assert.equal(rules[0].expr,'max(falcone_workflow_ready_task_queue_age_seconds) > 42')
  assert.equal(rules.find(r => r.alert === 'FalconeWorkflowDatabaseUnavailable').for,'7m')
  assert.equal(rules.find(r => r.expr.startsWith('absent(up')).for, '8m')
  const pod = items => find(items,'Deployment','-observability').spec.template
  const checksum = 'in-falcone.io/alert-rules-checksum'
  assert.notEqual(pod(on).metadata.annotations[checksum], pod(objects).metadata.annotations[checksum])
  assert.notEqual(pod(on).metadata.annotations[checksum], pod(off).metadata.annotations[checksum])
  const result = run('helm',['template','test',umbrellaChart,'--set','observability.workflowMetrics.queueAgeSeconds=-1'])
  assert.notEqual(result.status,0)
})

// This file is imported by the existing baseline chart test, which CI already runs.
// Fetch the pinned Prometheus release, never silently skip rule validation.
test('promtool validates shipped workflow rules and firing, quiet, missing-pod and reset scenarios', () => {
  const directory = mkdtempSync(join(tmpdir(),'workflow-rules-'))
  try {
    const tool = process.env.PROMTOOL || join(tmpdir(),'prometheus-3.2.1.linux-amd64/promtool')
    if (!existsSync(tool)) {
      const archive = join(directory,'prometheus.tar.gz')
      assertSuccess(run('curl',['--fail','--silent','--show-error','--location','https://github.com/prometheus/prometheus/releases/download/v3.2.1/prometheus-3.2.1.linux-amd64.tar.gz','--output',archive],{timeout:120000}), 'download pinned promtool')
      assertSuccess(run('tar',['-xzf',archive,'-C',tmpdir(),'prometheus-3.2.1.linux-amd64/promtool']), 'extract promtool')
    }
    assert.match(readFileSync(`${umbrellaChart}/values.yaml`, 'utf8'), /repository: docker.io\/prom\/prometheus\s+tag: v3\.2\.1/)
    assert.match(run(tool, ['--version']).stdout, /3\.2\.1/)
    const rules = join(directory,'workflow.rules.yml')
    writeFileSync(rules, config(on).data['baseline.rules.yml'])
    const fixture = readFileSync('tests/fixtures/alert-rules/workflow.rules.test.yml','utf8').replace('workflow.rules.yml', rules)
    const fixturePath = join(directory,'workflow.rules.test.yml')
    writeFileSync(fixturePath,fixture)
    assertSuccess(run(tool,['check','rules',rules]), 'promtool check rules')
    assertSuccess(run(tool,['test','rules',fixturePath]), 'promtool test rules')
    // Check the whole enabled ruleset, including the unchanged baseline scrape alert.
    writeFileSync(rules, config(on).data['baseline.rules.yml'])
    assertSuccess(run(tool,['check','rules',rules]), 'promtool check enabled baseline rules')
  } finally { rmSync(directory,{recursive:true,force:true}) }
})
