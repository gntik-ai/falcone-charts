# in-falcone chart

Staging alpha secret names, OpenBao paths, and workflow identity configuration are
documented in the [alpha credential bootstrap contract](docs/alpha-credential-bootstrap.md).

Shared executor/worker flow signing-key delivery, ESO readiness, rollout order,
and rollback constraints are in the [flow execution-token secret runbook](docs/flow-execution-token-secret.md).

Falcone's native workflow worker (beta, non-production, off by default): image
pins, staging enablement, credentials, task ownership, verification and rollback
are in the [native workflow worker runbook](docs/native-workflow-worker.md).

RC1 staging availability, source compatibility findings, additional update capacity
and rollback values are in the [rolling update runbook](docs/rc1-rolling-updates.md).

Operational guidance for Temporal bootstrap lifecycle, readiness, fail-forward
recovery, and admin-tools image migration is in the [Temporal bootstrap
readiness runbook](docs/temporal-bootstrap-readiness.md).

Prometheus applies `observability.scrapeLimits.sampleLimit` (default 1,000,000
samples per target per scrape) and `observability.scrapeLimits.labelValueLengthLimit`
(default 512 bytes) to the `falcone-control-plane`, `falcone-control-plane-executor`
and `falcone-pods` jobs. Both values can be overridden in environment values.
Older releases upgraded with `--reuse-values` use the same defaults when keys are absent.

The sample default leaves headroom above approximately 191 route templates × 8
bounded methods × 10 common statuses × 15 HTTP metric samples (229,200), and above
the services' 16,384-key HTTP registry cap (245,760 samples), plus other metrics.
The length default accommodates static route templates and discovery labels.
Exceeding either limit fails the entire target scrape; monitor `up == 0` and size
environment overrides against observed legitimate counts before lowering limits.

Where a Prometheus operator runs in the cluster, the chart's `PrometheusRule` objects
are evaluated by that Prometheus as well. Set `observability.serviceMonitors.enabled=true`
(default `false`) so that it also measures the control plane, the executor and the
gateway, under the job names the rules use; without it, `FalconeControlPlaneUnavailable`,
`FalconeExecutorUnavailable` and `FalconeFlowAuditRelayStale` fire there although Falcone
is fine. It needs `observability.serviceAccount.automountToken=false`, the default.

### Rendering without Temporal

`temporal.enabled` is a boolean, defaulting to `true`. Since this change,
`falcone-staging` sets it to `false` in `values/staging.yaml`, after the flows and
python-functions alpha proof Jobs both passed there. Other environments retain
the chart default.

For an installation running the native Workflow alpha, render with
`--set temporal.enabled=false`. This requires `global.alphaBootstrap.enabled=true`
and a non-production environment; otherwise rendering fails with an explicit error.
The switch omits all Temporal server roles, Services, config, NetworkPolicies, web
UI, database bootstrap, schema and namespace bootstrap Jobs, and the Temporal-only
workflow worker and its objects. Control plane and executor receive no `TEMPORAL_`
variables. The flows, flows-rehearsal and python-functions alpha proof Jobs and
their dedicated accounts are omitted. The seed Job, its accounts and settings,
and the native Workflow engine and worker remain. When both alphas and the proof
are enabled, `in-falcone-alpha-proof-flows-native` replaces the Temporal proofs as
a PostSync hook in wave 7, running `run flows-native` without `TEMPORAL_` variables.
It uses the flows proof mounts and credentials and the installation’s
`global.alphaProof.knativeAvailable` value.

Without Temporal, flows with waits, approvals, schedules or parallel branches,
triggers, and the live execution stream stop working. A flow still assigned to
Temporal returns `503 WORKFLOW_BACKEND_UNAVAILABLE`; native flows continue running.

The `in-falcone-temporal` Secret, credential bootstrap, OpenBao and ExternalSecret
entries, and both PostgreSQL databases (`temporal` and `temporal_visibility`) are
kept. No Job or hook deletes data. To turn Temporal back on, restore
`temporal.enabled: true` in `values/staging.yaml` for falcone-staging and sync
through Argo CD (or use `--set temporal.enabled=true` for a render). The chart
renders the Temporal workloads and bootstrap Jobs again using the retained data
and credentials. This switch replaces nothing in #111 or #112, which govern the
later gated production retirement.
