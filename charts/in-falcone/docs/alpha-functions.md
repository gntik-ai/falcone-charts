# Python native alpha in falcone-staging

`global.alphaFunctions.enabled` defaults to false and is enabled only in
`values/staging.yaml`. It additionally requires `global.alphaBootstrap.enabled`;
`prod` and `production` suppress all native additions. Turning either flag off
removes the pool and control-plane native bindings. No production values change.
This is a non-production alpha, not production or security qualification.

## Recorded prerequisites and contracts

The administrator's 21 December decision confirms falcone #2220 / PR #2222,
commit `6ddf317456fae1b7697e56071bbf73c284267c46`, CI run `50726873625`:

- Manifest: `ghcr.io/gntik-ai/in-falcone-fn-runtime@sha256:2c15daac5cd38ebbaa9cacacfd1f86754bf2decf4a7a673d459902adcbc0356c`.
- Component layer / artifact id: `sha256:5b1f5a4e00c1000d76ec9fa6bb2e40e1b80d0d170270b7bb23bee1275ab2b4e4`.
- Worker 0.2.8: `docker.io/gntik/falcone-serverless-worker@sha256:0b9d362ad88fac3076c53014b748a6d7b67650748c5dc894e849dcdaf1ae018c`.

Since 0.2.5, the worker prepares listed components before requests and retains prepared results
in the pool cache. See [four-core preparation](#rc-2-four-core-preparation-issue-230) for the current
worker settings and way back. The builder remains the revision 18 digest recorded
in [Functions HTTPS calls and secrets](#rc-1-functions-https-calls-and-secrets-issue-215).

Setting names were checked against falcone's
[request-time handoff at 5fe019b](https://github.com/gntik-ai/falcone/blob/5fe019b/docs/reference/architecture/python-alpha-staging-proof.md),
[native adapter](https://github.com/gntik-ai/falcone/blob/main/docs/contracts/serverless/dispatch-envelope/native-adapter.md),
`apps/control-plane/serverless-native-dispatch.mjs` and
`apps/control-plane/functions-api/revisions/python-component.mjs`.
The pool follows falcone-serverless
[deploy/alpha](https://github.com/gntik-ai/falcone-serverless/tree/main/deploy/alpha)
README, `render.py` and `sizing.json`, including its 1 GiB memory/cache floors,
probes, security context, ports and worker configuration version 2.
The vendored `files/alpha-functions/fetch.py` was originally copied from
[`deploy/alpha/fetch.py` at falcone-serverless revision
`d7ced5210902eea6ceb76faa2b6eebbceda5c248`](https://github.com/gntik-ai/falcone-serverless/blob/d7ced5210902eea6ceb76faa2b6eebbceda5c248/deploy/alpha/fetch.py)
(Git blob `987fef2e7d71ba213c576d39356d354795541581`). Its Python image is the public
Docker Official image digest documented there. No pull secret is attached to
the pool. Nothing runs upstream `render.py` during chart rendering or sync.

## Custody and settings

The [credential bootstrap](alpha-credential-bootstrap.md) adds four
create-only records when the native flag is enabled:

| OpenBao path (under `secret`) | ExternalSecret / target Secret suffix | Properties and consumers |
| --- | --- | --- |
| `alpha/functions/fetch` | `alpha-functions-fetch` / `in-falcone-alpha-functions-fetch` | `value`: 64 lowercase hex characters, no newline; pool token init and #121 seed only |
| `alpha/functions/component-signer` | `alpha-functions-component-signer` / `in-falcone-alpha-functions-component-signer` | `private-key` PKCS#8 PEM and `public-key` SPKI PEM; private projection on control-plane only |
| `alpha/functions/execution-key` | `alpha-functions-execution-key` / `in-falcone-alpha-functions-execution-key` | Ed25519 PKCS#8/SPKI pair; private projection on control-plane only |
| `alpha/functions/dispatcher` | `alpha-functions-dispatcher` / `in-falcone-alpha-functions-dispatcher` | `value`: 64 lowercase hex characters, no newline; control-plane and realm bootstrap reconciliation only |

`alpha-functions-component-signer-public` delivers only `public-key` to a separate
Secret, `in-falcone-alpha-functions-component-signer-public`. The pool receives
only that public projection. The existing invocation signer remains exclusively
on control-plane. The generator's create-only, completeness, race handling,
memory-backed handoff and cleanup behavior is unchanged.

The native dispatcher is a confidential, service-account-only Keycloak client,
`falcone-native-dispatcher`, whose `native-dispatcher.json` payload sets
`fullScopeAllowed: false` on both create and update to exclude Keycloak's
additional `account` audience, with a worker-only audience mapper and a 300-second
access-token lifespan. The realm bootstrap receives a Secret environment reference as in #118, sends it
through stdin and reconciles the mapper separately on existing clients. It adds
no realm role. Its public token endpoint is
`<global.keycloakIssuerBaseUrl>/realms/in-falcone-platform/protocol/openid-connect/token`.
The worker issuer is the same URL with the token path removed. Control-plane
currently has no egress-limiting NetworkPolicy; any future one must permit this
public endpoint on TCP 443.

The control plane receives `FUNCTIONS_NATIVE_ALPHA=true`,
`FUNCTIONS_INSTALLATION_SCOPE=non-production`, `ALPHA_PROOF_SCOPE=falcone-staging`,
`NATIVE_WORKER_URL`, the native dispatcher file path and documented audience
bindings. `FUNCTIONS_NATIVE_SIGNING_KEY_PATH` points to the separate component
private key. Its key id and builder share values with the pool trust-root
renderer (defaults `falcone-staging-alpha-component-1` and
`falcone-staging-control-plane`). `FUNCTIONS_NATIVE_ARTIFACT_BUCKET` uses the
existing private platform bucket, `falcone-platform-system`, already provisioned
by the chart. No tenant bucket or registry credential is involved.

When the alpha proof is enabled, the control-plane executor also receives
`FUNCTIONS_INSTALLATION_SCOPE=non-production` and `ALPHA_PROOF_SCOPE=falcone-staging`
to accept the proof operator service-account tokens on flow routes. It receives
none of the Functions native alpha settings, IDs mount or component signing key.
With the proof disabled, these two variables are absent from the executor.

Control-plane mounts `global.alphaWorkflow.idsConfigMap` as an optional directory
with no subPath, and sets `FUNCTIONS_NATIVE_ALPHA_IDS_FILE` to `ids.json` there.
It can start before seed exists. `FUNCTIONS_NATIVE_ALPHA_ALLOWLIST` is absent.
Missing IDs refuse admission until Kubernetes projects the seed's ConfigMap;
Falcone rereads it on requests. No function id is in values or manifests.

## Sync and worker handoff

- Wave 1: the existing OpenBao seed and #119 self-signed Issuer.
- Wave 2: native ExternalSecrets, public projection, settings/digest ConfigMap,
  relay Certificate, Service, ServiceAccounts, RBAC and pool NetworkPolicy.
- Wave 3: control-plane native settings and a Sync hook that publishes the relay's
  public certificate as `ca.pem` and binary `ca.der` in the identity CA ConfigMap.
  The hook mounts only `tls.crt`, not the relay's private key. The relay follows
  #119's self-signed certificate pattern and pins that certificate as its CA.
- Wave 4: realm bootstrap as an Argo Sync hook, after its wave-2 Secret and
  the base control-plane. Helm retains its existing post-install/upgrade hook.
- Wave 5: reserved for #121's seed Job. This issue creates no seed or proof Job.
- Wave 6: one pool replica, one tenant/workspace, after successful seed completion.

#121 must mount `in-falcone-alpha-functions-fetch` key `value` only into seed,
set `ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE`, and use the recorded manifest digest
for `ALPHA_PROOF_COMPONENT_OCI_DIGEST`: use a ConfigMap key reference to
`in-falcone-alpha-functions-settings` key `ALPHA_PROOF_COMPONENT_OCI_DIGEST`.
That ConfigMap also exposes `artifactDigest` and the full `component.json` binding.
Seed must be a successful wave-5 workload,
not a later hook; IDs existence alone is not the ordering gate. It registers
`sa-alpha-proof-fetcher-<workspaceId>` and deploys the component before the pool.

The first init is a native sidecar serving loopback TLS on a fixed hostname
pinned through hostAliases. It permits only GET of the platform realm JWKS path
the component-list path and the scoped component/signature paths. JWKS goes to internal Keycloak and
component fetches go to control-plane. The worker's pinned identity CA and
fetch.py's documented `FALCONE_FETCH_CA` use the same certificate.
The relay polls its mounted key and certificate every two seconds, including
projected-volume symlink replacements. A valid new pair updates the running TLS
server; unreadable or mismatched updates retain the previous pair and are retried
without logging TLS material. Existing connections finish normally. The component
sync sidecar rebuilds its TLS trust store when the mounted public CA changes.
These shared scripts also serve the additional Functions pools.

Next, `files/alpha-functions/configure.mjs` waits for ids.json, refuses an
unexpected artifact digest, and renders one components.json entry plus worker.toml
using the runtime tenant/workspace. It admits exactly `python@0.25.1`, matching
Falcone's Python language profile and owner-matrix toolchain version, and converts
the public SPKI key to the documented 32-byte trust-root JSON.
The token init reads the fetch secret from its mounted file, obtains a token
from internal Keycloak's platform realm, and writes only the token to a
memory-backed emptyDir. Only the fetch init and sync sidecar read that token. Neither the worker
nor control-plane receives the fetch secret or token volume. Finally fetch.py retrieves each scoped component and signature through the relay.
It checks the digest and asks the loopback relay to verify the detached Ed25519
signature and builder against the public component signer, using the pinned
worker's domain-separated provenance format. The relay mounts artifacts and
that public key read-only. Failed download, digest or provenance checks remove
the pair and retry every 30 seconds. Each failed-attempt line from
`files/alpha-functions/fetch.py` includes exactly one reason: `token_unavailable`,
`tls_error`, `connection_error`, `http_<status>`, `digest_mismatch`,
`signature_refused` or `other`. The diagnostic includes no URL, token, response
body or exception text.
Init cannot complete until every listed component verifies. The worker also
verifies digest, signature, builder and request revision when invoked.

The fetch-token init is a native sidecar: it atomically refreshes its token at
most every 60 seconds and retries issuer failures every 5 seconds. Each fetch
attempt rereads that token, so a pool waiting across the closed Python window
can recover without a pod restart. Neither response bodies nor credentials are
logged.

NetworkPolicy admits execution port 8080 only from the control-plane's exact
pod labels and release namespace. Pool egress permits only cluster DNS,
internal Keycloak and control-plane (the named pools add public HTTPS, see
[RC 1](#rc-1-worker-023-and-the-new-builder-issue-200)). No service-account token,
arbitrary guest egress, compiler, autoscaler or production allowance is supplied.

## Validation and operations

Run `node --test tests/blackbox/alpha-functions/alpha-functions.test.mjs` and the
existing alpha credential/workflow suites, plus Helm lint with the three staging
values overlays. Tests cover disabled/production rendering, pinned images and
component digests, runtime IDs, independent signers, matching identity/audiences,
credential custody, request restrictions and resource waves.

After Argo sync, verify seed success, the CA publisher completion and the pool
Ready at the pinned digest. Verify the control-plane's settings and optional IDs
mount, dispatcher token acquisition against the public HTTPS endpoint, and the
worker accepting the dispatcher token. Inspect logs for credential-free failure
messages. The #121 proof Jobs own the invoke proof; local rendering does not
establish deployed readiness or successful invocation.

Rollback by reverting or disabling `global.alphaFunctions.enabled`. Set
`global.functionBuilds.enabled=false` first or together with disabling the native
alpha, because source builds require it. Argo removes
the pool and native settings; retained OpenBao records and ESO target Secrets
remain for reuse, and Keycloak clients are not automatically deleted.

## Issue #134 findings and administrator handoff

The control plane sets `NATIVE_EXECUTION_KEY_ID=falcone-staging-alpha-execution-1`,
`NATIVE_EXECUTION_KEY_PATH=/var/run/falcone/alpha-execution/private-key`,
`NATIVE_EXECUTION_POOL_PROFILE=falcone-staging-python-alpha` (the worker's
`pool_id`) and `NATIVE_EXECUTION_MAX_LIFETIME_SECONDS=600` (its maximum wall-clock
budget). This separate execution-key Secret is mounted read-only. The worker
accepts verified execution claims, not the signed credential; its dispatcher
trust remains the configured Keycloak issuer and worker audience. No execution
public-key mount is required by the pinned worker. `NATIVE_WORKER_URL` ends in
`/v1/execute`; repository search found no other runtime consumer requiring the
bare origin.

`alpha-workflow/configure.mjs` and `proofScope` already use `flowsWorkspaceId`
directly. The invoker derives its client ID from that scope. Setting
`flowsWorkspaceId = workspaceId` therefore selects the existing functions
workspace for both configuration and `sa-alpha-proof-invoker-<workspaceId>`;
no implementation change is needed. Tests cover this shared-workspace case.
The proof credential projection reuses `functions/operator` and `functions/test`
for the `flows` and `flows-test` JSON entries, without creating accounts or records.

The pool remains in wave 6, after the seed's wave 5. An unready pool cannot
hold the seed's wave. Before 2026-12-28, expect bounded retry logs and an unready
pool while component upload/fetch is refused. The unready pool prevents Argo sync
from finishing, so the PostSync proofs (`alpha-proof-flows` in wave 7 and
`python-functions` in wave 8) will not run until the pool is ready.
From 2026-12-28, verify successful
fetch and signature checks before readiness, then invoke a native Function and
check that admission no longer refuses `GW_ADMISSION_UNAVAILABLE`.
After merge the administrator syncs falcone-staging with prune false. These are
post-deployment checks, not claims established by local tests. Rollback: revert
the merge.


## Issue #143 deployment handoff

A full application sync of falcone-staging (prune false) reruns the realm
bootstrap Job: `templates/bootstrap-job.yaml` already renders
`argocd.argoproj.io/hook: Sync` in wave 4 and
`helm.sh/hook-delete-policy: before-hook-creation`. Argo honors the Helm deletion
policy, recreating the named hook before executing it. No wave or hook change
is needed. Selective resource sync does not run hooks; use a full application
sync for this rollout. The bootstrap's PUT updates the existing native dispatcher
client with `fullScopeAllowed: false`, just as its POST does for a new client.
Verify that the rerun completed and that the dispatcher token has only the worker
audience. From 2026-12-28, verify fetch completion and an accepted native call
with the admitted `python@0.25.1` profile. Local tests do not establish deployment
success.


## Issue #152 beta sync and review notes

Pod readiness waits for `/var/lib/falcone/artifacts/.sync-ready`, written after
the first successful sync round (including a 404 fixed-list fallback), or after
a failed round finishes at least 60 seconds after sync starts. The marker is
ignored by component loading and cleanup. The sync sidecar polls readiness every
two seconds without a startup probe, so the worker can start concurrently. Worker
startup and readiness probes also poll every two seconds, retaining their
600-second and 30-second failure budgets.

After the fixed-list init succeeds, `component-sync` runs the same Python image
and program with `--sync` as a native sidecar (`initContainers`,
`restartPolicy: Always`). It shares the init fetcher's identity, pinned TLS relay,
credential projection and security settings. The worker container is unchanged.
The artifact emptyDir is now 768Mi, with a matching 768Mi ephemeral-storage
request and limit on the sync sidecar. This remains one non-production native
pool in falcone-staging, gated by the existing alpha flags.

Every five seconds it GETs `/v1/platform/functions/components`, forwarding
`If-None-Match` through the relay. The scoped response is
`{generation, components:[{action_id, revision_id, digest, size, active}]}`.
All listed components (including inactive entries) and the fixed list are kept.
A changed snapshot downloads missing bytes and refreshes signatures even for an
unchanged digest. Bounded downloads, length checks, SHA256 and relay provenance
verification complete in a private staging directory before signature-first
rename publication. A failed transfer, verification or full volume leaves
published files intact and does not advance the ETag. A 304 reuses the last
successful list and still runs retention. Components absent from successful
lists for ten minutes are removed; the fixed list is always protected.
A 404 falls back to the fixed list and retries discovery every minute; previously
discovered components age out under the same ten-minute retention rule. Other errors retry with
5/10/20/40/60-second capped backoff, skip removal and never terminate the worker.
Sync logs contain only fixed labels and counts; no identifiers, responses,
credentials or exception text are logged.

PR review statement: replacing individual files by rename is safe for complete
file reads by the running worker, with a revision limitation. Read before this
implementation: falcone-serverless
[`LocalPlatform` at d7ced521, lines 145–210](https://github.com/gntik-ai/falcone-serverless/blob/d7ced5210902eea6ceb76faa2b6eebbceda5c248/worker/src/server/platform.rs#L145-L210).
`artifact()` opens the digest-named file per request and reads it into memory;
`verify_artifact()` separately opens the bounded signature JSON and checks it
against the requested revision. Open descriptors survive rename/unlink, and new
opens see complete files. Different artifact bytes have different digest names.
The pair is not an atomic transaction: signature-first publication avoids a
new artifact without evidence, but an invocation during publication can still
see a missing artifact and fail. Replacing evidence for the same digest with a
new revision can refuse an older revision (including an invocation between its
artifact and signature opens). The worker supports only one signature per
digest; concurrent revisions sharing bytes are not guaranteed. This chart does
not change that worker contract. Retention can likewise refuse a late invocation
after ten minutes of absence. These are beta limitations, not a claim of
zero-disruption rollout.

Validation: the alpha Functions suite includes local-server tests for add,
update, same bytes/new signature, retention, partial responses, unavailable
server, 304, 404, full volume and verification refusal. Staging rendering checks
the native sidecar and storage; existing off/production cases remain covered.
After merge, the administrator syncs falcone-staging and verifies a new/updated
component is invoked without restarting the pool, plus count-only sync logs.
Local tests do not establish deployment success. Rollback: revert the merge.

## Beta source builds (staging enabled)

Source builds are enabled on falcone-staging with `testers: ["*"]` and
`maxConcurrent: 2` (RC 2, issue #227, approved on 1 January 2027).
The single entry `"*"` allows everyone with a writing role in the workspace:
`workspace_owner`, `workspace_admin` or `workspace_developer`, with this workspace
in their verified binding. Falcone enforces these role and binding checks.
The confinement is not security-qualified. Do not enable it for production or
untrusted users. Defaults remain off and no other environment enables builds.
No Functions pool is added; this change is independent of charts issue #155.

The administrator approved this non-production beta on 24 December 2026.
The builder image is pinned to
`ghcr.io/gntik-ai/falcone-function-builder@sha256:63c2ef2f9ee4f6efe2f3da5885b53372a513ab02c5aa5ee725b3230a8948cffa`
(see [issue #215](#rc-1-functions-https-calls-and-secrets-issue-215)).
This staging-only beta runs until 31 December 2026. This builder also builds Java
and .NET, and gives a Python Function its plain settings during a call. Falcone
offers Java and .NET with falcone #2335, which imports the same language profile
matrix. The builder also builds Go (falcone-serverless #531; in Falcone with
falcone #2324), JavaScript and TypeScript (falcone-serverless #525 and #529; in
Falcone with falcone #2293). No other build setting changes. Tags are refused.

`global.functionBuilds` defaults to `enabled: false`, `builderImage: ""`,
`testers: []`, and `maxConcurrent: 2` (allowed range 1–2). Enabling requires
`global.alphaFunctions.enabled`, alpha bootstrap and the staging environment.
The list accepts either user names or exactly one entry `"*"`; combining `"*"`
with names or putting it inside a name is refused. An empty list allows nobody.
The control plane enforces the tester list (or writing roles for `"*"`) and concurrency;
the chart supplies `FUNCTIONS_SOURCE_BUILD=beta`, comma-separated
`FUNCTIONS_SOURCE_BUILD_TESTERS`, `FUNCTIONS_BUILD_NAMESPACE`,
`FUNCTIONS_BUILDER_IMAGE` and `FUNCTIONS_BUILD_MAX_CONCURRENT`.

Deploy the wildcard setting only after falcone #2502 (`5bdc3e3`) runs on
falcone-staging. An older Falcone reads `"*"` as a user name, so nobody could
deploy. Before returning to an older version, first restore
`testers: ["superadmin", "falcone-tester", "falcone-developer"]` and sync.
That same list and sync roll back this staging change. After merge, the
administrator syncs falcone-staging; the environment change restarts the control
plane. After sync, the administrator verifies access with a developer, a viewer
and a tenant administrator on staging.

The `<release>-function-builds` namespace enforces restricted Pod Security,
blocks ingress and all egress except TCP 8444 to control-plane pods, with no DNS
egress, and has quotas for three Jobs/pods, CPU, memory and ephemeral storage.
Persistent storage
is prohibited. The control-plane service account receives only namespaced build
Job/ConfigMap/Secret create/get/list/delete and Pod get/list permissions.
Build pods must disable service-account token automounting, use restricted pod
security settings and bounded emptyDir storage; the companion Falcone code owns
Job creation and cleanup. The chart configures the published builder image; the companion Falcone code
supplies the implementation.

Upload transport follows the alpha relay TLS pattern: cert-manager generates
the certificate, and the existing CA publisher exposes only its public CA.
The `function-build-upload-tls` listener previously loaded its pair only at startup;
it now uses the same two-second polling and TLS context replacement as the relay.
Its script checksum also changes the control-plane pod template on script updates.
`FUNCTIONS_BUILD_UPLOAD_URL_BASE` is
`https://falcone-function-build-upload.internal:8444`;
`FUNCTIONS_BUILD_UPLOAD_CA_FILE` points to the mounted public PEM. Falcone copies
that public CA into each build. `FUNCTIONS_BUILD_UPLOAD_HOST_IP` comes from the
control plane's `status.podIP`; Falcone sets Job `hostAliases` for the URL host
to that IP, so build pods need no DNS. The fixed hostname appears in the
certificate's `dnsNames`. These environment names, host alias and upload route
follow companion falcone PR #2296 (`apps/control-plane/function-builds/job.mjs`).
Deployment prerequisite: falcone PR #2304 (issue #2299) must be merged, and
staging must already run it or receive it with the same sync. After merge, the
administrator approves and delivers the falcone-staging sync, together with the
Falcone image of falcone #2335; this change does not start a run. After sync, a
named tester deploys a Python Function from source in the staging console and
verifies that it still builds and runs, and that one in Java and one in .NET build
and run. Local render
tests do not establish deployment success.
The TLS sidecar accepts POST `/v1/internal/function-builds/<build-id>/result` and
GET `/v1/internal/function-builds/<build-id>/packages/<sha256>` (exactly 64 lower-case
hex digits, no query or request body). HEAD and all other routes are refused.
Package responses stream with backpressure, a 10 MiB limit, a 60-second total
deadline and at most four concurrent reads per build pod. Only status, content type
and length are forwarded. Logs contain method, validated build id, status and byte
count, never the token or raw URL. Upload limits remain unchanged.
The local control plane authenticates the same one-time token and checks build
ownership; package reads do not consume it (up to 30 files with repeats, then the
result upload). The namespace quota admits three builds with an additional package
container each (requests 50m CPU/64 MiB, limits 200m/128 MiB), including the
LimitRange's default ephemeral storage request and limit. No Secret values are rendered by this feature.

To go back to the previous builder, put the worker back as well
(see [the way back](#rc-1-worker-025-workspace-secrets-and-restarts-issue-206)).
To turn source builds off instead,
set `global.functionBuilds.enabled=false`.

## Functions pools for named workspaces (beta, non-production)

`global.functionsPools` is a list of at most four entries `{name, tenantId, workspaceId}`,
empty by default. It is for falcone-staging only (native engines, until 31 December 2026): it
needs `alphaFunctions` and is refused in production scope, for two entries naming the same
workspace or the same name, and for more than four entries. `name` is lower case, at most 20
characters; both ids match `^[A-Za-z0-9_-]{1,128}$`. The tenant and workspace must already exist,
and must not be in the `alpha-proofs` tenant, whose identities belong to the alpha pool.

Named pools admit `python@0.25.1`, `javascript@1.41.0` (also TypeScript), `go@0.44.0`,
`java@0.14.1` and `dotnet@0.8.0-preview00011`; the alpha pool stays on Python only.

Each entry renders, on the model of the alpha pool and with the same images and sidecars, its own
`<release>-alpha-functions-pool-<name>` Deployment, Service, ServiceAccount, NetworkPolicy and
artifact volume, an ids ConfigMap `in-falcone-alpha-functions-pool-<name>-ids`, and its own fetch
credential: OpenBao record `alpha/functions/pool-<key>-fetch` (generated by the existing create-only
bootstrap, read through its own exact-path policy line), ExternalSecret
`alpha-functions-pool-<key>-fetch` and Secret `in-falcone-alpha-functions-pool-<key>-fetch`.
`<key>` is the first 20 hex characters of `sha256("<tenantId>/<workspaceId>")`, so a pool name given
to another workspace gets another credential.
The pool's worker accepts only its own tenant and workspace and starts with no component; its
`fetch-token` container requests a token as `sa-alpha-proof-fetcher-<workspaceId>` with only its own
secret. Its NetworkPolicy selects only its own pods, admits only the control plane on TCP 8080 and
reaches only DNS, Keycloak, the control plane and public addresses on TCP 443, so no pool can call
another.

### Registration

Job `in-falcone-alpha-functions-pools-registration` (Argo Sync hook, wave 5) is rendered whenever
the list is non-empty (or `functionsPoolsRetire` is set), with or without `alphaProof`. Falcone's service-account route registers
fetchers only for `alpha-proofs`, so the Job writes the same records itself, using the control-plane
image's `kc-admin.mjs` and `tenant-store.mjs` and the control plane's PostgreSQL and Keycloak admin
settings. For each pool it checks that the workspace belongs to the tenant, then creates:

- a platform-realm client `sa-alpha-proof-fetcher-<workspaceId>` with the pool's secret, fixed
  `tenant_id` and `workspace_id` claims and the control plane's audience;
- the `service_accounts` row for it. The control plane treats a token of this client without the
  row as revoked.

A rerun reuses both, sets the client secret to the mounted Secret (through the Keycloak admin API)
and, for every pool, reports success only after a token was issued with it. So a changed secret is
repaired by the next sync, not before. It refuses a revoked row, a client bound to another tenant or workspace, and an
enabled client without a row. A refusal fails the Job and so the sync, before wave 6.

### Removal

On each run the Job first disables (never deletes) the client of every row it created whose tenant
and workspace no entry names, and rejects that client's already issued tokens. The alpha pool's
identity was not created by this Job and is never touched. Adding the entry again re-enables it.

An empty list renders nothing, so it cannot run the Job by itself. After removing the last pool, set
`global.functionsPoolsRetire: true` and run one full sync; the Job alone is rendered and disables all
of them. Set it back to `false` afterwards.

### Control plane and limits

The control plane gets `NATIVE_WORKER_POOLS_FILE=/var/run/falcone/functions-pools/pools.json`, a
read-only mount of ConfigMap `in-falcone-alpha-functions-pools` listing exactly
`{tenantId, workspaceId, workerUrl, audience, poolProfile}` per entry. An older Falcone ignores it.
With an empty list nothing above is rendered and the manifests are unchanged.

Two things depend on Falcone, not on this chart. Sending each call to the workspace's pool is the
companion change. Since falcone #2299 (PR #2304), a pool's component list contains the function ids
in the existing native alpha allow list (`allowList` of the alpha proof ids ConfigMap) and also the
Functions whose active revision came from a succeeded source build.

Requests per pool (worker 250m CPU and 1Gi, plus the relay, token and sync sidecars): 500m CPU and
1120Mi memory, worker memory limit 3Gi (four calls of at most 512 MiB plus one preparation). Four pools total 2 CPU and 4480Mi. The
registration Job requests 50m CPU and 128Mi while it runs.

Rollback: set `global.functionsPools` to `[]` and `global.functionsPoolsRetire` to `true` for one
full sync (see Removal). Without the flag the pools' clients stay enabled. Registry rows and secrets
are retained.

Named workspace pools run four calls concurrently; the alpha pool remains at one.
On SIGTERM the TLS relay stops accepting connections and drains active requests for at most
five seconds before exiting successfully. Token refresh and component sync exit successfully
at once; an interrupted initial component fetch still fails.

## RC 1: worker 0.2.3 and the new builder (issue #200)

falcone-staging runs both images from falcone-serverless commit
[`ad8caabe9029`](https://github.com/gntik-ai/falcone-serverless/commit/ad8caabe9029):

| Image | New | Way back |
| --- | --- | --- |
| Worker (alpha and named pools) | 0.2.3: `docker.io/gntik/falcone-serverless-worker@sha256:4ff5fd476885e10de0ccc4cfce266db100a8854b6121d2adfeb29b766dc16630` | 0.2.2: `docker.io/gntik/falcone-serverless-worker@sha256:8b6aef81f474791785dcca3068892d7563e21957f200635aaed4bcfc0a7a42c3` |
| Function builder | `ghcr.io/gntik-ai/falcone-function-builder@sha256:80cb40a0a0ff145eee76ef212d3eab0e0f17de211201b5bcc76b4da7aed23b1d` | `ghcr.io/gntik-ai/falcone-function-builder@sha256:69f58d3ac668f552f3ca511f24005bacc29448cd668de81bd68b25e3d3f93fe4` |

They bring falcone-serverless #546 (the worker says whether a version is prepared), #547
(removes prepared versions nothing uses), #548 and #555 (plain settings in every language) and
#549 (HTTPS calls to allowed addresses). The worker's settings file does not change: the cache
clean-up defaults (one hour) are wanted, and `egress.allow_list` stays empty because Falcone sends
the allowed hosts with each call. The worker also offers `GET /metrics` on `metrics_port`; this
chart allows staging’s observability pods to read port 9090 of the named pools.
The alpha pool stays closed. See [runtime observability](runtime-observability.md).

### Network rule

The pods of the named pools (`global.functionsPools`), and only those, may also open TCP 443 to
public addresses. The alpha pool's rule does not change. The rule is `0.0.0.0/0` and `::/0` with
the exceptions of the native workflow worker's `http.request` rule, plus multicast and reserved
ranges (the full list is in `templates/alpha-functions-pools.yaml`). The network rule cannot tell
hosts apart: the worker checks each Function's host list, the certificate and that every resolved
address is public.

### Order and way back

falcone #2411 must be on staging first, because it lets Falcone accept both builders. Then, after
the merge, the administrator makes a full sync of falcone-staging and checks that all Beta
Functions answer, that one new Function per language works and that an update has no slow first
call. Local render tests do not establish this.

To go back, put **both** former digests back together (or revert the pull request), then make a full
sync. Functions built in the meantime with the HTTPS helper stop working after going back and must
be deployed again.

Issues #206 and #210 replace both images of this section; #210 gives the current versions and way back.

## RC 1: worker 0.2.5, workspace secrets and restarts (issue #206)

Historical image pair and way back; superseded by issue #210 below.

Issue #206 paired worker 0.2.5 with the revision 15 builder. For current image
digests and the supported way back, see [issue #215](#rc-1-functions-https-calls-and-secrets-issue-215).

Everything below is on only where named pools (`global.functionsPools`) are enabled. Default and
production values render as before, and so do the alpha pool's `worker.toml` and the
`alpha-workflow-worker` Deployment.

### Workspace secrets

- The control plane gets `FUNCTIONS_SECRET_GRANT_PORT=8096` and the container port `secret-grant`.
- The ClusterIP Service `<release>-control-plane-secrets` selects only the control plane's pods and
  exposes only 8096. There is no gateway route and no ingress, and the public Service is unchanged.
- Each named pool's `worker.toml` gets
  `secrets_endpoint = "http://<release>-control-plane-secrets.<namespace>.svc.cluster.local:8096/v1/internal/host-secrets"`
  and `ready_after_prepare_ms = 480000`.
- The named pools' egress rule admits the control plane on 8096.
- **No NetworkPolicy limits ingress to the control plane.** None is added, because it would also cut
  other traffic to the control plane. The network therefore does not stop other pods from opening
  8096; the route's own checks in Falcone are what protect it. Traffic on it is plain HTTP inside
  the cluster. No secret value is in Git or in the rendered manifests.

The control plane also gets `FUNCTION_EGRESS_ENABLED="true"` and, beside it,
`PUBLIC_DOMAIN_ROOT` from `global.functionsPublicDomainRoot`. With falcone #2385 (PR #2431),
a Function may name the internet hosts it may call; the control plane refuses the installation's
root domain and its subdomains. Staging sets the root to `baas.musematic.ai`, covering the console
and the `api.`, `iam.` and `realtime.` hosts. An empty root with named pools enabled fails chart
rendering; the default is empty and installations without pools render unchanged. A missing or
invalid root in Falcone causes host-naming deployments to fail with `HTTP_EGRESS_MISCONFIGURED`.
No network rule changes for it: the named pools already reach public addresses on TCP 443 (issue #200).

After the administrator synchronizes staging, verify the control plane has
`PUBLIC_DOMAIN_ROOT=baas.musematic.ai`. With an image containing #2385 (PR #2431), verify that a
Function naming an allowed external host is no longer refused with `HTTP_EGRESS_MISCONFIGURED`
and installation hosts remain refused. To roll back this domain setting, revert the pull request
and synchronize staging. Production values are unchanged.

### Restarts

- A named pool's `component-sync` has a `startupProbe` on `.sync-ready` (every 2 s, 60 failures), so
  the worker starts only after the first download. This replaces #192's choice for the named pools;
  the alpha pool keeps no startup probe.
- The named pool Deployment has `progressDeadlineSeconds: 900`, because a pool may prepare for up to
  480 s before it is ready.
- With two engine copies, the containers `engine` and `tls-terminator` of the engine Deployment sleep
  10 s in `preStop`, and the pod has `terminationGracePeriodSeconds: 45`. With one copy, or without
  named pools, the engine renders as before.

### Order and way back

After the merge the administrator makes a full sync of falcone-staging. Proof on staging, which the
render tests do not give: a Function reads a workspace secret in every language, and a pool restart
and an engine restart under constant calls show no call over 5 s and no refused start.

To go back, revert the pull request and make a full sync; check that the
`<release>-control-plane-secrets` Service is gone. Never put back only one image: worker 0.2.3 and
the former builder go together. The key `secrets_endpoint` exists since worker 0.2.4 and
`ready_after_prepare_ms` since 0.2.5, so going back to 0.2.3 must remove both keys (the revert does).

## RC 1: Functions HTTPS calls and secrets (issue #215)

Issue #215 introduced HTTPS calls and secrets. The alpha and named Functions pools now use worker 0.2.8:
`docker.io/gntik/falcone-serverless-worker@sha256:0b9d362ad88fac3076c53014b748a6d7b67650748c5dc894e849dcdaf1ae018c`.
Staging uses the revision 18 Function builder:
`ghcr.io/gntik-ai/falcone-function-builder@sha256:63c2ef2f9ee4f6efe2f3da5885b53372a513ab02c5aa5ee725b3230a8948cffa`.
Deploy these only together. Go, Java and .NET Functions gain HTTPS calls and
secrets through the helpers. Previously built Functions continue to answer.
The real clock support introduced in #210 remains available.

The named pools have no `matrix_version` or `matrix_sha256` allowance pin in their
configuration source or generated `worker.toml`. No pin is added. Revision 18 at
falcone-serverless `7714a6b4165906851058119b96972d2eea117f0c` has matrix digest
`sha256:0c05ee67279aee873c1ce1f58cfdb1c9089bf59c93ee42d2da4bcbe32433125c`.
The five interactive profiles match revision 18's toolchainVersion values supplied
by the administrator: javascript 1.41.0 (also TypeScript), python 0.25.1,
go 0.44.0, dotnet 0.8.0-preview00011 and java 0.14.1. They are identical to
revision 17, so the list stays unchanged. The alpha worker.toml is unchanged.

Merge only after falcone #2451 is on staging and accepts matrix revision 18
(this prerequisite is complete). After merge the administrator syncs
falcone-staging and verifies that Go, Java and .NET each call an outside address,
read a secret and are refused an address outside the allowlist. Also verify that
previously built Functions still answer and a pool restart has no failed calls.
Render tests do not provide this live proof.

### Way back

Revert this pull request, then perform a full sync. Restore worker 0.2.6
`docker.io/gntik/falcone-serverless-worker@sha256:682acd240806ace76b2bdc13715d4a7f043742b36346856b24f4f02432889af1`
and builder
`ghcr.io/gntik-ai/falcone-function-builder@sha256:cdea2febae916a12b4b82836ad37464c74ebcf75eb1559f8d2f932dc0978bd60`
only together. After rollback, Go, Java and .NET Functions that use a helper may
need a deployment without it. Python, JavaScript and TypeScript are not affected.
This rollback is historical; the RC 2 section below gives the current way back.

## RC 2: four-core preparation (issue #230)

Worker 0.2.8 prepares new components with as many threads as its CPU limit has
whole cores, capped at four (falcone-serverless #568). Set
`global.functionsPoolsWorkerCpuLimit` to change the CPU limit of all named pool
workers; its default is `"4"`. Their CPU request stays 250m, memory request/limit
stays 1Gi/3Gi and ephemeral-storage request/limit stays 1Gi/5Gi. The alpha pool
keeps its CPU limit of 2 and its worker.toml is unchanged. The builder remains
revision 18 at the digest above; the language matrix is unchanged.

No `compile_threads` is configured: the worker derives it from the CPU limit.
For a quick preparation rollback of only the named pools, add `compile_threads = 1`
to the worker TOML produced only in
`charts/in-falcone/files/alpha-functions-pools/configure.mjs`, beside
`ready_after_prepare_ms`. To cover both the alpha pool and every named pool, add
it instead in `charts/in-falcone/files/alpha-functions/configure.mjs`, beside
`pool_id`: the named-pool script imports the alpha configuration. Never add it
to both files, which would produce a duplicate TOML key. In either case it must
be a top-level key before the first table (`[egress]`), not appended to the end
of the generated text. Perform a full falcone-staging sync afterwards.

No chart quota or LimitRange applies to the pool namespace: the build and large-task
quotas govern separate namespaces. Each named pool needs 2 more CPU in limits
than before, including its second pod during an update (`maxSurge: 1`): 4 more
CPU per updating pool, or 16 more for four simultaneously updating pools.
Requests and scheduling reservations do not increase.

After merge, the administrator performs a full falcone-staging sync; both named
and alpha workers restart for the new digest. Compare first calls of new
Functions in all six languages before and after, calls of other Functions during
preparation, older Functions, and a pool restart without failed calls. Watch
memory during four-thread preparation: the unchanged memory limit must cause no
OOMKilled restart. These are administrator checks, not render-test claims.

### Way back for RC 2

Revert the merge and perform a full sync. Restore worker 0.2.7:
`docker.io/gntik/falcone-serverless-worker@sha256:7abf37d46a5b6bb6280769f91b9ef7275fba3802f037427d7ad8fe812780754d`.
The builder stays unchanged and the prepared-component cache remains valid.
