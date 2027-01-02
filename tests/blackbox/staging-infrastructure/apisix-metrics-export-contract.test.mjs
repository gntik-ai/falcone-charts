import assert from 'node:assert/strict'
import test from 'node:test'

import { readYaml, render, umbrellaChart, yamlDocuments } from '../fixtures/blackbox.mjs'

test('staging enables the private export server and preserves the writable config overlay', () => {
  const { objects } = render(umbrellaChart, ['-f', `${umbrellaChart}/values/staging.yaml`])
  const deployment = objects.find((object) => (
    object?.kind === 'Deployment' && /-apisix$/.test(object?.metadata?.name ?? '')
  ))
  assert.ok(deployment, 'APISIX Deployment was not rendered')
  const podSpec = deployment.spec?.template?.spec
  const container = podSpec?.containers?.find((candidate) => candidate.name === 'apisix')
  assert.ok(container, 'apisix container was not rendered')

  // The config.yaml override must be mounted over the writable path (the entrypoint
  // rewrites it in standalone mode, so a read-only ConfigMap mount would crash it).
  const configMount = (container.volumeMounts ?? []).find((mount) => mount.mountPath === '/usr/local/apisix/conf/config.yaml')
  assert.ok(configMount, 'APISIX config.yaml override is not mounted')
  assert.equal(configMount.subPath, 'config.yaml', 'config.yaml mount must target the config.yaml key')
  const overlayVolume = (podSpec.volumes ?? []).find((volume) => volume.name === configMount.name)
  assert.ok(overlayVolume, 'APISIX config.yaml mount references no volume')
  assert.ok(overlayVolume.emptyDir, 'config.yaml must be backed by a writable emptyDir overlay, not a read-only ConfigMap')

  // An init container must populate the writable overlay from the chart-owned ConfigMap.
  const init = (podSpec.initContainers ?? []).find((candidate) => candidate.name === 'apisix-config-overlay')
  assert.ok(init, 'apisix-config-overlay init container was not rendered')

  const config = objects.find((object) => (
    object?.kind === 'ConfigMap' && /-apisix-config-file$/.test(object?.metadata?.name ?? '')
  ))
  assert.ok(config, 'apisix-config-file ConfigMap was not rendered')
  assert.match(
    config.data?.['config.yaml'] ?? '',
    /plugin_attr:\s*\n\s+prometheus:\s*\n\s+enable_export_server:\s*true(?:\s|$)/,
    'config.yaml must set plugin_attr.prometheus.enable_export_server=true',
  )
})

