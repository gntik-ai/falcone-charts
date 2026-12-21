# Non-production workflow alpha (#119)

The `global.alphaBootstrap.enabled` predicate installs this alpha only outside
`prod`/`production`. Staging enables it; production values and flag-off renders
contain no workflow alpha resources, facade credential generation, invoke-route
mounts or `FLOWS_NATIVE_*` settings. There are no production value changes.

## Image provenance

Both GHCR images are from falcone-workflow [PR #453](https://github.com/gntik-ai/falcone-workflow/pull/453),
`staging-images` [run 50732660898](https://github.com/gntik-ai/falcone-workflow/actions/runs/50732660898),
commit `fe5a3d77cac5a85fa1af3b08aef6816739e4ae2d`, tag `git-fe5a3d77cac5`:

| Process | Immutable reference |
| --- | --- |
| Engine, configuration init, PostgreSQL roles init, TLS relay, migration | `ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:9e951e3fdb6f90ca2890f7ccdbd6297910639ee4c4969101964924f4e2a36a68` |
| Worker and invoke-credential refresher | `ghcr.io/gntik-ai/falcone-workflow-alpha-worker@sha256:f035214c05eae8ec2d235f56374b46616a11d5996c0eab4ca773c2e070f664df` |

The chart uses these digests directly, with no tag. The migration wrapper launches
`node dist/alpha/migrate-cli.js` from the engine image. The executor consumes the
client deployed by falcone PR #2224 at `ef98c61` (`git-ef98c61` in staging Argo values).
The superseded #448 release-images run is not an installation prerequisite.

## Sync and scope handoff

The existing OpenBao credential seed runs in Argo Sync wave 1. Alpha ExternalSecrets,
public configuration, relay script, network policies and the engine Certificate
are wave 2 (the self-signed Issuer is wave 1). The ordinary migration Job is wave 3;
its roles init creates `alpha_workflow_migration` and `alpha_workflow_runtime` in
falcone's PostgreSQL and a dedicated `falcone_workflow_alpha` database. Both roles
are unprivileged, have separate #118 passwords, and inherit no other roles.
The migration role owns the database/schema; migrations grant the runtime role
DML without DDL. Only the migration Job mounts the migration password and the
PostgreSQL administrator password. Engine/worker receive the runtime password.
No database URL containing a password is persisted or rendered.

The control-plane is wave 0. The executor is wave 3, after its facade Secret and
engine Certificate in wave 2, alongside the migration Job so migration failure
does not hold back executor rollouts. Its init combines the engine public
certificate and existing OpenBao CA into a public CA bundle. It receives no engine TLS private key. The engine's `tls-terminator` mounts
`/scripts/tls-terminator.mjs` from `in-falcone-alpha-workflow-relay`, independently
of the roles ConfigMap. It forwards HTTPS :8443 to the engine on loopback :8080.
Engine and worker are ordinary single-replica Deployments in wave 6, with no Helm
or Argo hooks, and use HTTP `/readyz` health probes. Engine readiness includes the
pinned implementation's real PostgreSQL/runtime-role/schema check.

Wave **5 is reserved for #121's proof seed** and has no resource in this chart.
The seed must be a **Sync-phase resource or Sync hook** in wave 5, after both
control-plane and executor and before engine/worker. It must not be PostSync:
engine/worker wait in init for ids.json, so a PostSync seed would deadlock sync.

Both pods start in `wait-for-proof-ids`. They read the `ids.json` key of the
optional projected ConfigMap volume named by **`global.alphaWorkflow.idsConfigMap`**
(default `in-falcone-alpha-proof-ids`), with `optional: true` and no `subPath`
mount so the projection receives ids.json when the seed creates it. The value
must be non-empty when enabled.
They wait indefinitely, without a literal staging scope or fallback, until
`tenantId` and `workspaceId` are non-empty strings. Other #2219 fields, including
`flowsWorkspaceId`, `namedWorkspaceId`, `functions`, `namedFunctionIds` and
`allowList`, do not replace that scope. Init writes only public engine/worker JSON
into an emptyDir. This chart does **not** create the ids ConfigMap. #121 must set
`ALPHA_PROOF_IDS_CONFIGMAP` from the same chart value and create it through the
seed. Argo CD shows **falcone-staging Progressing until #121's seed has run**.
The proof Jobs and functions alpha are separate issues.

## Identity and invoke credential

[The bootstrap contract](alpha-credential-bootstrap.md) defines the one new
`alpha/workflow/facade` Ed25519 identity. Its private key is mounted only on the
executor; the engine gets a public-only projection. A shared chart helper sets
issuer, audience, caller and key ID in `engine.json.facadeIdentity` and the matching
`FLOWS_NATIVE_ISSUER`, `_AUDIENCE`, `_CALLER` and `_KEY_ID`. The executor also gets
`FLOWS_NATIVE_ALPHA=true`, `_URL` (HTTPS), `_PRIVATE_KEY_FILE` and `_PLANS=[]`.
At ef98c61, falcone defines no fixed facade audience, issuer, caller or key ID;
it reads them from `FLOWS_NATIVE_*` without defaults. These are chart-set values:
audience `falcone-workflow-alpha`, issuer the engine HTTPS service URL, caller
`control-plane-executor`, and key ID `alpha-workflow-facade-v1`. They are the
shared trust contract configured on both sides, not upstream constants.
The falcone adapter initializes with these inputs; the proof later admits plans
through the cohort operator path. The worker's separate Ed25519 identity uses
#118's worker record. No executor receives the function-invocation signing key.

Worker init fetches the realm's OpenID discovery, public and JWKS endpoints using
the internal realm base derived from `KEYCLOAK_JWKS_URL`, and uses the **exact**
`KEYCLOAK_AUDIENCE` from the executor's ConfigMap. It reads the issuer from that
discovery response, matching tokens requested through the same internal base.
With request-host-derived Keycloak issuers this differs from the public
`KEYCLOAK_ISSUER`; neither host is hard-coded. The realm's active public key is matched against its RS256
signing JWKS entry, rather than choosing an arbitrary/passive key. `worker.json`
contains its real kid and SPKI PEM, realm issuer and audience. No realm keys or
service account tokens are invented or stored in values.

The worker refresher posts `client_credentials` to that realm's internal token
endpoint as `sa-alpha-proof-invoker-<workspaceId>`, using the mounted
`in-falcone-alpha-workflow-invoke-route` Secret's `value`. The worker itself never
mounts that client secret. The refresher validates the returned issuer, audience,
kid and remaining lifetime before atomically renaming a mode **0400** token file
on a **Memory** emptyDir. The worker reads it only through `FWA_INVOKE_SECRET_FILE`
on each invocation. The refresher renews at 70% of remaining lifetime and retries
failures every five seconds, without a readiness probe or a dependency on client
registration. No response, token or exception detail is logged; the access token
exists only in process memory and the memory-backed shared volume. The worker
NetworkPolicy permits the internal Keycloak token/JWKS endpoint. #119 creates,
changes and enables no Keycloak client; #121 owns invoker registration.

On realm signing-key rotation, roll out the worker after the realm publishes its
new active RS256 key; init re-fetches discovery issuer, active kid and SPKI
through the internal base. Also roll out the worker when realm issuer/hostname
configuration changes, so its trust matches tokens issued at that base. Keep the prior verification
key available during the overlap. A mismatched token kid fails closed until that
rollout; the refresher does not silently change the worker's pinned trust. For
facade/worker signing-key rotation, update the corresponding retained OpenBao
record through the separately approved rotation process and restart the matching
signer and engine after ESO updates both projections. Restart the relay and
executor after engine certificate renewal so both load the renewed certificate
and public trust bundle.

## Verification and rollback

After sync, check the migration Job completed, engine and worker images match the
recorded digests, and both are waiting in init before the seed and Ready after it.
Check the executor flows adapter initialized and that no log contains credentials
or tokens. The proof itself belongs to #121. Reverting removes the workloads,
refresher and executor native settings; PostgreSQL roles, database/schema and
OpenBao records remain for a separate cleanup decision.

Run `node --test tests/blackbox/alpha-workflow/alpha-workflow.test.mjs` and the
existing alpha-credential-bootstrap, helm-adoption-contract,
reviewer-blockers-contract and function-invocation isolation suites with Helm and
PyYAML available. Tests keep synthetic responses and generated test keys in
process memory, with no credential/key files.
