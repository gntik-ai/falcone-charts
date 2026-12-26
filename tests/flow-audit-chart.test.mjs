import { withPriorApisixStandaloneDefault } from './blackbox/fixtures/apisix-standalone-default-snapshot.mjs'
import { withPriorGatewayFilesChecksum } from './blackbox/fixtures/apisix-gateway-files-checksum-snapshot.mjs'
import { withPriorBaselineAlerts } from './blackbox/fixtures/baseline-alerts-snapshot.mjs'
import { withPriorConsolePublication } from './blackbox/fixtures/console-publication-snapshot.mjs'
import { withPriorJwtPolicy } from './blackbox/fixtures/jwt-policy-snapshot.mjs'
import { withPriorRealtimeSse } from './blackbox/fixtures/realtime-sse-snapshot.mjs'
import { withPriorSecretInventory } from './blackbox/fixtures/secret-inventory-snapshot.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

import { render, repoRoot, sha256, umbrellaChart, yamlDocuments } from './blackbox/fixtures/blackbox.mjs'
import { withPriorIdentityRule } from './blackbox/keycloak-realm/public-identity-snapshot.mjs'
import { withPriorTemporalWeb } from './blackbox/fixtures/temporal-web-snapshot.mjs'
import { withPriorKafkaNetworkPolicy } from './blackbox/fixtures/kafka-networkpolicy-snapshot.mjs'
import { withPriorInvitationHmac } from './blackbox/fixtures/invitation-hmac-snapshot.mjs'
import { withPriorScrapeLimits } from './blackbox/fixtures/observability-scrape-limits-snapshot.mjs'
import { withPriorApisixAccessLog } from './blackbox/fixtures/apisix-access-log-snapshot.mjs'
import { withPriorFlowExecutionToken } from './blackbox/fixtures/flow-execution-token-snapshot.mjs'

// #980: include tenant audience wiring and the read-only config-copy root filesystem, preserving main's pod identities.
// #45: include the reviewed root-path identity repair before subtracting only flow-audit additions.
// #17: retain the secured observability defaults when subtracting flow-audit additions.
// #972: retain the reviewed function policy, refreshable signer directories and OpenBao bootstrap.
// #1118: check and subtract only the reviewed APISIX access-log addition.
// #976: check and subtract only the reviewed execution-token delivery addition.
// #1089: check and subtract only the reviewed secret inventory gateway addition.
// #182: include the dual-base issuer verifier and bounded refusal logging.
// #183: include bootstrap routes with empty labels omitted.
const priorBaseline = '0dd9122fc56bf39827a9b75bdb2ce4de64c2247efc4288365953dfa85fc50308'
const additions = [
  'ConfigMap/falcone-bbx-in-falcone-flow-audit-grants',
  'Job/falcone-bbx-in-falcone-flow-audit-grants',
  'Job/falcone-bbx-in-falcone-flow-audit-topic',
]
const operatorRule = 'PrometheusRule/falcone-bbx-in-falcone-flow-audit'
const prometheusConfigName = 'falcone-bbx-prometheus-config'
const observabilityName = 'falcone-bbx-observability'
const rolloutAnnotation = 'in-falcone.io/flow-audit-rules-version'
const ruleFile = '/etc/prometheus/flow-audit.rules.yml'
const ruleFilesBlock = `rule_files:\n  - ${ruleFile}\n`
const ruleNames = ['FalconeFlowAuditBacklog', 'FalconeFlowAuditFailed', 'FalconeFlowAuditRelayStale']

function canonical(value, field = '') {
  if (field === 'propagatedAuthHeaders' && typeof value === 'string') {
    return value.split(',').map((entry) => entry.trim()).filter(Boolean).sort().join(',')
  }
  if (Array.isArray(value)) return value.map((entry) => canonical(entry))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key], key)]))
  }
  return value
}

function flowAuditObjects(objects) {
  return objects.filter((object) => String(object.metadata?.labels?.['in-falcone.io/component'] ?? '').startsWith('flow-audit-'))
}

function prometheusConfig(objects) {
  return objects.find((object) => object.kind === 'ConfigMap' && object.metadata.name === prometheusConfigName)
}

