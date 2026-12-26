import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { assertSuccess, combined, readYaml, repoRoot, run, umbrellaChart, yamlDocuments } from './blackbox/fixtures/blackbox.mjs'

// The apisix container mounts these files with subPath, which Kubernetes never updates in a
// running pod. A change to one of them reaches the gateway only if it also replaces the pods.
const chartPath = relative(repoRoot, umbrellaChart)
const self = fileURLToPath(import.meta.url)
const digest = /\b[0-9a-f]{64}\b/g
const ownAnnotation = ['example.com/installation-owned', 'kept']

const changes = [
  {
    file: 'files/apisix/standalone/apisix.yaml (one route)',
    source: 'files/apisix/standalone/apisix.yaml',
    edit: (text) => text.replace('priority: 285', 'priority: 286'),
    configMap: 'falcone-apisix-standalone',
    key: 'apisix.yaml',
  },
  {
    file: 'files/apisix/plugins/issuer-jwks-auth.lua',
    source: 'files/apisix/plugins/issuer-jwks-auth.lua',
    edit: (text) => `${text}\n-- changed plugin\n`,
    configMap: 'falcone-issuer-jwks-auth',
    key: 'issuer-jwks-auth.lua',
  },
  {
    file: 'the generated config.yaml',
    source: 'templates/apisix-config-file.yaml',
    edit: (text) => text.replace('enable_export_server: false', 'enable_export_server: true'),
    configMap: 'falcone-apisix-config-file',
    key: 'config.yaml',
  },
]

function render(chart) {
  const result = run('helm', ['template', 'falcone', chart, '--namespace', 'falcone',
    '--set-string', `apisix.podAnnotations.${ownAnnotation[0].replace('.', '\\.')}=${ownAnnotation[1]}`], { timeout: 0 })
  assertSuccess(result, 'chart render')
  // Secrets are dropped; only ConfigMaps and pod templates are compared.
  return yamlDocuments(result.stdout).filter((object) => object.kind !== 'Secret')
}

function podTemplates(objects) {
  return new Map(objects.filter((object) => object.spec?.template)
    .map((object) => [`${object.kind}/${object.metadata.name}`, object.spec.template]))
}

function configData(objects, { configMap, key }) {
  const found = objects.find((object) => object.kind === 'ConfigMap' && object.metadata.name === configMap)
  assert.ok(found, `ConfigMap ${configMap}`)
  return found.data[key]
}

// A digest kept by hand in values.yaml cannot move on its own. The report asks for a chart test
// that then fails and names the value to put in; look for it among the repository's tests.
function staleDigestIsReported(change, scratch) {
  const annotations = readYaml(join(umbrellaChart, 'values.yaml')).apisix.podAnnotations ?? {}
  const current = Object.values(annotations).flatMap((value) => String(value).match(digest) ?? [])
  if (current.length === 0) return false

  const copy = join(scratch, 'repo')
  cpSync(repoRoot, copy, {
    recursive: true,
    filter: (path) => !['.git', 'node_modules'].includes(basename(path)),
  })
  if (existsSync(join(repoRoot, 'node_modules'))) symlinkSync(join(repoRoot, 'node_modules'), join(copy, 'node_modules'))

  const candidates = readdirSync(join(repoRoot, 'tests'), { recursive: true })
    .filter((name) => name.endsWith('.test.mjs') && resolve(repoRoot, 'tests', name) !== self)
    .filter((name) => {
      const text = readFileSync(join(repoRoot, 'tests', name), 'utf8')
      return text.includes('podAnnotations') && /sha-?256/i.test(text)
    })
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const runCopy = (name) => run(process.execPath, ['--test', join('tests', name)], { cwd: copy, env, timeout: 0 })
  const source = join(copy, chartPath, change.source)
  const original = readFileSync(source, 'utf8')

  return candidates.some((name) => {
    writeFileSync(source, original)
    if (runCopy(name).status !== 0) return false
    writeFileSync(source, change.edit(original))
    const result = runCopy(name)
    return result.status !== 0 && (combined(result).match(digest) ?? []).some((value) => !current.includes(value))
  })
}

for (const change of changes) {
  test(`a change of ${change.file} replaces the gateway pods`, (t) => {
    const scratch = mkdtempSync(join(tmpdir(), 'falcone-gateway-rollout-'))
    t.after(() => rmSync(scratch, { recursive: true, force: true }))
    const chart = join(scratch, 'chart')
    cpSync(umbrellaChart, chart, { recursive: true })

    const before = render(chart)
    const source = join(chart, change.source)
    const original = readFileSync(source, 'utf8')
    const edited = change.edit(original)
    assert.notEqual(edited, original, `test setup: ${change.source} was not changed`)
    writeFileSync(source, edited)
    const after = render(chart)

    assert.notEqual(configData(after, change), configData(before, change),
      `test setup: ConfigMap ${change.configMap} must carry the change`)
    const [old, updated] = [podTemplates(before), podTemplates(after)]
    const gateway = 'Deployment/falcone-apisix'
    for (const templates of [old, updated]) {
      assert.equal(templates.get(gateway).metadata.annotations?.[ownAnnotation[0]], ownAnnotation[1],
        "an installation's own podAnnotations must keep working")
    }
    for (const [name, template] of old) {
      if (name !== gateway) assert.deepEqual(updated.get(name), template, `${name} pod template must not change`)
    }

    const rolled = !isDeepStrictEqual(updated.get(gateway).metadata.annotations, old.get(gateway).metadata.annotations)
    assert.ok(rolled || staleDigestIsReported(change, scratch),
      `ConfigMap ${change.configMap} changes but the pod template of ${gateway} stays the same (and no chart test `
      + 'reports an out-of-date digest), so a sync keeps the running pods and their old subPath-mounted files')
  })
}