test('Prometheus scrapes the APISIX metrics path on the internal port 9091', () => {
  const { objects } = render(umbrellaChart, ['-f', `${umbrellaChart}/values/staging.yaml`])
  const config = objects.find((object) => (
    object?.kind === 'ConfigMap' && /-prometheus-config$/.test(object?.metadata?.name ?? '')
  ))
  assert.ok(config, 'Prometheus ConfigMap was not rendered')
  const prometheus = config.data?.['prometheus.yml'] ?? ''
  assert.match(prometheus, /job_name:\s*falcone-apisix/)
  assert.match(prometheus, /metrics_path:\s*["']?\/apisix\/prometheus\/metrics["']?/)
  assert.match(prometheus, /apisix-metrics[^\n]*:9091/)
})

const path = '/apisix/prometheus/metrics'
const staging = ['-f', `${umbrellaChart}/values/staging.yaml`]
const matches = (labels, selector) => Object.entries(selector ?? {}).every(([k, v]) => labels[k] === v)

for (const legacy of [false, true]) test(`metrics stay private and scrape readers agree (legacy apiMetrics=${legacy})`, () => {
  const args = [...staging, '--api-versions', 'monitoring.coreos.com/v1/ServiceMonitor', '--set', 'observability.serviceMonitors.enabled=true']
  if (legacy) args.push('--set-json', 'publicSurface.bindings.apiMetrics={"component":"apisix","serviceName":"","servicePort":"http","path":"/apisix/prometheus/metrics"}',
    '--set', 'publicSurface.hostnames.apiMetrics=api.baas.musematic.ai', '--set', 'publicSurface.certificates.surfaces.apiMetrics=in-falcone-staging-api-tls')
  const { objects } = render(umbrellaChart, args)
  const service = objects.find(o => o.kind === 'Service' && o.metadata.name === 'falcone-bbx-apisix-metrics')
  assert.equal(service.spec.type, 'ClusterIP')
  assert.deepEqual(service.spec.ports, [{ name: 'metrics', port: 9091, targetPort: 9091, protocol: 'TCP' }])
  const gateway = objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'falcone-bbx-apisix')
  assert.deepEqual(service.spec.selector, gateway.spec.selector.matchLabels)
  const config = objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-apisix-config-file'))
  const exporter = yamlDocuments(config.data['config.yaml'])[0].plugin_attr.prometheus
  assert.deepEqual(exporter, { enable_export_server: true, export_addr: { ip: '0.0.0.0', port: 9091 } })
  const promConfig = objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-prometheus-config'))
  const job = yamlDocuments(promConfig.data['prometheus.yml'])[0].scrape_configs.find(j => j.job_name === 'falcone-apisix')
  assert.equal(job.metrics_path, path)
  assert.deepEqual(job.static_configs, [{ targets: ['falcone-bbx-apisix-metrics.falcone-bbx.svc.cluster.local:9091'], labels: { component: 'gateway' } }])
  const monitor = objects.find(o => o.kind === 'ServiceMonitor' && o.metadata.name.endsWith('-gateway'))
  assert.ok(matches(service.metadata.labels, monitor.spec.selector.matchLabels))
  assert.equal(monitor.spec.endpoints[0].port, 'metrics')
  assert.equal(monitor.spec.endpoints[0].path, path)
  assert.ok(new RegExp(`^(?:${monitor.spec.endpoints[0].relabelings[0].regex})$`).test(service.metadata.name))

  // Evaluate the union of every ingress policy selecting the actual gateway pods.
  const policies = objects.filter(o => o.kind === 'NetworkPolicy' && (o.metadata.namespace ?? 'falcone-bbx') === 'falcone-bbx' && (o.spec.policyTypes ?? ['Ingress']).includes('Ingress') && matches(gateway.spec.template.metadata.labels, o.spec.podSelector.matchLabels))
  assert.equal(policies.length, 1)
  const admits = (port, labels, sameNamespace = true, protocol = 'TCP') => policies.some(p => p.spec.ingress.some(rule =>
    (rule.ports ?? []).some(q => (q.protocol ?? 'TCP') === protocol && (q.port === undefined || (port >= q.port && port <= (q.endPort ?? q.port)))) &&
    (!rule.from || rule.from.some(peer => sameNamespace && peer.podSelector && matches(labels, peer.podSelector.matchLabels)))))
  const prometheus = objects.find(o => o.kind === 'Deployment' && o.metadata.name.endsWith('-observability'))
  assert.equal(admits(9091, prometheus.spec.template.metadata.labels), true)
  assert.equal(admits(9091, prometheus.spec.template.metadata.labels, false), false)
  for (const labels of [{}, { ...prometheus.spec.template.metadata.labels, 'app.kubernetes.io/instance': 'other' }, gateway.spec.template.metadata.labels]) assert.equal(admits(9091, labels), false)
  for (const port of [1, 80, 443, 9080, 9090, 9092, 9180, 65535]) assert.equal(admits(port, {}, false), true)
  assert.equal(admits(9091, {}, false, 'UDP'), true)

  for (const object of objects) {
    if (object.kind === 'Ingress') for (const rule of object.spec.rules) for (const entry of rule.http.paths) {
      assert.notEqual(entry.backend.service.name, service.metadata.name)
      assert.notEqual(entry.backend.service.port.number, 9091)
      assert.notEqual(entry.backend.service.port.name, 'metrics')
    }
    if (object.kind === 'Route') assert.notEqual(object.spec.to.name, service.metadata.name)
    if (object.kind === 'Service' && ['LoadBalancer', 'NodePort'].includes(object.spec.type)) {
      assert.ok(object.spec.ports.every(p => p.port !== 9091 && p.targetPort !== 9091 && p.targetPort !== 'metrics'))
    }
  }
  const routes = yamlDocuments(objects.find(o => o.kind === 'ConfigMap' && o.metadata.name === 'falcone-apisix-standalone').data['apisix.yaml'])[0].routes
  const refusal = routes.find(r => r.id === '1011-metrics')
  assert.deepEqual(refusal, { id: '1011-metrics', uri: path, priority: 400, plugins: { mocking: { response_status: 404, response_example: 'Not Found' } } })
  assert.equal(refusal.uri, path)
  assert.equal(refusal.host, undefined)
  assert.equal(refusal.hosts, undefined)
  assert.equal(refusal.methods, undefined)
  assert.equal(refusal.vars, undefined)
  assert.deepEqual(refusal.plugins, { mocking: { response_status: 404, response_example: 'Not Found' } })
  assert.equal(refusal.upstream, undefined)
  // No host restriction or method restriction, and higher than every other route:
  // the exact path wins for any hostname, including both staging hosts and unknown hosts.
  assert.ok(routes.some(r => r.uri === '/*'), 'console catch-all must remain')
  for (const route of routes.filter(r => r !== refusal)) assert.ok(refusal.priority > (route.priority ?? 0))
  if (!legacy) {
    const values = readYaml(`${umbrellaChart}/values/staging.yaml`)
    for (const section of [values.publicSurface.bindings, values.publicSurface.hostnames, values.publicSurface.certificates.surfaces]) assert.equal(section?.apiMetrics, undefined)
  }
})

for (const exposure of ['Route', 'LoadBalancer']) for (const legacy of [false, true]) test(`${exposure} never publishes the metrics listener (legacy apiMetrics=${legacy})`, () => {
  const args = [...staging, '--set', `platform.network.exposureKind=${exposure}`]
  if (exposure === 'Route') args.push('--set', 'platform.openshift.enabled=true')
  else args.push('--set', 'publicSurface.tls.mode=external')
  if (legacy) args.push('--set-json', 'publicSurface.bindings.apiMetrics={"component":"apisix","serviceName":"","servicePort":"http","path":"/apisix/prometheus/metrics"}',
    '--set', 'publicSurface.hostnames.apiMetrics=api.baas.musematic.ai', '--set', 'publicSurface.certificates.surfaces.apiMetrics=in-falcone-staging-api-tls',
    '--set', 'publicSurface.loadBalancer.ports.apiMetrics=9081')
  const { objects } = render(umbrellaChart, args)
  const metrics = objects.find(o => o.kind === 'Service' && o.metadata.name.endsWith('-apisix-metrics'))
  assert.equal(metrics.spec.type, 'ClusterIP')
  const publicObjects = objects.filter(o => exposure === 'Route' ? o.kind === 'Route' : o.kind === 'Service' && o.spec.type === 'LoadBalancer')
  assert.ok(publicObjects.length)
  for (const object of publicObjects) {
    if (object.kind === 'Route') {
      assert.notEqual(object.spec.to.name, metrics.metadata.name)
      assert.notEqual(object.spec.port.targetPort, 'metrics')
      assert.notEqual(object.spec.port.targetPort, 9091)
    } else assert.ok(object.spec.ports.every(p => p.targetPort !== 'metrics' && p.targetPort !== 9091 && p.port !== 9091))
  }
})

test('metrics selectors follow renamed gateway and Prometheus components', () => {
  const { objects } = render(umbrellaChart, [...staging, '--set', 'apisix.wrapper.componentId=edge', '--set', 'observability.wrapper.componentId=monitor'])
  const service = objects.find(o => o.kind === 'Service' && o.metadata.name.endsWith('-apisix-metrics'))
  const gateway = objects.find(o => o.kind === 'Deployment' && o.metadata.name.endsWith('-edge'))
  assert.deepEqual(service.spec.selector, gateway.spec.selector.matchLabels)
  const policy = objects.find(o => o.kind === 'NetworkPolicy' && o.metadata.name.endsWith('-apisix-metrics'))
  assert.deepEqual(policy.spec.podSelector, gateway.spec.selector)
  const prometheus = objects.find(o => o.kind === 'Deployment' && o.metadata.name.endsWith('-monitor'))
  assert.deepEqual(policy.spec.ingress[0].from, [{ podSelector: prometheus.spec.selector }])
})

test('Argo CD staging admits only the configured operator Prometheus namespace and pods', () => {
  // Staging identity comes from repository configuration, not a live cluster query.
  const peer = {
    namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'observability' } },
    podSelector: { matchLabels: { 'app.kubernetes.io/name': 'prometheus', 'app.kubernetes.io/managed-by': 'prometheus-operator' } },
  }
  const args = [...staging,
    '-f', `${umbrellaChart}/values/staging-cluster.yaml`,
    '-f', `${umbrellaChart}/values/staging-argocd.yaml`,
    '--api-versions', 'monitoring.coreos.com/v1/ServiceMonitor',
  ]
  const check = (objects, expected) => {
    const policy = objects.find(o => o.kind === 'NetworkPolicy' && o.metadata.name.endsWith('-apisix-metrics'))
    const rule = policy.spec.ingress.find(r => r.ports.some(p => p.port === 9091))
    const admits = (namespace, labels) => rule.from.some(p =>
      (p.namespaceSelector ? matches({ 'kubernetes.io/metadata.name': namespace }, p.namespaceSelector.matchLabels) : namespace === 'falcone-bbx') &&
      matches(labels, p.podSelector.matchLabels))
    assert.equal(admits('observability', peer.podSelector.matchLabels), expected)
    assert.equal(admits('observability', { app: 'unrelated' }), false)
    for (const key of Object.keys(peer.podSelector.matchLabels)) {
      const partial = { ...peer.podSelector.matchLabels }
      delete partial[key]
      assert.equal(admits('observability', partial), false)
    }
    assert.equal(admits('other', peer.podSelector.matchLabels), false)
    const monitor = objects.find(o => o.kind === 'ServiceMonitor' && o.metadata.name.endsWith('-gateway'))
    assert.equal(monitor.spec.endpoints[0].port, 'metrics')
  }
  const objects = render(umbrellaChart, args).objects
  const policy = objects.find(o => o.kind === 'NetworkPolicy' && o.metadata.name.endsWith('-apisix-metrics'))
  assert.deepEqual(policy.spec.ingress[0].from.slice(1), [peer])
  check(objects, true)
  const configured = args
  check(render(umbrellaChart, [...args, '--set-json', 'observability.serviceMonitors.gatewayMetricsAllowedFrom=[]']).objects, false)
  const disabled = render(umbrellaChart, [...configured, '--set', 'observability.serviceMonitors.enabled=false']).objects
  const disabledPolicy = disabled.find(o => o.kind === 'NetworkPolicy' && o.metadata.name.endsWith('-apisix-metrics'))
  assert.equal(disabledPolicy.spec.ingress[0].from.length, 1)
})
