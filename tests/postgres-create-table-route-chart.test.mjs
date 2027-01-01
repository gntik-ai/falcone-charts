import assert from 'node:assert/strict'
import test from 'node:test'
import { readYaml, umbrellaChart } from './blackbox/fixtures/blackbox.mjs'

test('signed-in administrator table creation routes to executor while other DDL stays on control plane', () => {
  const { routes } = readYaml(`${umbrellaChart}/files/apisix/standalone/apisix.yaml`)
  // Match the static APISIX predicates, as in the Postgres bearer route tests.
  // Authentication is performed by the selected route's plugins.
  function selectRoute(method, uri, headers = {}) {
    return [...routes].sort((a, b) => b.priority - a.priority).find((route) => {
      const matchesUri = route.uri.endsWith('*')
        ? uri.startsWith(route.uri.slice(0, -1)) : uri === route.uri
      return matchesUri && (!route.methods || route.methods.includes(method))
        && (route.vars ?? []).every(([variable, operator, pattern]) => {
          assert.equal(operator, '~~')
          return new RegExp(pattern).test(variable === 'uri' ? uri : headers[variable.slice(5)] ?? '')
        })
    })
  }

  const path = '/v1/postgres/databases/wsdb_default_beta/schemas/public/tables'
  const selected = selectRoute('POST', path)
  assert.equal(selected?.id, '2005-tables',
    `POST ${path} for a signed-in administrator must reach the executor; route 2005 sends it to the control plane (404 NO_ROUTE)`)
  const data = routes.find((route) => route.id === '2005-data')
  assert.deepEqual(selected.upstream, data.upstream)
  assert.deepEqual(selected.plugins, data.plugins)
  assert.equal(selected.uri, '/v1/postgres/*')
  assert.equal(selected.priority, 285)
  assert.deepEqual(selected.methods, ['POST'])
  assert.deepEqual(selected.vars, [['uri', '~~', '^/v1/postgres/databases/[^/]+/schemas/[^/]+/tables$']])
  const position = routes.indexOf(selected)
  assert.equal(routes[position - 1].id, '2005-data')
  assert.equal(routes[position + 1].id, '2005-table-delete')
  assert.equal(String(routes[position + 2].id), '2006')
  assert.equal(selectRoute('POST', path, { apikey: 'flc_' })?.id, '2005-key')

  for (const [method, uri] of [
    ...['GET', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].map((method) => [method, path]),
    ...[
      '/v1/postgres/databases',
      '/v1/postgres/databases/wsdb_default_beta/schemas',
      '/v1/postgres/databases/wsdb_default_beta/schemas/public/views',
      `${path}/`, `${path}/example`, `${path}/example/columns`, `${path}/example/indexes`,
      '/v1/postgres/databases//schemas/public/tables',
      '/v1/postgres/databases/wsdb_default_beta/schemas//tables',
    ].map((uri) => ['POST', uri]),
  ]) {
    assert.equal(String(selectRoute(method, uri)?.id), '2005', `${method} ${uri} must stay on the control plane`)
  }
})
