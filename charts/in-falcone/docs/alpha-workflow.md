# Non-production workflow beta (#161)

The `global.alphaBootstrap.enabled` predicate installs this alpha only outside
`prod`/`production`. Staging enables it; production values and flag-off renders
contain no workflow alpha resources, facade credential generation, invoke-route
mounts or `FLOWS_NATIVE_*` settings. There are no production value changes.

## Image provenance

For RC 2 items 12, 14 and 29 (#238), falcone-staging uses engine tag
`git-0d48a35a57b2`, commit `0d48a35`, built by `staging-images` run
53293161851. The administrator checked the digest in the registry.
An approval can ask for values and send reminders (falcone-workflow #493).
A failed run can continue from the step that failed (#495). A step no longer
reads the whole table of steps (#496, the quicker query tracked in #494).
A step can name the step that follows when it fails using `onError`
(falcone-workflow #487). Step names such as `ask`, `format` and `index` work
in expressions (#485), and a restored database works (#483).
Falcone-workflow #490 / #491 add waiting steps, late timers, retries and expired
leases as metrics on port 9464. Delivery is falcone-staging only, risk R2.

| Process | Immutable reference |
| --- | --- |
| Engine, its configuration inits and TLS relay, PostgreSQL roles init, migration | `ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:ad2b45eebf696f6ade8f0767540282a4f0522ec28c20c7f75c25ddedc562dfa1` |
| Worker's configuration init | `ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:1fefafd141b6d029f1fa0b5a3880f702877590b7ab2728bbe24bd0ccde78f039` |
| Worker and invoke-credential refresher | `ghcr.io/gntik-ai/falcone-workflow-alpha-worker@sha256:35ed6275b9549c374e15f89d9631e580de7e8aa52e9d4f068eb7ae96cb06bed7` |

The workflow chart uses these digests directly, with no tag. Unrelated Functions
script containers retain their previous engine-image pin through the shared
`engineImage` helper; the engine Deployment and the migration Job use
`betaEngineImage`. The worker's `wait-for-proof-ids` init uses
`workerHelperImage`, which holds the previous engine digest so that the worker
Deployment does not change and its pod does not restart. The migration wrapper launches
`node dist/alpha/migrate-cli.js` from the engine image. The executor consumes the
client deployed by falcone PR #2224 at `ef98c61` (`git-ef98c61` in staging Argo values).

## Sync and scope handoff

The existing OpenBao credential seed runs in Argo Sync wave 1. Alpha ExternalSecrets,
public configuration, relay script, network policies and the engine Certificate
are wave 2 (the self-signed Issuer is wave 1). The ordinary migration Job is wave 3.
Its new name, `in-falcone-alpha-workflow-migrate-0d48a35a57b2`, replaces the previous
`in-falcone-alpha-workflow-migrate-b6f6b1d5c810` name. On the upgrade sync Argo
creates a fresh Job rather than updating a completed Job's immutable pod template;
normal Job health blocks wave 6 until it succeeds. It uses the new engine digest
for both roles init and migration. Retain the completed Job for inspection; no
TTL or hook deletion can make its success disappear during the sync.
This engine brings no new migration; the database stays at 011.
The earlier #236 rollout introduced migration 011: two indexes, two read policies and
`workflow_metrics_totals()`. The Job grants the function to the runtime role
itself. A fresh database applies 001–011.

Its roles init creates `alpha_workflow_migration` and `alpha_workflow_runtime` in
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
Engine and worker are ordinary Deployments in wave 6, with no Helm or Argo hooks,
and use HTTP `/readyz` health probes. The engine defaults to two replicas with
RollingUpdate; the original worker remains one replica with Recreate. Engine
readiness includes the pinned implementation's real PostgreSQL/runtime-role/schema
check. See [RC1 rolling updates](rc1-rolling-updates.md) for replica-one rollback,
connection budgets and capacity.

Wave **5 runs #121's proof seed** (`in-falcone-alpha-proof-seed`).
The seed must be a **Sync-phase resource or Sync hook** in wave 5, after both
control-plane and executor and before engine/worker. It must not be PostSync:
engine/worker wait in init for ids.json, so a PostSync seed would deadlock sync.

Both pods start in `wait-for-proof-ids`. They read the `ids.json` key of the
optional projected ConfigMap volume named by **`global.alphaWorkflow.idsConfigMap`**
(default `in-falcone-alpha-proof-ids`), with `optional: true` and no `subPath`
mount so the projection receives ids.json when the seed creates it. The value
must be non-empty when enabled.
They wait indefinitely, without a literal staging scope or fallback, until
`tenantId` and `flowsWorkspaceId` are non-empty strings. The flows workspace is
used as the engine/worker workspace scope, preserving the existing proof handoff. Init writes only public engine/worker JSON
into an emptyDir. This chart does **not** create the ids ConfigMap. #121 must set
`ALPHA_PROOF_IDS_CONFIGMAP` from the same chart value and create it through the
seed. Argo CD remains Progressing until the seed has run.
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

## Compatibility findings

This engine brings no new migration; the database stays at 011.
The earlier #236 rollout introduced migration 011: two indexes, two read policies and
`workflow_metrics_totals()`, granted to the runtime role by the migration Job.
The new engine image was not started or tested against a database here.

The findings below were made for the earlier upgrade to commit `d68c5a93f3b5`,
which added migrations 006–008. Reviewed falcone-workflow main and the
`d68c5a93f3b5` versions of
[`persistence/migrate.ts`](https://github.com/gntik-ai/falcone-workflow/blob/d68c5a93f3b5/packages/engine/src/persistence/migrate.ts)
and [`alpha/host.ts`](https://github.com/gntik-ai/falcone-workflow/blob/d68c5a93f3b5/packages/engine/src/alpha/host.ts).
Their blob IDs matched main: `a41ebe4aae62f3856cde068e832f8b591d10195d`
and `f526b1082f4ccb6e124e986168320c7821b8435d`, respectively.

* 006 graph timers adds nullable `timers.payload` and an index.
* 007 timer dispatch adds defaulted `failure_count`, nullable `retry_at`, an
  index, and `due_graph_timer_scopes()`. Its SECURITY DEFINER owner is the existing
  unprivileged migration role; its owner-specific discovery policy works with
  FORCE RLS. The migrator grants EXECUTE to the runtime role, not PUBLIC.
* 008 run controls adds nullable/defaulted history columns and the FORCE-RLS
  `run_control_idempotency` table. The migrator grants runtime SELECT/INSERT.

No new migration-role privilege, chart-managed runtime grant or required setting
is needed. The existing migration owner owns the schema and tables and can create
the function and policy without superuser/BYPASSRLS. Runtime remains without DDL
or role membership. The host checks SELECT on the new table, timer columns and
EXECUTE on the function, so readiness fails closed on an incomplete migration.
The existing four-field engine configuration is still accepted;
`hostedWorkerIdentity` remains absent for #154.

The administrator verified that upgrade on 25 December 2026 using PostgreSQL
16, separate owner/runtime roles and falcone-workflow code at commits `fe5a3d77`
and `d68c5a93`. All checks passed: the old migrator installed 1–5; the old engine
completed one run and left another open; the new migrator applied exactly 6, 7
and 8, then applied nothing on a second invocation. The new engine became ready
as the runtime role, finished the open run, listed old runs, reran one and
executed a parallel flow. A separate workspace saw none of those runs. That was
a code-level test: the image containers themselves were not started.

## Administrator delivery, verification and rollback

Perform a full sync of falcone-staging. Verify that the newly named wave-3 Job
was created, ran and completed successfully before the new wave-6 engine started.
The database stays at 011; this engine brings no new migration and the Job
has nothing new to apply. Check that the engine
is ready and its `image`/`imageID` match the recorded digest, that the worker pod
is still the same one as before the sync, and that the standing Beta flows finish
as before. Test one flow with an error exit and one with a step named `ask`.
Do not treat a retained old completed migration Job as evidence of
this upgrade.

First let runs using a form, a reminder or a continuation end, because the older
engine does not know them. Flows without them are not affected.

Rollback must update both the engine image pin and the migration Job name. Revert
the whole pull request, which restores them together:

* Engine: `ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:a4f7f1ef4d946822e4acd5549a6251dc73de3e070e0d6332b5cbfcfe6c12b4b9`.
* Migration Job: `in-falcone-alpha-workflow-migrate-b6f6b1d5c810`.

Then perform a full sync. The worker image does not change. The migration Job image
comes from `betaEngineImage`, including its roles init. Changing that helper alone
would patch a completed Job's immutable pod template and fail sync in wave 3,
blocking the wave-6 engine rollback. The revert gives the `b6f6b1d5c810` Job its
original template, so a retained one is left as it is.

Migration 011 stays in the database, which stays at 011; the rollback engine
knows it. Keep monitoring enabled, including `FalconeScrapeTargetDown`.
Retain roles, database, OpenBao records and the existing proof configuration. The administrator approves delivery and
performs a full sync. Verify the migration Job has completed, both engine targets are up,
`falcone_workflow_*` series are present, no engine alert fires, both engine copies
use the new digest, a flow with a pause, loop and approval completes during the
update, and the engine and native flow-worker restart round ends with all runs completed. The native flow worker
already repeats reports until accepted and retains its image. Reverting and fully
syncing rolls the two engine copies one after another so flows continue.

Run `node --test tests/blackbox/alpha-workflow/alpha-workflow.test.mjs` and the
existing alpha-credential-bootstrap, helm-adoption-contract,
reviewer-blockers-contract and function-invocation isolation suites with Helm and
PyYAML available. Tests keep synthetic responses and generated test keys in
process memory, with no credential/key files.

Sandbox validation does not run suites requiring Docker, user namespaces or
unavailable old Git history, including the credential-runtime image checks.
GitHub checks run those suites. The administrator's database compatibility proof
above is separate from the local chart/render tests.

On SIGTERM the TLS terminator stops accepting connections and lets active requests finish
for at most five seconds, then exits successfully. Idle connections do not delay shutdown.
Credential refresh exits successfully immediately. Terminator changes roll the engine pod
through its pod template checksum.