test('default render adds exactly the reviewed flow-audit objects and bundled rules', () => {
  const { objects } = render(umbrellaChart)
  const added = flowAuditObjects(objects)
  assert.deepEqual(added.map(({ kind, metadata }) => `${kind}/${metadata.name}`).sort(), additions.slice().sort())
  const prometheus = prometheusConfig(objects)
  assert.deepEqual(yamlDocuments(prometheus.data['prometheus.yml'])[0].rule_files, [ruleFile, '/etc/prometheus/baseline.rules.yml'])
  const rules = yamlDocuments(prometheus.data['flow-audit.rules.yml'])[0].groups
  assert.deepEqual(rules[0].rules.map(({ alert }) => alert), ruleNames)
  assert.match(rules[0].rules.find(({ alert }) => alert === 'FalconeFlowAuditRelayStale').expr,
    /absent\(falcone_flow_audit_relay_last_success_timestamp_seconds\)/)

  const observability = objects.find((object) => object.kind === 'Deployment' && object.metadata.name === observabilityName)
  assert.equal(observability.spec.template.metadata.annotations[rolloutAnnotation], '2')

  // Subtract the independently tested baseline addition, then verify the original flow-audit delta.
  const priorObjects = withPriorBaselineAlerts(objects.filter((object) => !added.includes(object)))
  const priorPrometheus = prometheusConfig(priorObjects)
  delete priorPrometheus.data['flow-audit.rules.yml']
  assert.ok(priorPrometheus.data['prometheus.yml'].includes(ruleFilesBlock))
  priorPrometheus.data['prometheus.yml'] = priorPrometheus.data['prometheus.yml'].replace(ruleFilesBlock, '')
  const priorObservability = priorObjects.find((object) => object.kind === 'Deployment' && object.metadata.name === observabilityName)
  delete priorObservability.spec.template.metadata.annotations[rolloutAnnotation]
  if (Object.keys(priorObservability.spec.template.metadata.annotations).length === 0) {
    delete priorObservability.spec.template.metadata.annotations
  }
  assert.equal(sha256(JSON.stringify(canonical(withPriorApisixStandaloneDefault(withPriorIdentityRule(withPriorTemporalWeb(withPriorKafkaNetworkPolicy(withPriorInvitationHmac(withPriorScrapeLimits(withPriorApisixAccessLog(withPriorFlowExecutionToken(withPriorRealtimeSse(withPriorSecretInventory(withPriorConsolePublication(withPriorJwtPolicy(withPriorGatewayFilesChecksum(priorObjects)))))))))))))))), priorBaseline)
  const expected = readFileSync(resolve(repoRoot, 'tests/blackbox/fixtures/umbrella-default-render.sha256'), 'utf8').trim()
  assert.equal(sha256(JSON.stringify(canonical(withPriorApisixStandaloneDefault(withPriorIdentityRule(withPriorTemporalWeb(withPriorKafkaNetworkPolicy(withPriorInvitationHmac(withPriorScrapeLimits(withPriorApisixAccessLog(withPriorFlowExecutionToken(withPriorRealtimeSse(withPriorSecretInventory(withPriorConsolePublication(withPriorBaselineAlerts(withPriorJwtPolicy(withPriorGatewayFilesChecksum(objects))))))))))))))))), expected)

  const topic = added.find((object) => object.metadata.name.endsWith('-flow-audit-topic'))
  assert.equal(topic.spec.template.spec.containers[0].env.find((entry) => entry.name === 'FLOW_AUDIT_TOPIC').value,
    'falcone.audit.flow-lifecycle')
  assert.match(topic.metadata.annotations['helm.sh/hook'], /post-upgrade/)
  assert.equal(topic.spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem, true)
  assert.deepEqual(topic.spec.template.spec.containers[0].volumeMounts.map((mount) => mount.mountPath).sort(),
    ['/opt/bitnami/kafka/logs', '/tmp'])
  const grants = added.find((object) => object.kind === 'ConfigMap')
  assert.match(grants.data['migration.sql'], /REVOKE ALL PRIVILEGES ON TABLE public\.flow_audit_outbox FROM PUBLIC/)
  assert.match(grants.data['migration.sql'], /current_setting\('flow_audit\.executor_role'\)/)
  assert.match(grants.data['migration.sql'], /has_table_privilege\(data_role, 'public\.flow_audit_outbox'/)
  const grantsJob = added.find((object) => object.kind === 'Job' && object.metadata.name.endsWith('-flow-audit-grants'))
  assert.equal(grantsJob.spec.template.spec.containers[0].env.find((entry) => entry.name === 'FLOW_AUDIT_EXECUTOR_ROLE').valueFrom.secretKeyRef.key,
    'POSTGRESQL_USERNAME')
  for (const job of added.filter((object) => object.kind === 'Job')) {
    assert.equal(job.spec.template.spec.securityContext.seccompProfile.type, 'RuntimeDefault')
  }
})

test('older reused values render the same flow-audit defaults', () => {
  const { objects } = render(umbrellaChart, ['--set', 'flowAudit=null'])
  const added = flowAuditObjects(objects)
  assert.deepEqual(added.map(({ kind, metadata }) => `${kind}/${metadata.name}`).sort(), additions.slice().sort())
  const topic = added.find((object) => object.metadata.name.endsWith('-flow-audit-topic'))
  assert.equal(topic.spec.template.spec.containers[0].env.find((entry) => entry.name === 'FLOW_AUDIT_TOPIC').value,
    'falcone.audit.flow-lifecycle')
  assert.deepEqual(yamlDocuments(prometheusConfig(objects).data['prometheus.yml'])[0].rule_files, [ruleFile, '/etc/prometheus/baseline.rules.yml'])
  const observability = objects.find((object) => object.kind === 'Deployment' && object.metadata.name === observabilityName)
  assert.equal(observability.spec.template.metadata.annotations[rolloutAnnotation], '2')
})

test('grants job follows the existing database connection and Secret references', () => {
  const { objects } = render(umbrellaChart, [
    '--set-string', 'global.webhookDatabase.connection.host=postgres.internal',
    '--set', 'global.webhookDatabase.connection.port=5433',
    '--set-string', 'global.webhookDatabase.connection.database=appdb',
    '--set-string', 'global.webhookDatabase.administrator.role=db_admin',
    '--set-string', 'global.webhookDatabase.principals.grantor=db_admin',
    '--set-string', 'config.secretRefs.postgresCredentials.existingSecret=postgres-credentials',
  ])
  const job = flowAuditObjects(objects).find((object) => object.kind === 'Job' && object.metadata.name.endsWith('-flow-audit-grants'))
  const env = Object.fromEntries(job.spec.template.spec.containers[0].env.map((entry) => [entry.name, entry]))
  assert.equal(env.PGHOST.value, 'postgres.internal')
  assert.equal(env.PGPORT.value, '5433')
  assert.equal(env.PGDATABASE.value, 'appdb')
  assert.equal(env.PGUSER.value, 'db_admin')
  assert.equal(env.PGPASSWORD.valueFrom.secretKeyRef.name, 'postgres-credentials')
  assert.equal(env.FLOW_AUDIT_EXECUTOR_ROLE.valueFrom.secretKeyRef.name, 'postgres-credentials')
})

test('legacy topic name overrides cannot diverge from the executor topic', () => {
  const { objects } = render(umbrellaChart, ['--set', 'flowAudit.topic.name=falcone.audit.other'])
  const topic = flowAuditObjects(objects).find((object) => object.metadata.name.endsWith('-flow-audit-topic'))
  assert.equal(topic.spec.template.spec.containers[0].env.find((entry) => entry.name === 'FLOW_AUDIT_TOPIC').value,
    'falcone.audit.flow-lifecycle')
})

test('chart-only upgrade waiver suppresses the applying grants job', () => {
  const { objects } = render(umbrellaChart, [
    '--set', 'global.gitops.upgradeSemantics=true',
    '--set', 'deployment.upgrade.currentVersion=0.3.1',
    '--set', 'global.webhookDatabase.migration.authorityReplayEnabled=false',
    '--set-string', 'global.webhookDatabase.migration.waiverReference=flow-audit-test',
  ])
  assert.deepEqual(flowAuditObjects(objects).map(({ kind, metadata }) => `${kind}/${metadata.name}`),
    ['Job/falcone-bbx-in-falcone-flow-audit-topic'])
})

test('operator rule renders only when its CRD is available and matches bundled Prometheus', () => {
  const { objects } = render(umbrellaChart, ['--api-versions', 'monitoring.coreos.com/v1/PrometheusRule'])
  const added = flowAuditObjects(objects)
  assert.deepEqual(added.map(({ kind, metadata }) => `${kind}/${metadata.name}`).sort(), [...additions, operatorRule].sort())
  const rule = added.find((object) => object.kind === 'PrometheusRule')
  assert.deepEqual(rule.spec.groups, yamlDocuments(prometheusConfig(objects).data['flow-audit.rules.yml'])[0].groups)
})

test('disabled alerts leave no rule file or operator rule', () => {
  const { objects } = render(umbrellaChart, ['--set', 'flowAudit.alerts.enabled=false',
    '--api-versions', 'monitoring.coreos.com/v1/PrometheusRule'])
  assert.equal(flowAuditObjects(objects).some((object) => object.kind === 'PrometheusRule'), false)
  const prometheus = prometheusConfig(objects)
  assert.equal(prometheus.data['flow-audit.rules.yml'], undefined)
  assert.deepEqual(yamlDocuments(prometheus.data['prometheus.yml'])[0].rule_files, ['/etc/prometheus/baseline.rules.yml'])
})
