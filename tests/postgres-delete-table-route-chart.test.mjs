import assert from 'node:assert/strict'
import test from 'node:test'
import { readYaml, umbrellaChart } from './blackbox/fixtures/blackbox.mjs'

test('table deletion uses the signed-in creation policy and reaches only the executor table endpoint', () => {
  const { routes } = readYaml(`${umbrellaChart}/files/apisix/standalone/apisix.yaml`)
  const matches = routes.filter((route) => route.id === '2005-table-delete')
  assert.equal(matches.length, 1)
  const [deletion] = matches
  const creation = routes.find((route) => route.id === '2005-tables')
  assert.equal(routes.indexOf(deletion), routes.indexOf(creation) + 1)
  assert.deepEqual(deletion.methods, ['DELETE'])
  assert.equal(deletion.uri, creation.uri)
  assert.equal(deletion.priority, 285)
  assert.equal(deletion.priority, creation.priority)
  assert.ok(deletion.priority > routes.find((route) => String(route.id) === '2005').priority)
  assert.ok(deletion.priority < routes.find((route) => route.id === '2005-key').priority)
  assert.deepEqual(deletion.plugins, creation.plugins)
  assert.deepEqual(deletion.upstream, creation.upstream)
  assert.deepEqual(deletion.vars, [['uri', '~~', '^/v1/postgres/databases/[^/]+/schemas/[^/]+/tables/[^/]+$']])
  const pattern = new RegExp(deletion.vars[0][2])
  const list = '/v1/postgres/databases/example/schemas/public/tables'
  assert.ok(pattern.test(`${list}/test_table`))
  for (const path of [
    list, `${list}/`, `${list}/test_table/`,
    ...['columns', 'indexes', 'rows', 'columns/id'].map((suffix) => `${list}/test_table/${suffix}`),
    `${list}/test_table/other/deeper`,
    '/v1/postgres/databases//schemas/public/tables/test_table',
    '/v1/postgres/databases/example/schemas//tables/test_table',
  ]) assert.equal(pattern.test(path), false, `${path} must not use table deletion`)
})
