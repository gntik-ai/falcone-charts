import assert from 'node:assert/strict'
import { withPriorApisixStandaloneDefault as subtractStandalone } from './apisix-standalone-default-snapshot.mjs'

// Keep the recorded pre-change fixtures and hashes intact. Subtract only #220's
// exact route and two comments before applying historical checks.
export function withPriorApisixStandaloneDefault(objects) {
  const prior = structuredClone(objects)
  const config = prior.find((object) => object.kind === 'ConfigMap' && object.metadata.name === 'falcone-apisix-standalone')
  assert.ok(config)
  const text = config.data['apisix.yaml']
  const creation = text.match(/^  - id: "2005-tables"\n[\s\S]*?(?=^  # Delete a table)/gm)
  assert.equal(creation?.length, 1)
  const comment = "  # Delete a table with a signed-in user's token -> executor (falcone #2400). Same plugins as 2005-tables.\n"
  const deletion = comment + creation[0]
    .replace('id: "2005-tables"', 'id: "2005-table-delete"')
    .replace('methods: ["POST"]', 'methods: ["DELETE"]')
    .replace('/tables$', '/tables/[^/]+$')
  assert.equal(text.split(deletion).length, 2, 'subtract exactly one deletion route with the creation policy')
  const currentComment = '  # Creating and deleting a table are the only DDL routes opened: everything else under /v1/postgres/databases stays on 2005.'
  assert.equal(text.split(currentComment).length, 2)
  config.data['apisix.yaml'] = text.replace(deletion, '').replace(currentComment,
    '  # No other DDL route is opened: everything else under /v1/postgres/databases stays on 2005.')
  return subtractStandalone(prior)
}
