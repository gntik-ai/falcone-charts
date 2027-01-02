# Runtime observability

Gateway request counts are served at `/apisix/prometheus/metrics` on the internal
`<release>-apisix-metrics` ClusterIP Service, TCP port 9091. Only this installation’s
Prometheus pods in the release namespace and explicitly configured operator
Prometheus peers may connect, enforced by NetworkPolicy
on a policy-enforcing CNI. Both the bundled scrape job and the optional gateway
ServiceMonitor use this port. When ServiceMonitors are enabled, configure
`observability.serviceMonitors.gatewayMetricsAllowedFrom` with the operator
Prometheus namespaceSelector and podSelector (both require nonempty matchLabels).
The default empty list admits no external reader. Metric names, route labels, alerts and dashboards
are unchanged. Requests reaching the gateway at the public metrics path return 404 for every
hostname and never fall through to the gateway’s console catch-all. The chart’s
console Ingress sends `/` directly to the web console, bypassing APISIX. If the
console host check returns HTML, check its routing; neither response exposes counts.

Staging permits both the bundled Prometheus and the cluster's operator Prometheus.
`values/staging-cluster.yaml` configures one operator peer: namespace
`observability`, with both `app.kubernetes.io/name=prometheus` and
`app.kubernetes.io/managed-by=prometheus-operator` pod labels. The namespace comes
from the `promstack-kube-prometheus-prometheus` Service reference in
`charts/falcone-knative/bundle/stages/02-foundation.yaml`; the pod labels come from
Prometheus operator's `makeSelectorLabels` in `pkg/prometheus/server/operator.go`.
These identities were inferred from repository configuration and operator labels,
not read from the live cluster. Before syncing, verify them with
`kubectl -n observability get pods --show-labels`. The ServiceMonitor stays enabled;
unrelated pods in that namespace and identically labelled pods elsewhere cannot
read the counts.

Staging no longer declares `apiMetrics` as a public surface. Older values that
still declare it render successfully, but their public gateway path also returns
404. After a full staging sync, prune the former apiMetrics Ingress and certificate
if the sync does not prune them. Verify both public hosts return 404, the
`falcone-apisix` target is up (monitoring-check “CHECK up”), and gateway panels
continue displaying counts. Reverting and syncing makes counts public again.

The bundled Prometheus configuration and the capability-gated PrometheusRule share
`in-falcone.runtimeRules`, in group `falcone-runtime`. The group follows
`observability.alerts.enabled`; thresholds, windows and hold times are under
`observability.alerts.runtime` in values.yaml. Optional email routing is described below.

Event counters use increase per target before aggregation, so a reset in one pod
cannot hide an increase in another. The failed-run, rejected-start and
platform-error alerts also observe a lazy counter's initial value while no sample
in the preceding window exists. The history check spans that whole window, so
short scrape gaps do not turn old totals into new events. This catches a first
scrape at 1, which increase alone cannot detect. A previously observed, unchanging
counter stops contributing once its initial window expires.

If Prometheus has no
samples from the preceding window (for example after the first rollout, loss of
its volume, or an outage longer than the window), existing totals count as new
events. These alerts can fire once in an otherwise quiet system and clear after
the window passes; allow for this during the administrator’s quiet-state check.
The four labelled event-counter dashboard panels use the same initial-value
handling over five minutes, and can likewise temporarily show old totals.

If a container restarts with the same instance
address and its counter reappears at 1 after a gap, a sample in the preceding
window can suppress that initial value. Without an increase between samples in
the current window, this first platform error may not alert; the five-minute
hold can outlast the remaining initial-value window. A replacement pod with a
new instance address does not share this history.

Active runs, oldest run age and build totals are shared database snapshots. The
Flows and Functions dashboard uses max across copies for these metrics. Build
totals include durable history; they are not process-local event counters.
Dependency gauges remain per target and pool. They are absent before the first
request and describe the last request, which may be old; they are not probes.
Old runs can legitimately be waiting for approval.

