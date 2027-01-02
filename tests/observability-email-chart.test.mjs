import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { render, run, assertSuccess, umbrellaChart, yamlDocuments } from './blackbox/fixtures/blackbox.mjs'

const on = ['--set', 'global.observabilityAlertEmail.enabled=true']
const staging = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', `${umbrellaChart}/values/${n}.yaml`])
const find = (objects, kind, suffix) => objects.find(o => o.kind === kind && o.metadata.name.endsWith(suffix))
const prometheus = objects => find(objects, 'ConfigMap', '-prometheus-config')
const config = objects => yamlDocuments(prometheus(objects).data['prometheus.yml'])[0]
const amtool = process.env.AMTOOL || 'amtool'
const promtool = process.env.PROMTOOL || 'promtool'

function temporary(fn) {
  const dir = mkdtempSync(resolve(tmpdir(), 'falcone-email-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

// Helm and ESO v2 both use Go text/template and Sprig. Evaluate the actual
// rendered ESO template, including both levels of notification-template escaping.
function externalSecretConfig(objects, providerData, dir) {
  const chart = resolve(dir, 'eso-template')
  mkdirSync(resolve(chart, 'templates'), { recursive: true })
  writeFileSync(resolve(chart, 'Chart.yaml'), 'apiVersion: v2\nname: eso-template\nversion: 0.1.0\n')
  writeFileSync(resolve(chart, 'values.yaml'), JSON.stringify({ providerData }))
  const source = find(objects, 'ExternalSecret', '-alertmanager-config').spec.target.template.data['alertmanager.yml']
  writeFileSync(resolve(chart, 'templates/config.yaml'), '{{ range list (.Values.providerData | default dict) }}\n' + source + '\n{{ end }}')
  const result = run('helm', ['template', chart])
  assertSuccess(result, 'evaluate ESO configuration template')
  return yamlDocuments(result.stdout)[0]
}

test('email off adds no resources, routing, rules, policy grants or notification text', () => {
  const { objects, text } = render(umbrellaChart)
  assert.ok(!objects.some(o => o.metadata.name.includes('alertmanager')))
  assert.equal(config(objects).alerting, undefined)
  assert.equal(prometheus(objects).data['email.rules.yml'], undefined)
  assert.doesNotMatch(text, /secret\/data\/alpha\/observability\/alert-email|Harmless email delivery test|First look:/)
})

test('a removed alert-email block preserves the default disabled render', () => {
  const defaults = render(umbrellaChart).text
  assert.equal(render(umbrellaChart, ['--set', 'global.observabilityAlertEmail=null']).text, defaults)
})

for (const [name, args] of [['on', on], ['staging alone', staging.slice(0, 2)], ['Argo staging order', staging]]) {
  test(`${name}: isolated hardened Alertmanager and independent password Secret`, () => {
    const { objects } = render(umbrellaChart, args)
    const deployment = find(objects, 'Deployment', '-alertmanager')
    const pod = deployment.spec.template.spec
    assert.equal(deployment.spec.replicas, 1)
    assert.equal(pod.automountServiceAccountToken, false)
    assert.equal(pod.securityContext.runAsNonRoot, true)
    assert.equal(pod.containers[0].securityContext.readOnlyRootFilesystem, true)
    assert.deepEqual(pod.containers[0].securityContext.capabilities.drop, ['ALL'])
    assert.match(pod.containers[0].image, /@sha256:[a-f0-9]{64}$/)
    assert.equal(find(objects, 'Service', '-alertmanager').spec.type, 'ClusterIP')
    assert.deepEqual(config(objects).alerting.alertmanagers[0].static_configs[0].targets, ['falcone-bbx-alertmanager:9093'])
    const password = find(objects, 'ExternalSecret', '-alertmanager-password')
    assert.deepEqual(password.spec.data[0].remoteRef, { key: 'alpha/workflow/email', property: 'password' })
    const recipient = find(objects, 'ExternalSecret', '-alertmanager-config')
    assert.equal(recipient.spec.target.deletionPolicy, 'Merge')
    assert.equal(recipient.spec.target.creationPolicy, 'Owner')
    assert.deepEqual(recipient.spec.data[0].remoteRef, { key: 'alpha/observability/alert-email' })
    const policy = find(objects, 'NetworkPolicy', '-alertmanager').spec
    assert.deepEqual(policy.policyTypes, ['Ingress', 'Egress'])
    const promPod = objects.find(o => o.kind === 'Deployment' && o.spec.template.metadata.labels['app.kubernetes.io/name'] === 'observability')
    assert.deepEqual(policy.ingress[0].from, [{ podSelector: promPod.spec.selector }])
    assert.deepEqual(policy.ingress[0].ports, [{ protocol: 'TCP', port: 9093 }])
    assert.deepEqual(policy.egress[0].ports, [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }])
    assert.deepEqual(policy.egress[1].ports, [{ protocol: 'TCP', port: 587 }])
    assert.equal(policy.egress[0].to[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'], 'kube-system')
    const policyText = objects.filter(o => o.kind === 'ConfigMap').map(o => JSON.stringify(o.data)).join('\n')
    assert.match(policyText, /secret\/data\/alpha\/observability\/alert-email/)
    const alphaPolicy = find(objects, 'ConfigMap', 'openbao-policy-function-invocation').data['alpha-workflow.hcl']
    assert.equal(alphaPolicy.split('secret/data/alpha/workflow/email').length - 1, 1)
    assert.match(alphaPolicy, /secret\/data\/alpha\/observability\/alert-email/)
    for (const filename of ['baseline.rules.yml', 'flow-audit.rules.yml']) {
      for (const group of yamlDocuments(prometheus(objects).data[filename])[0].groups) {
        for (const rule of group.rules) assert.ok(rule.annotations.first_check, rule.alert)
      }
    }
  })
}

test('staging switch-off removes only optional email resources and new annotations', () => {
  const { objects, text } = render(umbrellaChart, [...staging, '--set', 'global.observabilityAlertEmail.enabled=false'])
  assert.ok(!objects.some(o => o.metadata.name.includes('alertmanager')))
  assert.equal(config(objects).alerting, undefined)
  assert.equal(prometheus(objects).data['email.rules.yml'], undefined)
  assert.ok(objects.some(o => o.kind === 'ExternalSecret' && o.metadata.name === 'native-workflow-worker-email'))
  assert.doesNotMatch(text, /secret\/data\/alpha\/observability\/alert-email/)
  for (const group of yamlDocuments(prometheus(objects).data['baseline.rules.yml'])[0].groups) {
    for (const rule of group.rules) {
      if (group.name === 'falcone-workflows') assert.ok(rule.annotations.first_check)
      else assert.equal(rule.annotations.first_check, undefined)
    }
  }
})

test('password provisioning works with the native worker disabled', () => {
  const { objects } = render(umbrellaChart, [...staging, '--set', 'global.nativeWorkflowWorker.enabled=false'])
  assert.ok(find(objects, 'ExternalSecret', '-alertmanager-password'))
  assert.ok(!objects.some(o => o.kind === 'ExternalSecret' && o.metadata.name === 'native-workflow-worker-email'))
})

test('schema rejects inline secrets, recipient and unsupported SMTP security/ports', () => {
  for (const setting of ['recipient=private', 'password=private', 'smtp.password=private', 'smtp.recipient=private', 'smtp.port=465', 'smtp.security=tls', 'smtp.security=none']) {
    const result = run('helm', ['template', umbrellaChart, '--set', `global.observabilityAlertEmail.${setting}`])
    assert.notEqual(result.status, 0, setting)
    assert.match(result.stderr, /schema/)
  }
})

test('test alert is opt-in and disappears with the email switch', () => {
  const rules = args => prometheus(render(umbrellaChart, args).objects).data['email.rules.yml'] || ''
  assert.doesNotMatch(rules(on), /FalconeEmailTest/)
  assert.match(rules([...on, '--set', 'global.observabilityAlertEmail.testAlert=true']), /FalconeEmailTest[\s\S]*vector\(1\)/)
  assert.equal(rules(['--set', 'global.observabilityAlertEmail.testAlert=true']), '')
})

test('test alert toggle preserves Alertmanager state while updating Prometheus rules', () => {
  const enabled = render(umbrellaChart, [...staging, '--set', 'global.observabilityAlertEmail.testAlert=true']).objects
  const disabled = render(umbrellaChart, [...staging, '--set', 'global.observabilityAlertEmail.testAlert=false']).objects
  assert.deepEqual(find(enabled, 'Deployment', '-alertmanager').spec.template,
    find(disabled, 'Deployment', '-alertmanager').spec.template)
  const pod = objects => objects.find(o => o.kind === 'Deployment' && o.spec.template.metadata.labels['app.kubernetes.io/name'] === 'observability').spec.template
  const checksum = 'in-falcone.io/alert-rules-checksum'
  assert.notEqual(pod(enabled).metadata.annotations[checksum], pod(disabled).metadata.annotations[checksum])
  assert.match(prometheus(enabled).data['email.rules.yml'], /FalconeEmailTest/)
  assert.doesNotMatch(prometheus(disabled).data['email.rules.yml'], /FalconeEmailTest/)
  assert.doesNotMatch(prometheus(enabled).data['email.rules.yml'], /FalconeGatewayUnavailable/)
})

test('pinned amtool accepts silent and email configurations, and messages allow only fixed fields', () => temporary(dir => {
  assertSuccess(run(amtool, ['--version']), 'amtool availability')
  assert.match(run(amtool, ['--version']).stdout, /0\.28\.1/)
  const { objects } = render(umbrellaChart, on)
  for (const data of [{}, { recipientRecord: '{}' }, { recipientRecord: JSON.stringify({ recipient: '' }) }, { recipientRecord: JSON.stringify({ recipient: 'monitoring-test@example.com' }) }]) {
    const enabled = Boolean(JSON.parse(data.recipientRecord || '{}').recipient)
    const result = externalSecretConfig(objects, data, dir)
    assert.equal(result.route.receiver, enabled ? 'email' : 'silent')
    assert.deepEqual(result.route.group_by, ['alertname'])
    assert.equal(result.route.repeat_interval, '12h')
    const path = resolve(dir, 'alertmanager.yml')
    // amtool validates syntax without reading or using a real SMTP credential.
    writeFileSync(path, JSON.stringify(result))
    assertSuccess(run(amtool, ['check-config', path]), 'amtool configuration validation')
    if (!enabled) {
      assert.deepEqual(result.receivers, [{ name: 'silent' }])
      continue
    }
    const email = result.receivers.find(r => r.name === 'email').email_configs[0]
    assert.equal(email.to, 'monitoring-test@example.com')
    assert.equal(email.send_resolved, true)
    assert.equal(email.require_tls, true)
    assert.equal(email.auth_password_file, '/etc/alertmanager-password/password')
    for (const status of ['firing', 'resolved']) {
      writeFileSync(resolve(dir, 'message.tmpl'), '{{ define "message" }}' + email.text + '{{ end }}')
      writeFileSync(resolve(dir, 'alerts.json'), JSON.stringify({ status, alerts: [{ status, labels: { alertname: 'FalconeEmailTest', tenant: 'MUST_NOT_APPEAR' }, annotations: { summary: 'Harmless email delivery test', first_check: 'Check the test switch.' }, startsAt: '2027-01-01T00:00:00Z', endsAt: '2027-01-01T01:00:00Z' }] }))
      const message = run(amtool, ['template', 'render', '--template.glob', resolve(dir, 'message.tmpl'), '--template.text', '{{ template "message" . }}', '--template.data', resolve(dir, 'alerts.json')])
      assertSuccess(message, 'notification rendering')
      for (const field of ['Alert: FalconeEmailTest', `(${status})`, 'Meaning: Harmless email delivery test', 'Since: 2027-01-01', 'First look: Check the test switch.']) assert.ok(message.stdout.includes(field), message.stdout)
      assert.doesNotMatch(message.stdout, /MUST_NOT_APPEAR|tenant/)
    }
  }
}))

test('pinned promtool tests email rules including vanished targets', () => temporary(dir => {
  assertSuccess(run(promtool, ['--version']), 'promtool availability')
  assert.match(run(promtool, ['--version']).stdout, /3\.2\.1/)
  const { objects } = render(umbrellaChart, [...staging, '--set', 'global.observabilityAlertEmail.testAlert=true'])
  for (const discovery of [false, true]) {
    const rendered = render(umbrellaChart, [...staging, '--set', `observability.serviceAccount.automountToken=${discovery}`]).objects
    const cfg = config(rendered)
    writeFileSync(resolve(dir, 'prometheus.yml'), JSON.stringify(cfg))
    assertSuccess(run(promtool, ['check', 'config', '--syntax-only', resolve(dir, 'prometheus.yml')]), 'promtool scrape and alert routing syntax')
    const poolJob = cfg.scrape_configs.find(j => j.job_name === 'falcone-functions-pool')
    const poolRule = poolJob.relabel_configs.find(r => r.target_label === 'pool')
    if (discovery) assert.deepEqual(poolRule.source_labels, ['__meta_kubernetes_pod_label_falcone_dev_functions_pool'])
    else {
      assert.deepEqual(poolRule.source_labels, ['__meta_dns_name'])
      assert.ok(new RegExp(`^(?:${poolRule.regex})$`).test(poolJob.dns_sd_configs[0].names[0]))
      assert.equal(poolRule.replacement, 'beta')
    }
    for (const filename of ['baseline.rules.yml', 'flow-audit.rules.yml']) {
      writeFileSync(resolve(dir, filename), prometheus(rendered).data[filename])
      assertSuccess(run(promtool, ['check', 'rules', resolve(dir, filename)]), 'existing rules with switched-on first-check annotations')
    }
  }
  writeFileSync(resolve(dir, 'email.rules.yml'), prometheus(objects).data['email.rules.yml'])
  const fixture = readFileSync(new URL('./fixtures/alert-rules/email.rules.test.yml', import.meta.url), 'utf8')
  writeFileSync(resolve(dir, 'email.rules.test.yml'), fixture)
  assertSuccess(run(promtool, ['check', 'rules', resolve(dir, 'email.rules.yml')]), 'promtool check email rules')
  assertSuccess(run(promtool, ['test', 'rules', resolve(dir, 'email.rules.test.yml')]), 'promtool email rule tests')
}))
