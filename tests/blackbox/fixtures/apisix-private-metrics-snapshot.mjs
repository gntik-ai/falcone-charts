import assert from 'node:assert/strict'

// #222: restore only the exact reviewed public-metrics refusal for historical hashes.
const current = `  # Refuse metrics on the public listener for every host, before the console catch-all.
  # Prometheus reads the dedicated, NetworkPolicy-protected export server on 9091.
  - id: "1011-metrics"
    uri: "/apisix/prometheus/metrics"
    priority: 400
    plugins:
      mocking:
        response_status: 404
        response_example: "Not Found"
`
const previous = `  # Prometheus metrics endpoint (fix-apisix-metrics-target #606). The prometheus plugin is
  # enabled globally below (global_rules); the public-api plugin exposes its export endpoint
  # at /apisix/prometheus/metrics on the gateway port. Before this route that path fell through
  # to the web-console catch-all (/* @ 10) and returned HTML, so the Prometheus target was DOWN.
  # Highest priority so it wins over every proxy route; no upstream (public-api serves it).
  - id: "1011-metrics"
    uri: "/apisix/prometheus/metrics"
    priority: 400
    methods: ["GET"]
    plugins:
      public-api: {}
`

export function withPublicMetricsRoute(text) {
  assert.equal(text.split(current).length, 2, 'exactly one reviewed metrics refusal must exist')
  return text.replace(current, previous)
}

export function withPriorPrivateMetrics(objects) {
  const prior = structuredClone(objects)
  const name = 'falcone-bbx-apisix-metrics'
  const added = prior.filter(o => o.metadata.name === name)
  assert.equal(added.length, 2)
  const labels = {
    'helm.sh/chart': 'in-falcone-0.4.19',
    'app.kubernetes.io/name': 'in-falcone',
    'app.kubernetes.io/instance': 'falcone-bbx',
    'app.kubernetes.io/managed-by': 'Helm',
    'app.kubernetes.io/part-of': 'in-falcone',
  }
  const gateway = { 'app.kubernetes.io/name': 'apisix', 'app.kubernetes.io/instance': 'falcone-bbx' }
  assert.deepEqual(added.find(o => o.kind === 'Service'), {
    apiVersion: 'v1', kind: 'Service', metadata: { name, labels: { ...labels, 'in-falcone.io/metrics': 'gateway' } },
    spec: { type: 'ClusterIP', selector: gateway, ports: [{ name: 'metrics', port: 9091, targetPort: 9091, protocol: 'TCP' }] },
  })
  assert.deepEqual(added.find(o => o.kind === 'NetworkPolicy'), {
    apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: { name, labels },
    spec: {
      podSelector: { matchLabels: gateway }, policyTypes: ['Ingress'],
      ingress: [
        { from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/name': 'observability', 'app.kubernetes.io/instance': 'falcone-bbx' } } }], ports: [{ protocol: 'TCP', port: 9091 }] },
        { ports: [{ protocol: 'TCP', port: 1, endPort: 9090 }, { protocol: 'TCP', port: 9092, endPort: 65535 }, { protocol: 'UDP' }, { protocol: 'SCTP' }] },
      ],
    },
  })
  const config = prior.find(o => o.kind === 'ConfigMap' && o.metadata.name === 'falcone-bbx-apisix-config-file')
  // Restore only export-server settings; writable mounts and log hygiene stay hashed.
  if (config) {
    const current = 'enable_export_server: true\n    export_addr:\n      ip: 0.0.0.0\n      port: 9091'
    assert.equal(config.data['config.yaml'].split(current).length, 2)
    config.data['config.yaml'] = config.data['config.yaml'].replace(current, 'enable_export_server: false')
  }
  const prometheus = prior.find(o => o.kind === 'ConfigMap' && o.metadata.name === 'falcone-bbx-prometheus-config')
  const target = 'falcone-bbx-apisix-metrics.falcone-bbx.svc.cluster.local:9091'
  assert.equal(prometheus.data['prometheus.yml'].split(target).length, 2)
  prometheus.data['prometheus.yml'] = prometheus.data['prometheus.yml'].replace(target, 'falcone-bbx-apisix.falcone-bbx.svc.cluster.local:9080')
  return prior.filter(o => !added.includes(o))
}