Only named pools with global.environment=staging expose a named metrics port and
a headless metrics Service. The single falcone-functions-pool job uses headless
DNS when the Prometheus service-account token is disabled, or namespace-scoped pod
discovery restricted to named-pool metrics ports when enabled. Named pools do not
opt into the generic falcone-pods job. NetworkPolicy admits metrics traffic only
from the release's observability pods in the same namespace. The alpha pool is
unchanged. The worker serves /metrics on its default metrics_port, 9090; no worker
configuration or configuration checksum changes are needed.

Metric semantics: gntik-ai/falcone docs/reference/rc1-runtime-metrics.md (main,
verified for issue #213; originally specified at 9ea9178b250981db7a219b0173957b599c34958c).
The runtime cases are part of tests/fixtures/alert-rules/baseline.rules.test.yml,
so the existing render-alert-rules.mjs and promtool test command cover them.

## Staging monitoring log

Staging enables `<release>-monitoring-check`, an ordinary CronJob every ten minutes.
In Argo CD, open the application's resource tree, select a pod under a completed
monitoring-check Job, and open **Logs**. The log starts with UTC time, then a
`CHECK` heading and metric names, labels and numbers for each query; empty results
show `(none)`. `UNREACHABLE` means a query failed or exceeded its three-second
limit; the check stops successfully so it cannot block deployment. Six successful
Jobs and one failed Job are retained. Prometheus and Grafana remain internal.

To switch it off, set `observability.check.enabled: false` in staging values and
run a full sync. Defaults and production leave it disabled.

## Email alerts (RC 2, staging)

`global.observabilityAlertEmail.enabled` is false by default and true in
`values/staging.yaml`. It adds one digest-pinned Alertmanager 0.28.1 replica,
internal Service, NetworkPolicy and two ExternalSecrets. This global setting is
shared with the OpenBao subchart so policy provisioning follows the same switch.
Prometheus sends all its existing alerts to this instance. The optional operator
Prometheus is not configured to send to it. SMTP settings are under
`global.observabilityAlertEmail.smtp`: host, port, security, username and from.
This chart supports only STARTTLS by choice: it always sets `require_tls: true`
and verifies certificates; use port 587 for staging Resend. Alertmanager 0.28.1
can open implicit TLS on port 465, but requiring STARTTLS on that connection
fails if the server does not advertise it. Port 465, plaintext security,
inline passwords and recipients are rejected by the schema. The native worker
continues using its existing implicit-TLS settings and its own Secret.

Only the administrator enters personal data. Fill OpenBao KV v2 mount `secret`,
record **`alpha/observability/alert-email`**, property **`recipient`**. Do not put
the recipient in values, Git, command arguments, bootstrap code or tickets.
The password is property `password` of the existing **`alpha/workflow/email`**
record (KV v2 API path `secret/data/alpha/workflow/email`). Staging reuses this
password, but `<release>-alertmanager-password` independently creates its own
Secret even when the native worker is disabled. Neither Alertmanager Secret is
mounted by the worker; the worker's Secret remains conditional on that worker.
No bootstrap writes either mail record.

The recipient ExternalSecret reads the whole record, uses `creationPolicy: Owner`
and **`deletionPolicy: Merge`**, and always templates `alertmanager.yml` into a
Secret. In ESO v0.9 and later, Merge tolerates `NoSecretError` from an absent
provider record and continues template evaluation with an empty map. An absent
record or empty recipient selects a `silent` receiver with no email configuration.
Thus the ExternalSecret is Ready and Alertmanager starts even before the record
exists; no failing recipient ExternalSecret holds Argo CD's later waves. This
also avoids requiring metadata listing permission. See the [ESO controller missing-record handling](https://github.com/external-secrets/external-secrets/blob/v0.9.0/pkg/controllers/externalsecret/externalsecret_controller_secret.go). Authentication/authorization
failures are still real failures, not treated as an absent recipient. The SMTP
password record must already exist, as it does for the staging native worker.

The actual configuration and recipient exist only in the generated Secret, never
in a ConfigMap or pod arguments. SMTP failures can include addresses in upstream
Alertmanager log messages, so the container deliberately discards process stdout
and stderr. Use its health probes and Prometheus alert state for diagnosis; do
not enable debug logs or print its config Secret. Prometheus receives no recipient
or password. NetworkPolicy allows ingress only from this release's Prometheus
selector in the same namespace. Egress allows kube-system kube-dns on UDP/TCP 53
and the configured SMTP TCP port only. `smtp.egressCIDRs` can restrict relay
addresses; its default permits any IPv4 destination on that one SMTP port because
the external relay's DNS addresses can change. NetworkPolicy requires an enforcing
CNI; update DNS selectors if the cluster uses a different DNS deployment.

Notifications group by alert name across instances, repeat every 12 hours, and
send a resolution. The fixed message fields are alert name and state, meaning
(static rule summary), start time, and first check. No label dump, tenant/workspace
identifier, input, secret or token is included. Alertmanager state uses an emptyDir;
restarting it loses notification history. An alert still active may be sent again
after Alertmanager or Prometheus restarts when state is not retained.

Existing rules remain authoritative for failed-run share, scheduled starts more
than 120 seconds late, pool refusal counts, the last engine/pool request, and
control-plane availability. The existing `FalconeScrapeTargetDown` rule covers
gateway outages: its static `falcone-apisix` target reports `up=0` when down.
There is no second gateway rule or duplicate notification. New email-only rules
cover each configured Functions pool with no answering metrics
target for five minutes, including targets that vanished from discovery. The
existing target-down rule covers individual workers that still have an `up=0`
series. The pool label used to detect a vanished pool is never included in email.
With `observability.workflowMetrics.enabled`, RC 2 (#234) also reads the engine
and native flow worker directly (see below). The old last-request gauge can still
be old. `falcone_function_pool_full_total` counts refusals without pool identity;
five refusals in ten minutes cannot establish continuous fullness for ten minutes
or identify the full pool. These Functions pool gaps remain.

After #222 is merged and this change is merged, the administrator runs a full
`falcone-staging` sync. Verify that it completes healthy with the recipient absent.
After entering or rotating the recipient/password, wait for the corresponding
ExternalSecret to become Ready and refresh (one-hour interval), or annotate it
with `force-sync` using a fresh timestamp. Then restart the Alertmanager Deployment:

```sh
kubectl -n in-falcone-staging annotate externalsecret falcone-alertmanager-config force-sync="$(date +%s)" --overwrite
kubectl -n in-falcone-staging annotate externalsecret falcone-alertmanager-password force-sync="$(date +%s)" --overwrite
# Wait for refreshTime to advance and Ready=True on both; never print Secret contents.
kubectl -n in-falcone-staging rollout restart deployment/falcone-alertmanager
kubectl -n in-falcone-staging rollout status deployment/falcone-alertmanager
```

To test delivery, the administrator sets `global.observabilityAlertEmail.testAlert`
to true in staging values and syncs. `FalconeEmailTest` always fires and is harmless.
Confirm the firing email arrives; set it false and sync, then confirm the resolved
email arrives some minutes after the sync (Prometheus alert expiry plus the
five-minute `group_interval`), only if Alertmanager was not restarted in between.
Toggling `testAlert` updates Prometheus rules without changing the Alertmanager
pod template, preserving its notification history. Inspect the Alertmanager and
Prometheus logs without printing Secrets: neither may contain the recipient or password. The monitoring-check Job's
**CHECK ALERTS** section should show the same active alerts. Repository tests do
not connect to SMTP or send any email.

For local regression validation, obtain the GitHub release archives for Prometheus
3.2.1 and Alertmanager 0.28.1 under `/tmp`, extract them, and run:

```sh
AMTOOL=/tmp/alertmanager-0.28.1.linux-amd64/amtool \
PROMTOOL=/tmp/prometheus-3.2.1.linux-amd64/promtool \
node --test --test-concurrency=2 tests/observability-email-chart.test.mjs
```

These tests evaluate the ESO Go template both without a recipient and with an
invented example.com address, validate both configs using amtool, render firing
and resolved messages with an extra tenant label, and run the separate email-rule
fixture using promtool. Existing rule fixtures continue using email-disabled renders.

To switch off or roll back, set `global.observabilityAlertEmail.enabled: false` in
`values/staging.yaml` (or revert the change), then run a full sync with pruning.
All new resources, notification routing, email-only rules and text disappear.
The recipient record stays unused; the administrator can remove it. Keep
`alpha/workflow/email`, which the native worker still uses.


## RC 2: Workflows engine and native flow worker (#234)

`observability.workflowMetrics.enabled` is the single switch for the additional
ports, environment settings, metrics-only Services, scrape jobs, rules, dashboard
and monitoring-check queries. It defaults to false (also for reused values that
omit the block); `values/staging.yaml` enables it. Existing application Services
and gateway routes acquire no metrics port. Only enabled engine/native worker
Deployments receive their listener and discovery resources.

The metric contract is fixed by these merged commits, not inferred from names:

- Engine: `gntik-ai/falcone-workflow` commit
  `b6f6b1d5c8105a7274734784606083f099d9ad79`,
  `packages/engine/src/metrics/catalogue.ts` (#490).
- Native flow worker: `gntik-ai/falcone` commit
  `ff0f5a84c19739a2dfc390cb74cd55625c2daeb2`,
  `docs/reference/rc1-runtime-metrics.md` (#2511).

The complete supplied names and labels are stored in
`files/monitoring/workflow-metrics-catalogue.json`. Tests reject unknown series in
the new rules, dashboard and check. Histogram bucket/count/sum series are expanded
there. No tenant, workspace, flow or run identifier is selected or grouped.

The engine serves `/metrics` on TCP 9464 (`FW_METRICS_PORT`), the native worker
on TCP 9465 (`NATIVE_WORKER_METRICS_PORT`). Jobs `falcone-workflow-engine` and
`falcone-flow-worker` scrape every 30 seconds, with the existing sample and label
value limits. Tokenless installs use internal headless metrics Services and DNS A
records, one address per pod. Token-enabled installs discover only the matching
pod selectors and named metrics port; they do not create those Services or opt
into the generic annotated-pod job. Optional ServiceMonitors use the same job
names, path, interval and limits, selecting those headless Services.

NetworkPolicies extend the existing engine/worker policies without changing their
other ingress or egress. Metrics admit only the release's bundled Prometheus and,
when ServiceMonitors are enabled, the existing explicit operator peers in
`observability.serviceMonitors.gatewayMetricsAllowedFrom`. Staging's configured
peer is the second monitoring installation described above; no new readers are
introduced. Enforcement requires a policy-enforcing CNI.

The Workflows dashboard shows starts by outcome, start acknowledgement p50/p95,
waiting runs by wait kind, running activities by task type, oldest waiting step,
timer lag, steps by kind/result, step duration p50/p95 by kind, engine retries,
worker report retries, worker slots in use/capacity and claims by result. Panels
show **No data** for absent series; queries do not replace absence with zero.
Shared database snapshots (queue age, timer lag, running activities, waiting runs)
use max across engine copies; counters use rate/increase per pod before summing.
The contract has no running-run count, run-duration metric or outbox metrics;
those panels are omitted. Running activities are labelled as activities, not runs.

The seven additional rules (six alert names) live in `_runtime-rules.tpl`, group `falcone-workflows`,
and are identical in bundled Prometheus and PrometheusRule. Like existing runtime
rules they also follow `observability.alerts.enabled`. All thresholds and hold
periods below are configurable under `observability.workflowMetrics`. Each rule
has static `summary` and `first_check` annotations for #225's email format.

| Alert | Default condition | First checks / interpretation |
| --- | --- | --- |
| `FalconeWorkflowStepsWaiting` | max ready queue age > `queueAgeSeconds=120` for `queueFor=10m` | Check engine queue age, worker pods, slots and claims. This is the oldest ready step, not a run awaiting approval. |
| `FalconeWorkflowTimersLate` | max timer lag > `timerLagSeconds=60` for `timerFor=10m` | Check engine scheduling and PostgreSQL. |
| `FalconeFlowWorkerNotClaiming` | min last-claim age among pods with free slots > `claimAgeSeconds=300`, with `workerFor=0m` (age already measures the five-minute wait); a separate rule with the same alert name requires no worker target up for `workerMissingFor=5m` | Check worker pods/discovery and capacity. Fully occupied workers are excluded from the age comparison. Age also grows when every workspace with unfinished runs is at its own limit; inspect `falcone_flow_worker_claims_total{result="error"}` and `{result="refused"}` before assuming a stalled process. No remaining worker pod also fires. |
| `FalconeWorkflowDatabaseUnavailable` | each pod's database_unavailable{process_role="engine"} = 1 for `databaseFor=3m` | Check that pod's PostgreSQL connection and database health. A healthy engine copy cannot hide another copy's failure. |
| `FalconeWorkflowLeaseExpiries` | sum of per-pod lease counter increases > `leaseExpiries=10` in `leaseWindow=15m` | Check worker restarts, lease renewal and step execution. Counter resets are handled before aggregation. |
| `FalconeWorkflowMetricsStale` | each pod's metrics_age_seconds > `metricsAgeSeconds=300` with `metricsFor=0m` (age already measures five minutes) | Check that pod's snapshot reader and database. +Inf before its first good read counts as stale. |

Database and age alerts compare reported series per pod: absence alone never
fires either. An older engine image serving no `/metrics` therefore does not
cause a misleading database or stale-snapshot alert. The existing
`FalconeScrapeTargetDown` rule is unchanged and fires after five minutes for
any failing Falcone target, including an engine image without `/metrics`.
The metrics-only headless Services set `publishNotReadyAddresses: true` so
DNS discovery keeps scraping NotReady pods. Engine readiness includes a real
PostgreSQL check: losing the database must not remove that pod's metrics target
before its three-minute database alert can fire. This also preserves per-pod
snapshot-age and scrape-failure visibility when another engine copy is healthy.
A discovered failing target yields up=0; a completely absent engine target does
not yield database or stale-snapshot data. Inspect discovery if no engine target
appears at all.

The monitoring check adds aggregated target counts/up counts, counts of active
workflow alerts by name/state, the loaded workflow rule count, and aggregated
queue age, timer lag, snapshot age, database status, worker claim age, slots and
claim results. It prints no tenant, workspace, flow or run labels. Missing results
remain `(none)`; this is not evidence that a rule or endpoint is healthy.

Validation: `tests/workflow-metrics-chart.test.mjs` is imported by the existing
baseline chart test that the PR check runs. It renders switch on/off, both
discovery modes and operator resources, checks the metric catalogue and runs
promtool check/test against enabled rendered rules. Its dedicated
`tests/fixtures/alert-rules/workflow.rules.test.yml` covers firing/quiet cases,
one failing database copy, absent/down workers, a fully busy worker, counter
reset, an engine with no metrics and the initial infinite age. Promtool 3.2.1 is
fetched from its GitHub release into `/tmp`, matching pinned Prometheus.

Deployment is staging only, after both upstream metric commits and #225, separately
from other monitoring changes. Before the full sync install images serving these
endpoints; the worker already has them, while the engine image is delivered in a
separate change. Keep the staging switch on during that rollout. The chart changes
no image digest. The new port/environment settings restart engine and native
worker pods. Administrator verification: both jobs up for every pod, run a test
flow and confirm dashboard data, then deliberately fire and resolve one rule and
verify email. Do not infer success from empty engine panels during the image gap.

Rollback: set `observability.workflowMetrics.enabled=false` in
`values/staging.yaml`, then full sync with pruning. The engine/native worker pods
restart again; their flow state and data are unchanged. Extra ports, discovery,
rule group, dashboard and check queries disappear; ordinary application traffic
and existing runtime monitoring remain.
