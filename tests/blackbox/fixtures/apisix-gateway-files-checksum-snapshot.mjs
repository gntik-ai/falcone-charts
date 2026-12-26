import assert from 'node:assert/strict'

// falcone-charts#179: subtract only the reviewed gateway-files rollout annotation.
const annotation = 'in-falcone.io/gateway-files-checksum'

export function withPriorGatewayFilesChecksum(objects) {
  const prior = structuredClone(objects)
  const deployments = prior.filter((object) => object.kind === 'Deployment' && object.metadata.name === 'falcone-bbx-apisix')
  assert.equal(deployments.length, 1)
  const metadata = deployments[0].spec.template.metadata
  assert.match(metadata.annotations?.[annotation] ?? '', /^[0-9a-f]{64}$/)
  delete metadata.annotations[annotation]
  if (Object.keys(metadata.annotations).length === 0) delete metadata.annotations
  return prior
}
