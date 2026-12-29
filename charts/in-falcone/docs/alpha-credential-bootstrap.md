# Non-production alpha credentials

`global.alphaBootstrap.enabled` defaults to false. `values/staging.yaml` enables it
for falcone-staging (`falcone`, namespace `in-falcone-staging`). Environments named
`prod` or `production` suppress all additions even if the flag is true. No
production values or workload mounts are changed.

## Credential contract

OpenBao uses the `secret` KV v2 mount. Remote keys below omit that mount, as ESO
expects. Each credential row has one ExternalSecret; workflow public-only projections are described below. The original workflow bootstrap leaves the existing invocation signer and
platform administrator unchanged. Native components use the separate signer
described in the #120 extension below.

| Purpose | OpenBao remote key | ExternalSecret | Kubernetes Secret | Keys |
| --- | --- | --- | --- | --- |
| Function invocation Ed25519 signer (existing; not the native component signer) | `control-plane/function-invocation` | `platform-function-invocation` | `in-falcone-function-invocation` | `private-key` (PKCS#8 PEM), `key-id`, `jwks` (public JWKS) |
| Workflow facade Ed25519 pair | `alpha/workflow/facade` | `alpha-workflow-facade` | `in-falcone-alpha-workflow-facade` | `private-key` (PKCS#8 PEM), `public-key` (SPKI PEM) |
| Workflow worker Ed25519 pair | `alpha/workflow/worker` | `alpha-workflow-worker` | `in-falcone-alpha-workflow-worker` | `private-key` (PKCS#8 PEM), `public-key` (SPKI PEM) |
| Invoke-route credential | `alpha/workflow/invoke-route` | `alpha-workflow-invoke-route` | `in-falcone-alpha-workflow-invoke-route` | `value` |
| PostgreSQL migration role password | `alpha/workflow/pg-migration` | `alpha-workflow-pg-migration` | `in-falcone-alpha-workflow-pg-migration` | `value` |
| PostgreSQL runtime role password | `alpha/workflow/pg-runtime` | `alpha-workflow-pg-runtime` | `in-falcone-alpha-workflow-pg-runtime` | `value` |
| Flow webhook encryption key | `alpha/workflow/flow-trigger-key` | `flow-trigger-key` | `in-falcone-flow-trigger-key` | `value` |
| Dispatcher client secret | `alpha/workflow/dispatcher` | `alpha-workflow-dispatcher` | `in-falcone-alpha-workflow-dispatcher` | `value` |
| Platform admin for falcone #2219's seed (existing) | `iam/superadmin` | `iam-superadmin` | `in-falcone-superadmin` | `password` |

The platform administrator's username is `superadmin` (also stored as `username`
at **`secret/iam/superadmin`**); its realm is `in-falcone-platform`. The seed should
use the existing Secret, without printing its password. The function signer path
and Secret can be overridden with the existing `global.functionInvocation` values.
No registry credential is generated.

## Lifecycle and identities

Fresh installs extend `openbao-init`; upgrades, including Argo's install-mode
upgrade semantics, extend `openbao-function-invocation-seed`. The existing
OpenBao bootstrap identity writes the records. A separate
`alpha-workflow` read policy grants the six exact alpha paths and is attached
to the ESO role only when the flag is enabled; the platform workload policy
receives no additional access.

A dedicated public OpenSSL container generates each missing record on request.
Generated material exists only in a memory-backed shared volume until OpenBao
accepts it, then is removed. Scalar credentials are exactly 64 lowercase hex
characters with no trailing newline; worker and facade keys use the same Ed25519 PEM generation pattern.
New records use KV v2 `-cas=0`. Existing complete records are read and left unchanged; incomplete records or denied operations
fail the Job, without repair or rotation. A competing writer's complete record
is accepted unchanged. Alpha bootstrap logs contain paths only. Each run reads
back the existing records, including after a partial earlier run.

Alpha ExternalSecrets live under `charts/eso/templates/external-secrets/`, use
the ESO subchart’s `eso.refreshInterval`, and are ordinary resources in Argo CD
sync wave 2. They create their own target Secrets with Orphan/Retain custody.
The existing upgrade credential seed retains its Helm hook behavior; when alpha
is enabled its Argo annotation makes it a Sync hook in wave 1, before these
managed consumers. Its generator and memory-backed handoff are otherwise unchanged.
The facade adds just one generated record, `alpha/workflow/facade`, using the
worker's exact Ed25519 pattern. Only control-plane-executor mounts its private
key. `alpha-workflow-facade-public` and `alpha-workflow-worker-public` project only
`public-key` from their respective existing records into separate Secrets for the
engine. They generate no additional identities. The function-invocation signing
key remains control-plane only. The realm
bootstrap at weight 10 reads the dispatcher Secret through `secretKeyRef` and
sends its value to Keycloak through stdin, with no secret in Helm payloads,
response files or logs. It reconciles both clients on every run, even when the
one-shot marker already matches:

- `falcone-workflow-dispatcher`: confidential client, client-secret authentication,
  service accounts enabled; browser and direct password grants disabled. Its
  access tokens carry audience `falcone-workflow-facade`.
- `falcone-workflow-facade`: bearer-only OIDC resource client.

The dispatcher audience mapper is applied only when the client is created.
Keycloak ignores protocol mappers on client updates, so an existing dispatcher
client must already have this mapper; this reconciliation does not repair it.

`in-falcone-alpha-workflow-identity` is a non-secret ConfigMap containing `issuer`,
`jwks-uri`, `audience`, `dispatcher-client-id`, `dispatcher-secret-name`, and
`dispatcher-secret-key`. Issuer and JWKS URLs follow the chart's configured
Keycloak URLs and platform realm. This supplies the workflow facade's identity
contract for the pre-existing dispatcher. The separate workflow engine/worker
installation and executor facade are described in [alpha-workflow.md](alpha-workflow.md).
No functions workload or proof Job is created here.

After sync, verify that the OpenBao seed and realm bootstrap Jobs completed,
all six credential ExternalSecrets and the two public-only projections are Ready, and both clients appear in the platform
realm. Job logs must show paths without values. Reverting disables generation
and realm reconciliation; OpenBao records and retained target Secrets persist
for reuse. As with other chart-provisioned clients, removing configuration does
not delete already provisioned Keycloak clients.

## Tests

Run `node --test tests/blackbox/alpha-credential-bootstrap/alpha-credential-bootstrap.test.mjs` for offline
create-only/race/failure checks and Helm rendering checks when Helm is installed.
The offline KV stub keeps its state in memory. Concurrent generator/seed tests
use non-secret OpenSSL stand-ins to check generation, skip, storage, cleanup and
failure signaling on two runs, including scalar byte lengths. The actual worker
OpenSSL commands are also checked through pipes for a matching Ed25519 PEM pair;
these keys stay in process memory. No test credentials or keys are written to files.

## Native functions extension (#120)

When `global.alphaFunctions.enabled` is also true, three additional create-only
records and their exact ESO policy paths are included: `alpha/functions/fetch`
and `alpha/functions/dispatcher` (scalar values), and
`alpha/functions/component-signer` (Ed25519 PKCS#8/SPKI pair). A public-only
ExternalSecret projects only the latter's `public-key`. The original invocation
signer is not reused. See [alpha-functions.md](alpha-functions.md) for custody,
realm reconciliation and sync ordering. These additions are absent with the flag
off or in production; existing workflow records are unchanged.

## Native execution extension (#134)

With native alpha enabled, `alpha/functions/execution-key` is a fourth
create-only record, generated by the same memory-backed Ed25519 bootstrap.
`alpha-functions-execution-key` reads it through ESO into
`in-falcone-alpha-functions-execution-key`. Only control-plane mounts its
`private-key`, read-only at `/var/run/falcone/alpha-execution/private-key`.
It is independent of the invocation and component signers. Its public key is
stored in OpenBao, but the pinned worker needs no projection: Falcone's
`native-attempt.mjs` verifies the execution credential locally and dispatches
verified claims. The worker authenticates the dispatcher through its existing
Keycloak issuer/audience trust. No additional account or realm role is created.

When native alpha is enabled, `alpha-proof-credentials` maps `flows` to the
existing `functions/operator` record and `flows-test` to `functions/test`.
No flow credential records or accounts are added. This ExternalSecret only
renders with native alpha enabled; disabled-alpha installations have no mapping.


For the native dispatcher, `templates/bootstrap-payload-configmap.yaml` supplies
`native-dispatcher.json` with `fullScopeAllowed: false` on both client creation
and update, keeping the token audience limited to the worker. A full staging
application sync reruns the existing wave-4 realm bootstrap Sync hook, whose
`before-hook-creation` policy recreates the named Job and applies the PUT to an
existing client. Use a full application sync with prune false, rather than a
selective sync, which skips hooks. See the [Functions deployment handoff](alpha-functions.md#issue-143-deployment-handoff).

### Flow webhook encryption key

The create-only record `alpha/workflow/flow-trigger-key` holds property `value`,
64 lowercase hex characters from 32 random bytes. ExternalSecret
`flow-trigger-key` delivers Secret `in-falcone-flow-trigger-key`; only the
native control-plane executor receives it as required `FLOW_TRIGGER_SECRET_KEY`.
It encrypts stored webhook signing secrets in the database. Replacing it makes
every stored webhook secret unreadable; new webhook secrets must then be made.

After #194 is merged, the administrator must perform a normal full sync to
falcone-staging before falcone #2380 is used. The full sync creates the record
and exact-path read policy through the existing hooks before the executor needs
them. Do not use selective sync: it does not run the hooks.
Verify that POST https://baas.musematic.ai/v1/flow-hooks/unknown reaches the
executor and that the executor starts with the key. Roll back by reverting the
chart change and performing a full sync; retain the OpenBao record and value
unchanged, and do not use #2380 until this configuration is restored.
