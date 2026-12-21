# Non-production alpha credentials

`global.alphaBootstrap.enabled` defaults to false. `values/staging.yaml` enables it
for falcone-staging (`falcone`, namespace `in-falcone-staging`). Environments named
`prod` or `production` suppress all additions even if the flag is true. No
production values or workload mounts are changed.

## Credential contract

OpenBao uses the `secret` KV v2 mount. Remote keys below omit that mount, as ESO
expects. Each row has exactly one ExternalSecret. The existing function signer
and platform administrator are reused, without generating a second identity.

| Purpose | OpenBao remote key | ExternalSecret | Kubernetes Secret | Keys |
| --- | --- | --- | --- | --- |
| Functions Ed25519 signer and public trust root (existing) | `control-plane/function-invocation` | `platform-function-invocation` | `in-falcone-function-invocation` | `private-key` (PKCS#8 PEM), `key-id`, `jwks` (public JWKS) |
| Workflow worker Ed25519 pair | `alpha/workflow/worker` | `alpha-workflow-worker` | `in-falcone-alpha-workflow-worker` | `private-key` (PKCS#8 PEM), `public-key` (SPKI PEM) |
| Invoke-route credential | `alpha/workflow/invoke-route` | `alpha-workflow-invoke-route` | `in-falcone-alpha-workflow-invoke-route` | `value` |
| PostgreSQL migration role password | `alpha/workflow/pg-migration` | `alpha-workflow-pg-migration` | `in-falcone-alpha-workflow-pg-migration` | `value` |
| PostgreSQL runtime role password | `alpha/workflow/pg-runtime` | `alpha-workflow-pg-runtime` | `in-falcone-alpha-workflow-pg-runtime` | `value` |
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
`alpha-workflow` read policy grants the five exact alpha paths and is attached
to the ESO role only when the flag is enabled; the platform workload policy
receives no additional access.

A dedicated public OpenSSL container generates each missing record on request.
Generated material exists only in a memory-backed shared volume until OpenBao
accepts it, then is removed. Scalar credentials are exactly 64 lowercase hex
characters with no trailing newline; worker keys use Ed25519 PEM encoding.
New records use KV v2 `-cas=0`. Existing complete records are read and left unchanged; incomplete records or denied operations
fail the Job, without repair or rotation. A competing writer's complete record
is accepted unchanged. Alpha bootstrap logs contain paths only. Each run reads
back the existing records, including after a partial earlier run.

Alpha ExternalSecrets live under `charts/eso/templates/external-secrets/`, use
the ESO subchart’s `eso.refreshInterval`, and run at hook weight 5 after bootstrap
(install -4, upgrade -2).
They create their own target Secrets with Orphan/Retain custody. The realm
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
contract; no facade, worker, database role, functions workload or proof Job is
created by this change.

After sync, verify that the OpenBao seed and realm bootstrap Jobs completed,
all five new ExternalSecrets are Ready, and both clients appear in the platform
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
