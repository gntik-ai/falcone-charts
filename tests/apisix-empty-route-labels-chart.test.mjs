import assert from 'node:assert/strict'
import test from 'node:test'
import { assertSuccess, readYaml, run, umbrellaChart, yamlDocuments } from './blackbox/fixtures/blackbox.mjs'

test('default and staging APISIX routes omit empty labels and retain both live-change routes', () => {
  const liveRoutes = readYaml(`${umbrellaChart}/files/apisix/realtime-sse-defaults.yaml`).routes
  const emptyLabels = []

  for (const profile of ['default', 'staging']) {
    // Local rendering uses the checked-in dependencies and needs no cluster or network.
    const args = ['template', 'falcone', umbrellaChart, '--namespace', 'falcone']
    if (profile === 'staging') args.push('-f', `${umbrellaChart}/values/staging.yaml`)
    const result = run('helm', args, { timeout: 0 })
    assertSuccess(result, `${profile} chart render`)
    const configMaps = yamlDocuments(result.stdout).filter((object) => object.kind === 'ConfigMap')
    const standalone = configMaps.find((object) => object.metadata.name === 'falcone-apisix-standalone')
    assert.ok(standalone?.data?.['apisix.yaml'], `${profile}: standalone route table exists`)
    const routes = yamlDocuments(standalone.data['apisix.yaml'])[0].routes
    assert.ok(Array.isArray(routes), `${profile}: standalone routes are an array`)

    const inspectLabels = (route, location) => {
      for (const [label, value] of Object.entries(route.labels ?? {})) {
        if (value === '') emptyLabels.push(`${profile}: ${location}: ${route.name ?? route.id}: ${label}`)
      }
    }
    for (const route of routes) inspectLabels(route, 'standalone apisix.yaml')

    let payloadCount = 0
    for (const config of configMaps) {
      for (const [key, body] of Object.entries(config.data ?? {})) {
        if (!/^route-.*\.json$/.test(key)) continue
        payloadCount++
        inspectLabels(JSON.parse(body), `${config.metadata.name}/${key}`)
      }
    }
    assert.ok(payloadCount > 0, `${profile}: bootstrap route JSON payloads exist`)

    for (const expected of liveRoutes) {
      const matches = routes.filter((route) => route.id === expected.routeId)
      assert.equal(matches.length, 1, `${profile}: ${expected.name} remains in the standalone table`)
      const actual = matches[0]
      assert.equal(actual.name, expected.name)
      assert.equal(actual.uri, expected.uri)
      assert.deepEqual(actual.methods, expected.methods)
      assert.deepEqual(actual.vars, expected.vars)
      assert.equal(actual.priority, expected.priority)
      assert.deepEqual(Object.fromEntries(Object.entries(actual.labels ?? {}).filter(([, value]) => value !== '')),
        Object.fromEntries(Object.entries(expected.labels).filter(([, value]) => value !== '')),
        `${profile}: ${expected.name} retains its other labels`)
    }
  }

  assert.deepEqual(emptyLabels, [],
    'APISIX rejects routes with empty label values (string too short, expected at least 1); omit these labels:\n'
    + emptyLabels.join('\n'))
})
