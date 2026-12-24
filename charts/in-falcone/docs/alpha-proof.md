# Staging seed and proof Jobs

`global.alphaProof.enabled` defaults to false and is enabled by staging values.
It requires both the credential/workflow alpha (`global.alphaBootstrap.enabled`)
and the functions alpha (`global.alphaFunctions.enabled`): the shared seed
registers both clients and deploys a native Python component. With either
prerequisite disabled, or environment `prod`/`production`, these Jobs and their
ExternalSecrets, policies and identities are absent. Production values are unchanged.

The command contract is Falcone at `465a965` (#2219, #2224–#2226), specifically
`docs/reference/architecture/python-alpha-staging-proof.md` and
`docs/contracts/workflow/alpha-staging-proof.md`. The image is the existing
control-plane image from the staging overlays, managed by image-updater. There
is no separate proof image pin. The chart adapter runs in `/repo` and forwards
these exact arguments to the image’s `/repo/scripts/alpha-proof.mjs` exported
`main` entry point:

- `node /settings/runner.mjs seed`
- `node --import /settings/identity.mjs /settings/runner.mjs run flows`
- `node --import /settings/identity.mjs /settings/runner.mjs run python-functions`

The seed is a **Sync** hook in wave **5**, after the control plane, executor,
realm bootstrap and credential projections, and before the workflow engine,
workflow worker and native pool in wave **6**. PostSync would deadlock the seed
against the workflow pods waiting for ids.json. The flows proof runs in PostSync wave **7**, followed by the functions proof in
wave **8**, after the Sync resources are Healthy. Serial execution keeps the
functions workflow smoke from adding activations during the flows proof’s
exact-activation-count check. A failed seed stops
the sync before the native pool starts. Hooks retain their logs until the next
sync replaces them; each has `backoffLimit: 0` so a partial failed journey is
left for inspection rather than retried automatically.

## Without Temporal

With `temporal.enabled=false`, the flows, flows-rehearsal and python-functions
Jobs are omitted. When both alphas and `global.alphaProof.enabled` are on,
`in-falcone-alpha-proof-flows-native` runs as a PostSync hook in wave 7 with its
own ServiceAccount, Role and RoleBinding. It forwards
`node --import /settings/identity.mjs /settings/runner.mjs run flows-native`
to the managed image (requires Falcone #2278). It shares the flows proof mounts,
credentials, IDs, settings, network access and limits, has no `TEMPORAL_`
variables, and receives `FUNCTIONS_KNATIVE_AVAILABLE` from
`global.alphaProof.knativeAvailable`. Evidence is written to
`alpha-proof-flows-native-<pod UID>`. With Temporal enabled or omitted the
existing proof Jobs are unchanged. Falcone-staging now sets `temporal.enabled: false`
in `values/staging.yaml`, after both flows and python-functions proofs passed.
Its native proof receives `FUNCTIONS_KNATIVE_AVAILABLE=false`. To restore Temporal
and the original proof Jobs, set `temporal.enabled: true` in that file and sync
falcone-staging. Credentials and both Temporal PostgreSQL databases are retained.

## Flows rehearsal before the Python window

The rehearsal passed on falcone-staging on **22 December 2026 at 23:09 UTC**
with Falcone `ec07fbd`: all five steps (preflight, publish, native-refused,
temporal, move-back) passed. `global.alphaProof.flowsRehearsal` defaults to false
and is now switched off in `values/staging-argocd.yaml` so the flows and Python
proofs can run. Its preflight requires that `json-transform` has no revision;
once the seed deploys the Python component when the window opens on
**28 December 2026**, the rehearsal would fail in wave 6 and stop the full sync
before the flows proof in wave 7 and the Python proof in wave 8.

To enable it again, set `global.alphaProof.flowsRehearsal: true` in
`values/staging-argocd.yaml`, only for a workspace whose `json-transform` has no
revision. It adds `in-falcone-alpha-proof-flows-rehearsal`,
a plain Job in sync wave **6**, with its own ServiceAccount, Role and RoleBinding.
It runs `run flows-rehearsal` with the flows proof's image, environment, trust
init container, mounts and security settings. Its pod uses the flows network
policy label to reach the engine. Only this Job has
`Force=true,Replace=true`, allowing a later image to replace the finished Job;
it has `backoffLimit: 0` and no Argo hook annotations.

After the staging sync has applied the ordinary resources, an administrator can
start it without rerunning the seed or PostSync proofs using a selective sync:

```sh
argocd app sync falcone-staging \
  --resource batch:Job:in-falcone-alpha-proof-flows-rehearsal \
  --resource external-secrets.io:ExternalSecret:alpha-proof-credentials \
  --resource :ServiceAccount:in-falcone-alpha-proof-flows-rehearsal \
  --resource rbac.authorization.k8s.io:Role:in-falcone-alpha-proof-flows-rehearsal \
  --resource rbac.authorization.k8s.io:RoleBinding:in-falcone-alpha-proof-flows-rehearsal
```

Selective sync skips hooks. The shared `in-falcone-alpha-proof-settings`
ConfigMap, `in-falcone-alpha-proof-database`, workflow facade key, workflow engine
TLS certificate must already be present from the earlier staging resources,
along with the OpenBao client CA supplied by TLS bootstrap. None of these mounts
requires a successful seed. The selected
ExternalSecret projects the existing seeded credential records. Check that it is
Ready and that the engine is reachable before inspecting the Job's logs.
The Falcone image must include the companion `flows-rehearsal` journey.

This rehearsal does **not** constitute the proof and does not depend on the
Python window. It leaves the seed, flows and python-functions hooks, their waves
and the Python allowance unchanged. Evidence uses its own
`alpha-proof-flows-rehearsal-<pod UID>` ConfigMap prefix. Verify the limited sync
has no missing mounts and the logs identify `flows-rehearsal`; retain the real
proof runs for the Python window. Set `global.alphaProof.flowsRehearsal` back to
false to stop rendering the rehearsal resources.

The staging sync does not prune. The finished rehearsal Job and its
ServiceAccount, Role and RoleBinding therefore stay in the cluster until an
administrator explicitly prunes them. They are harmless: the Job stays Completed,
and a sync with the rehearsal disabled does not create or rerun it.

## Inputs and custody

`global.alphaProof.apiUrl` sets `FUNCTIONS_MIGRATION_API_URL` for the seed and
all proof and rehearsal Jobs. It must be an HTTPS origin (optionally with a port), with no
path, trailing slash, query, fragment or credentials; invalid values fail rendering
when proof Jobs are enabled. Unset or empty, it defaults to
`https://<publicSurface.hostnames.api>`. The falcone-staging values set
`https://baas.musematic.ai`, where staging serves the API. This override does not
change routing for the public API hostname.

The seed's ids ConfigMap name comes from `global.alphaWorkflow.idsConfigMap`
(default `in-falcone-alpha-proof-ids`). The seed creates it through the Kubernetes
API. Its ServiceAccount can only get that name and create namespaced ConfigMaps.
Kubernetes RBAC cannot constrain create by resourceNames. Proof identities can
get/create ConfigMaps, including their previously unknown per-attempt evidence
name, with no list/update/delete or Secret API access.

The seed uses these mounted files, supplied through OpenBao/ESO:

| Runner input | Source |
| --- | --- |
| `ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE` | `alpha-proof-platform`, projecting `iam/superadmin` username/password into one JSON file |
| `ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE` | Existing `in-falcone-alpha-workflow-invoke-route`, key `value` |
| `ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE` | Existing `in-falcone-alpha-functions-fetch`, key `value` |
| `ALPHA_PROOF_BAO_TOKEN_FILE` | Short-lived Kubernetes-auth token for `alpha-proof-seed`, delivered through memory-backed emptyDir by a Falcone-image init container |

The OpenBao login init container retries transport failures and HTTP 429/5xx
responses for a total budget of 120 seconds, including requests and waits.
Backoff waits are 1, 2, 4, 8, then 15 seconds, capped by the remaining budget;
each request is limited to 30 seconds or the remaining budget. Other HTTP
failures are not retried. This lets a new pod wait for NetworkPolicy propagation.
Final failure prints only `ALPHA_PROOF_BAO_AUTH_FAILED`, with no upstream error
or token. A successful login writes the memory-backed token file once.

The OpenBao bootstrap reconciles that role on installs and upgrades. Its policy
is restricted to read/create/update on the six exact seeded credential paths;
the seed itself uses CAS zero and never rotates an existing record. No generator
from #118 is changed. The seed uses HTTPS with the existing public OpenBao CA.
`ALPHA_PROOF_COMPONENT_OCI_DIGEST` comes from
`global.alphaProof.componentOciDigest`, the published #2220 manifest. It is pulled
anonymously by the seed, with no tag or pull Secret.

`global.alphaProof.baoPath` defaults to `alpha/proofs`, relative to the `secret`
KV v2 mount. The seed receives `secret/data/alpha/proofs`. ESO receives relative
paths. `alpha-proof-credentials` renders **one JSON** with the following keys,
each containing `clientId`, `clientSecret` and `tokenEndpoint`:

| JSON key | Relative path below baoPath |
| --- | --- |
| `functions` | `functions/operator` |
| `functions-test` | `functions/test` |
| `dry-run` | `dry-run/operator` |
| `flows` | `flows/operator` |
| `flows-test` | `flows/test` |

This ExternalSecret is wave 6: waiting for its records before wave 5 would block
the seed that creates them. The existing ESO role receives read access to these
five exact paths. Database access uses the installation's existing application
role (`platform/postgresql`), projected by `alpha-proof-database`; no new database
superuser is introduced. Artifact reads use existing `platform-s3-credentials`
(`in-falcone-storage`) from OpenBao, and the same S3 endpoint and artifact bucket
as control-plane. The functions proof can reach the pool's readiness port and
the S3 gateway. The flows proof and rehearsal mount the workflow facade private key
and the engine's public TLS certificate, using the executor's existing
`FLOWS_NATIVE_*` identity and JWT configuration. It can reach the engine's HTTPS
port. Proofs receive the public HTTPS API origin from `publicSurface.hostnames.api`.

The settings JSON is empty: fixture IDs come from ids.json, seeded components
are reused, and both shipped smoke journeys run by default. No flow IDs, smoke
substitutes, secret values or generated evidence are committed here. The workflow
worker's scope and invoker client follow `flowsWorkspaceId`; the fetch client
continues to use the functions workspace.

## Evidence and verification

The Node preload reads the selected image's public OCI metadata, verifies blob
and manifest digest bindings, checks its full revision label against the managed
commit tag, and sets `ALPHA_PROOF_COMMIT` and `ALPHA_PROOF_IMAGE_DIGEST`. It uses
anonymous registry pull authorization in memory, with no GitHub credential.
A missing or mismatched build identity fails closed with a fixed diagnostic.

Each proof's `ALPHA_PROOF_RUN_ID` is its Pod UID. Evidence names are
`alpha-proof-flows-<pod UID>` and `alpha-proof-python-functions-<pod UID>`.
A replacement Pod or a later sync gets a different name. The runner creates
an immutable ConfigMap with `evidence.json` only after all steps and cleanup
pass, then prints exactly those bytes. It refuses to overwrite an existing
ConfigMap. On failure it prints the first failed step and stores no new evidence.
The chart supplies no alternative evidence implementation and no git step.

After sync, inspect all three completed hooks and their logs in Argo CD. Locate
the runner-created evidence ConfigMaps by the proof Pod UIDs and compare their
`evidence.json` with the logs. These ConfigMaps are retained, runner-created
namespace resources, not Helm-rendered placeholders. The adapter adds Argo
tracking metadata at creation, with `Prune=false,Delete=false` and
`IgnoreExtraneous`; it does not change the runner's evidence data or logging.
`global.alphaProof.argoApplication` is `falcone-staging` in staging values (by
default it falls back to the Helm release name). The administrator hands
the actual evidence to a later Falcone run for review and a docs/ commit.

The upstream Python allowance starts **2026-12-28** and ends before
**2027-02-01**. The seed's component deployment refuses outside that window;
this chart does not override the clock or admission gates. Local rendering and
unit tests do not certify a live staging journey.

Revert the change or disable the flag to stop rendering the Jobs. Argo CD does
not prune hooks removed from the manifests: delete the remaining hook Jobs and
their pods manually after inspecting their logs. Existing
immutable evidence ConfigMaps, ids ConfigMap, seeded Falcone resources and
OpenBao records remain until explicitly removed. No Job has an ownerReference
that would garbage-collect evidence when its hook is replaced.

Run `node --test tests/blackbox/alpha-proof/alpha-proof.test.mjs` and the adjacent
alpha credential, functions and workflow suites for offline validation.
