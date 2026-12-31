# RC 1 runtime observability

The bundled Prometheus configuration and the capability-gated PrometheusRule share
`in-falcone.runtimeRules`, in group `falcone-runtime`. The group follows
`observability.alerts.enabled`; thresholds, windows and hold times are under
`observability.alerts.runtime` in values.yaml. Notifications are not configured.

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
