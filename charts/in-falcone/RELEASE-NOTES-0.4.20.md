# in-falcone 0.4.20 (next unpublished release)

## RC 2: approval forms and continued runs (#238, items 12, 14 and 29)

Falcone-staging pins engine `ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:ad2b45eebf696f6ade8f0767540282a4f0522ec28c20c7f75c25ddedc562dfa1`
(tag `git-0d48a35a57b2`, commit `0d48a35`, `staging-images` run 53293161851).
The administrator checked the digest in the registry. Falcone-workflow #493 lets
an approval ask for values and send reminders; #495 lets a failed run continue
from the step that failed; #496 avoids reading the whole table of steps for a step
(the quicker query tracked in #494). Delivery is falcone-staging only, risk R2.

This engine brings no new migration; the database stays at 011. The wave-3 Job
`in-falcone-alpha-workflow-migrate-0d48a35a57b2` uses the new image and has no new migration to apply.
`engineImage`, `workerHelperImage` and `workerImage` keep their pins, so the old
worker and Functions containers do not restart. Production has no workflow resources.

After merge the administrator syncs falcone-staging in full, checks the standing
flow tests, both engine targets up, no engine alert firing, and completion of
`in-falcone-alpha-workflow-migrate-0d48a35a57b2`.

Rollback: first let runs using a form, a reminder or a continuation end, because
the older engine does not know them. Flows without them are not affected.
Then revert this change and sync in full, restoring engine
`ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:a4f7f1ef4d946822e4acd5549a6251dc73de3e070e0d6332b5cbfcfe6c12b4b9`
and Job `in-falcone-alpha-workflow-migrate-b6f6b1d5c810`. Migration 011 stays in
the database, which stays at 011; that engine knows it.

## RC 2: staging engine metrics (#236, item 29)

The earlier #236 rollout pinned engine `ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:a4f7f1ef4d946822e4acd5549a6251dc73de3e070e0d6332b5cbfcfe6c12b4b9`
(tag `git-b6f6b1d5c810`, commit `b6f6b1d`, `staging-images` run 53241692477).
The administrator checked the digest in the registry. Falcone-workflow #490 / #491
add waiting steps, late timers, retries and expired leases as metrics on port 9464.
That rollout’s wave-3 Job `in-falcone-alpha-workflow-migrate-b6f6b1d5c810` introduced
migration 011: two indexes, two read policies and `workflow_metrics_totals()`.
The Job grants that function to the runtime role itself.
Only the engine and migration images change; `engineImage`, `workerHelperImage`
and `workerImage` retain their pins, preserving the old worker and Functions pods.
Production has no workflow resources. Delivery is falcone-staging only, risk R2.

After merge, the administrator syncs falcone-staging in full and checks standing
flows, both engine targets up, `falcone_workflow_*` series present, no engine alert,
and completion of `in-falcone-alpha-workflow-migrate-b6f6b1d5c810`.

Rollback: revert this change and sync in full, restoring engine
`ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:acf225f08b67ea161df43e75d1f7610f19364a5fc5b88c3cc5e63f0b074d367c`
and Job `in-falcone-alpha-workflow-migrate-fbc5be1bf757`. Migration 011 stays in
the database; the older engine does not read it and remains compatible.
`FalconeScrapeTargetDown` fires again until engine monitoring is switched off.
The #234 switch also disables the native flow worker's monitoring.

## RC 2: engine and native flow worker monitoring (#234)

A single `observability.workflowMetrics.enabled` switch (default false, staging
true) adds engine `/metrics` on 9464 and native flow worker `/metrics` on 9465,
with environment settings, restricted NetworkPolicy ingress, 30-second per-pod
scrapes in DNS and pod discovery modes, and optional matching ServiceMonitors
using internal headless metrics Services that publish NotReady pod addresses
to preserve per-pod database and scrape alerts. Existing application Services and image
digests are unchanged. Only the two existing staging monitoring installations
may read the new ports; ordinary engine/worker traffic is preserved.

The Workflows dashboard shows starts/answer time, waiting runs, running
activities, ready-step age, late timers, step counts/results and duration p50/p95,
retries and worker slots. Empty series stay No data. Six configurable alert names
cover waiting steps, late timers, missing claims/workers, per-pod database
failure, lease expiries and stale snapshots, with #225 email annotations.
Missing workers have a separate configurable five-minute hold; claim age
already measures the wait and needs no additional hold.
Shared database snapshots use max across replicas; database health and snapshot
age remain per pod. The monitoring check includes aggregate target and rule
counts plus the new health metrics without flow or tenant identifiers.

Sources: falcone-workflow `b6f6b1d5c8105a7274734784606083f099d9ad79` (#490)
and falcone `ff0f5a84c19739a2dfc390cb74cd55625c2daeb2` (#2511), recorded in
one tested metric catalogue. Gaps: neither contract supplies running-run counts,
run duration or outbox metrics, so those panels are omitted. Claim age can also
grow under workspace limits; the runbook points to error/refused claim counters.

The staging worker already has metrics; the engine image follows separately.
Keep the switch on: absent engine metrics do not fire database/stale alerts.
`FalconeScrapeTargetDown` retains its existing five-minute hold for every job,
including the engine; an older image can therefore trigger a scrape alert. After the metrics image rollout,
full-sync staging, verify every target, run a flow to populate panels and exercise
one alert. Engine and worker pods restart for the new settings. Roll back by
switching off and full-syncing with pruning; pods restart, flow data is unchanged.
See docs/runtime-observability.md for runbooks, thresholds and verification.

Regression tests cover switch on/off, discovery, network peers, metric names and
promtool 3.2.1 check/test on rendered enabled rules with firing/quiet, absent
worker, one unhealthy engine copy and counter-reset cases. No chart version bump.

## RC 2: email alerts (#225)

Staging enables optional, single-replica Alertmanager 0.28.1 under
`global.observabilityAlertEmail`; defaults remain off. Prometheus routes its
existing alerts, grouped by name with 12-hour repeats and resolved notifications.
Upgrades that reuse older values without the alert-email block (or explicitly
remove it with null) retain the disabled behavior through shared defaults in
the parent chart, component-wrapper and OpenBao templates.
Mail contains only the alert name/state, static meaning, start time and first check.
The digest-pinned pod is non-root, has a read-only root filesystem and no API token;
NetworkPolicy admits only Prometheus and permits DNS plus the SMTP port for egress.
This chart supports only STARTTLS by choice because it always sets `require_tls`
(staging Resend uses 587). Alertmanager 0.28.1 supports implicit TLS on port 465,
but requiring STARTTLS there fails unless the server advertises it. The schema
rejects port 465 and inline recipients/passwords. SMTP logs are suppressed because
upstream errors can contain recipient data.

The administrator alone fills `secret/alpha/observability/alert-email`, property
`recipient`. A Secret-backed ESO template selects a silent receiver while this
record is absent. `creationPolicy: Owner` with `deletionPolicy: Merge` makes the
ExternalSecret Ready even for a missing provider record and still creates the
silent config, avoiding a Degraded Argo CD resource or blocked sync wave. The
separate password ExternalSecret reads `alpha/workflow/email` property `password`
even with the native worker disabled; its Secret is independent of the worker's.
Neither record is seeded. Later changes require ESO refresh and Alertmanager
restart; see docs/runtime-observability.md for exact steps, test and rollback.

New rules detect vanished configured Functions pool targets. Gateway outages use
the existing `FalconeScrapeTargetDown` rule, avoiding duplicate notifications. Existing rules for failed runs, scheduled-start delay, pool refusal
counts, control-plane availability and last failed dependency requests are reused.
The engine/flow-worker scrape and ready-step/timer gaps are closed by #234
when its switch is on. Remaining gaps: last-request success may be stale; pool
refusals do not establish continuous fullness for ten minutes or identify a pool.
No metric is invented. A default-off harmless test alert exercises
firing and resolved email. Toggling it preserves the Alertmanager pod template
and notification history; resolution arrives some minutes after sync (Prometheus
alert expiry plus group_interval), provided Alertmanager has not restarted.
Active alerts may notify again after a restart without
retained notification state.

Validation uses rendered default, enabled, test-alert, staging-only and three-file
Argo-order configurations; amtool 0.28.1 validates silent/email configs and renders
messages with an extra excluded tenant label, while promtool 3.2.1 runs firing,
quiet and vanished-target cases in a separate email fixture. No test sends email.
Deploy only after #222: administrator performs a full falcone-staging sync, checks
healthy sync without a recipient, then verifies delivery and resolution, clean
logs and monitoring-check CHECK ALERTS. Disable the switch and sync with pruning
to roll back; retained OpenBao mail records are not deleted.

## RC 2: workspace writing roles can deploy Functions on staging (#227)

Staging sets `global.functionBuilds.testers` to `["*"]`, allowing
`workspace_owner`, `workspace_admin` and `workspace_developer` with the workspace
in their verified binding to deploy Functions from source. Falcone checks the
roles and binding. The schema accepts names, an empty list (nobody), or exactly
`["*"]`; mixed and embedded wildcards are refused. Defaults and build confinement
stay unchanged.

Deploy only once falcone #2502 (`5bdc3e3`) runs on falcone-staging. After merge,
the administrator syncs staging (risk R2); the control plane restarts because its
environment changes. The administrator then verifies with a developer, a viewer
and a tenant administrator. Rollback: restore
`["superadmin", "falcone-tester", "falcone-developer"]` and sync. Restore the names
before returning to an older Falcone, which treats `"*"` as a user name.

## RC 2: workflow error exits and free step names (#224)

The #224 rollout pinned engine `ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:acf225f08b67ea161df43e75d1f7610f19364a5fc5b88c3cc5e63f0b074d367c`
(tag `git-fbc5be1bf757`, commit `fbc5be1`, staging-images run 53224231962).
Steps can select the next step on failure with `onError` (#487); names such as
`ask`, `format` and `index` work in expressions (#485); restored databases work
(#483). The migration Job is `in-falcone-alpha-workflow-migrate-fbc5be1bf757`;
there is no new migration beyond 010. Worker and Functions image pins stay unchanged.

After merge, the administrator fully syncs falcone-staging (risk R2) and verifies
standing flows, an error-exit flow and a flow with a step named `ask`.
Rollback: revert this change and sync in full, restoring engine
`ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:767b19f0a68640b171e2f3adaea4c68187e57d14fc469e3ceebfb070376390f3`
and Job `in-falcone-alpha-workflow-migrate-ff8da1c08e30`.
Before going back, no published flow may use `onError`, and no open run of such
a flow may be under way.

## RC 2: private gateway counts (#222)

Move APISIX Prometheus metrics to a dedicated internal ClusterIP Service on 9091,
restricted to the installation's Prometheus and explicitly configured operator
Prometheus peers by NetworkPolicy. Set
`observability.serviceMonitors.gatewayMetricsAllowedFrom` to narrow namespace and
pod label selectors for the operator reader; the default is empty. Both scrape
readers use it. Staging configures the operator peer in namespace `observability`
with pod labels `app.kubernetes.io/name=prometheus` and
`app.kubernetes.io/managed-by=prometheus-operator`. These come from the repository's
`promstack-kube-prometheus-prometheus` Service reference and the operator's
`makeSelectorLabels`, not a live cluster query. Verify before sync with
`kubectl -n observability get pods --show-labels`. The ServiceMonitor stays enabled.
Requests reaching APISIX at `/apisix/prometheus/metrics` return
404 on every host. The console Ingress bypasses APISIX; check its routing if the
console host returns HTML. Preserve the writable configuration overlay, access-log
hygiene, other gateway traffic and existing metric names and labels. Staging
removes its apiMetrics public surface; legacy values still render.

After merge, fully sync falcone-staging only. Prune the old apiMetrics Ingress and
certificate if sync does not prune. Check both public hosts return 404, the gateway
target is up in monitoring-check, and dashboard panels continue. Revert and sync
to roll back; doing so exposes metrics publicly again.

## Signed-in table deletion route (#220)

Route `2005-table-delete` sends `DELETE /v1/postgres/databases/{db}/schemas/{schema}/tables/{table}`
to the executor with the same authentication, validation and rate limits as table
creation. Other Postgres DDL remains on the control plane; API-key routing keeps
its higher priority. The executor returns 404 until falcone#2400 is on staging.

Merge this chart change before a full staging sync, then have falcone#2400 copy
the merged route file byte for byte and pin the charts merge commit. After both
are deployed, verify that a signed-in workspace administrator can delete a test
table and that it disappears from the list. To roll back, revert and fully sync;
if falcone#2400 has copied the file, revert its copy and charts pin together.

## Shared JWT policy rollout (#1505)

Both application Deployments now consume the same nine JWT settings from
`{release}-executor-jwt-config`. The control plane also needs the paused atomic
transition below: its former literal JWKS URL, kind-quickstart issuer, and
duplicate prod-TLS JWKS entries cannot safely merge with `valueFrom`. Run the
helper separately for each component. `--component control-plane` selects the
control-plane Deployment/container; the default remains `control-plane-executor`
for existing automation. Only that component's JWT env changes in each fenced
patch. Dry-run, repair, repeat verification and resume cover **both** Deployments.

The internal trusted realm base is derived from the effective JWKS URL **after**
TLS overrides. Prod-TLS therefore trusts `https://falcone-keycloak:8443/realms/`,
without implicitly retaining `http://falcone-keycloak:8080/realms/`. Tenant JWKS
lookups preserve the configured HTTPS transport. Platform aliases use the same
configured platform JWKS endpoint. Check both workloads' resolved configuration
against the exact ordered values before release.

R3 review and explicit operator approval remain required before rollout:

- The temporary platform audience `account` admits existing console sessions and
  other tokens from the trusted platform realm carrying that audience. The mapper
  is reconciled on existing realms even when the one-shot marker matches. Remove
  `account` after reconciliation and access-token refresh/expiry, no later than
  **2026-11-14**, by setting `platformAudiences: [in-falcone]` under
  `gatewayPolicy.issuerJwksAuth`. This deadline is an operator configuration task,
  tracked in the [ChangeSet tasks](../../openspec/changes/fix-1505-shared-jwt-trust-policy/tasks.md),
  not an automatic timer or an approval recorded by this implementation.
- Tenant audience enforcement now also rejects tenant tokens without
  `falcone-data-api` on all control-plane routes. Confirm audience-mapper coverage
  for **every existing tenant app and console client** before rollout; new-client
  provisioning alone is insufficient evidence.
- Setting the control-plane public issuer changes service-account credential
  responses to return a public `tokenEndpoint` instead of the internal endpoint.
  Social-provider responses return a public broker `callbackUrl` instead of
  `null`. Assess consumer reachability and registered provider callbacks. Login
  continues to use `KEYCLOAK_BASE_URL`; grant types and role mappings are unchanged.

After normal publication, verify superadmin and tenant-owner flows/MCP lists and
cross-tenant denial. Roll back the source image and shared chart policy together;
the additive audience mapper may remain. All existing release gates still apply.

## Executor JWT environment upgrade (#980, #1053)

#980 moved the executor JWT configuration to five reference-only entries in
`{release}-executor-jwt-config`. An existing Deployment with literal JWT env
can reject an apply that retains both `value` and `valueFrom`. Use the one-time
atomic env patch below **while both JWT consumer Deployments are paused**.
Pause the control-plane and executor Deployments, then run normal gated target
delivery through Helm or Argo's Helm render. This reconciles the target ConfigMap
and attempts the consumer applies, which may reject the env transition or accept
an invalid merge. Dry-run and apply the atomic step while paused; retry rejected
delivery with the same target, then verify or repair again before resume and the
final readiness gates. This protects
against a client merge driven by Helm's stored duplicate-name manifest. This
order applies to pre-#980 literals and to existing #980
prod-TLS/kind-TLS releases with duplicate `KEYCLOAK_JWKS_URL` entries. A successful
untreated delivery can still drop JWKS; never deliver it with either consumer
unpaused.
On migrated staging the step is a no-op after ConfigMap verification. Fresh
installs need no transition.

The chosen mechanism changes only the nine JWT env entries of the selected
component in one resourceVersion-fenced JSON Patch. It preserves non-JWT env,
HPA-managed replicas, other-manager annotations, the Service and ConfigMap.
Removing the old value and adding its reference happen atomically. The rollout
pause prevents any later
client merge from creating a pod or ReplicaSet template without JWKS URL, issuer
or audience; the env is verified again before resume. This avoids whole-object replace's
field-loss risk. There is no permanent Argo replacement option; Helm remains the
deployment adapter and the helper renders the exact target chart checkout.
All migration, backup/parity, immutable-image and ESO/OpenBao gates still apply.

## Path evidence and limits

The mandatory `executor-env-upgrade` PR CI job records separate observed outcomes
for Helm 3.17.3 client upgrade, Argo-style client apply of a Helm-created Deployment
without a last-applied annotation, and Helm 4.1.4 upgrade with `--server-side=true`.
The `executor-env-upgrade-evidence` artifact records both revisions, client versions,
legacy values layer SHA256, each isolated untreated result, atomic-step result
and subsequent delivery. The test prints its SHA256. Consult those results to
decide which path needs the step; do not infer Helm's behavior from Argo's failure. Publication requires
the job. At least one untreated path must reproduce the reported API rejection;
all positive sequences must become Available, resolve all five references, preserve
replicas/annotations/Service/ConfigMap and be unchanged on a repeat step.
The matrix also exercises all three paths from the existing #980 deployment base
`93ee9371fdbd029ff49909ff1fb5c03eeff0ddae` with the prod-TLS layers and its actual
duplicate JWKS entries, without the pre-#980 literal fixture. It records accepted
but invalid JWT env separately from API rejections. The evidence's `justification`
ties the step requirement to each isolated untreated result and successful delivery.
Negative experiments use separate disposable namespaces. In the positive sequence,
the test captures historical ReplicaSets before delivery and checks every new
executor ReplicaSet, including superseded templates, after delivery, atomic repair,
any retry and resume. Delivery must retain the pause, and the env must pass
verification before resume. Missing/duplicate JWT names or dual-field env in any
new ReplicaSet fail that sequence. An accepted invalid env result is defect
evidence only in a negative experiment.
Before release, record the six observed outcomes and artifact SHA256 in these
unpublished notes and the prod handoff; pending CI is not a successful outcome.

Untouched `433be51` executor defaults do **not** define direct issuer/audience env
(the TLS overlay adds literal JWKS only). The test renders that real chart with
`tests/blackbox/fixtures/executor-env-before-980.yaml`, an explicit credential-free
installed-values layer modeling the reported three literals. It does not claim
untouched historical defaults reproduce that installation. The disposable live
probe preserves rendered selectors, metadata and JWT env, substituting BusyBox
readiness/env checks for the application. It does not claim a full platform install
or bearer round trip. Live outcomes are pending CI, not claimed from this sandbox.
Its target chart revision includes the rendered ConfigMap, Service and executor
together; there is no ConfigMap-only preparation revision. Argo-equivalent apply
includes those same resources with the ConfigMap first. This tests the operator
order using real chart renders while isolating runtime dependencies.
The probe manifests omit replicas so the simulated HPA retains ownership across
Helm 4 delivery without `--force-conflicts`. Replicas and other-manager annotations
are checked after both the atomic step and target delivery. This isolates JWT env
migration; it does not prove the full chart avoids unrelated SSA ownership conflicts.

## Operator order and step

Prerequisites: `python3` with **PyYAML**, `helm`, `kubectl`, and the clean target
checkout. Use the reviewed client versions and the same values as gated delivery.

1. Complete platform-console, tenant-app/console and service-account audience
   reconciliation, idempotent rerun and fresh-token checks **before enforcement**.
   Prod inherits true.
   Retain every existing backup, migration, ownership, parity and validation gate.
2. Confirm **real production issuer/JWKS hosts** in the exact ordered values.
   `https://iam.in-falcone.example.com` is a placeholder; staging's
   `https://iam.baas.musematic.ai` is not a prod host. With executor transport TLS
   enabled, shared TLS JWT literals now populate the executor ConfigMap instead
   of appending duplicate env names. The production transport overlay's effective
   HTTPS JWKS endpoint on port 8443 is preserved; its stored ConfigMap value changes
   from the verifier's HTTP default to the previously effective TLS literal.
   Release review must explicitly acknowledge this ConfigMap representation change;
   the effective runtime endpoint is unchanged.
   The shared trusted internal realm base now follows that effective HTTPS
   endpoint too; the obsolete HTTP alias is removed.
   Verify the resolved executor endpoint (scheme, host, port and path) for the exact
   ordered values before rollout. Gateway verifier settings and other components'
   TLS env remain unchanged. Without executor transport TLS, verifier values still
   supply the executor ConfigMap defaults.
3. Use a clean checkout of the full target deployment Git revision and the same
   tracked values layers in the same order as the gated delivery. Include reviewed
   host/evidence overrides in that revision. Historical `--reuse-values` remains
   supported: shared TLS JWT literals are retained unless the component already
   supplies a same-name `valueFrom` entry. Offline regression cases coalesce
   `433be51` prod-TLS and kind-TLS values, including installed issuer/audience
   literals, and verify their effective JWT env remains present and unique.
   Reusing those values preserves historical wiring; installing all five #980
   references still requires the reviewed target values. Render those exact layers
   for the helper and delivery. Retain a protected rollback
   render from `433be51` with the actual old release values and live replicas/
   annotations; never copy configuration/env payloads into release evidence.
4. Pause both JWT consumer Deployments, keeping serving pods running. Keep that
   pause through normal gated target delivery, atomic repair and any retry:

   ```sh
   for component in control-plane control-plane-executor; do
     kubectl --context "$CONTEXT" --namespace "$NAMESPACE" \
       rollout pause "deployment/$RELEASE-$component" || exit 1
   done
   TARGET_REVISION="$(git rev-parse HEAD)"
   ```

   Run the normal gated delivery from this checkout and exact ordered values.
   **Helm path:** the following is the ordinary release delivery, not an additional
   resource replacement. Include every reviewed values/evidence layer and retain
   all existing pre-upgrade hooks and admission gates:

   ```sh
   helm upgrade "$RELEASE" charts/in-falcone \
     --kube-context "$CONTEXT" --namespace "$NAMESPACE" \
     -f charts/in-falcone/values/prod.yaml -f "$REVIEWED_PROD_VALUES_LAYER"
   ```

   Use the reviewed Helm 3 client or, for the harness's Helm 4 SSA path, add
   `--server-side=true`. Do not use a rollout-wait or automatic-rollback flag
   during this paused apply: both consumers remain paused until step 6. Readiness
   and all existing post-delivery gates still run after resume. If the env apply
   is rejected, retain the failed revision and continue to step 5 only after the
   target ConfigMap is present; retry the same gated delivery in step 6. Other
   errors retain their normal failure gates and must be corrected while paused.

   **Argo path:** retain the gated Application and its exact Helm values layers
   from `deploy/argocd/README.md`. After the existing operator/environment gate,
   verify that its destination cluster/namespace and Helm release match
   `$CONTEXT`, `$NAMESPACE` and `$RELEASE`, and pin the sync to this same full
   revision. Keep automated sync off and avoid background retries during repair:

   ```sh
   argocd app sync "$APPLICATION" --revision "$TARGET_REVISION" --async --retry-limit 0
   ```

   Let PreSync gates complete and the main target apply reconcile the ConfigMap
   and attempt the executor. Check the sync operation before step 5: it must have
   completed its executor apply (or rejected it), with no executor write in flight.
   A sync waiting for executor health can remain active while paused; do not wait
   for Healthy before repairing and resuming. If rejected, manually retry the same
   gated sync after repair; confirm its executor apply is finished before resume.
   Do not use selective sync, `Replace=true`, pruning or a replacement chart.

   For pre-#980 delivery creates the ConfigMap; for existing #980 TLS it updates
   the stale HTTP default to the already effective HTTPS endpoint. The ConfigMap
   must match the target before the helper can repair env or new pods can start.
   Keep both consumers paused if delivery stops before that ConfigMap is ready;
   correct the gated delivery and retry.
   The helper never creates/changes the ConfigMap or reads a Secret. It compares
   all live data with the exact target render in-process, requires all nine keys
   to be nonempty, and fails before dry-run, mutation or rollout on any mismatch,
   even when the env is already migrated. Only statuses are printed.
5. From that checkout run a server-side dry-run, then `--apply`, with an explicit
   context and release namespace. This **prod example** must include every actual
   additional values layer; prod.yaml alone has placeholder hosts and is insufficient.

   ```sh
   for component in control-plane control-plane-executor; do
     python3 charts/in-falcone/migrations/executor-jwt-env-upgrade.py \
       --revision "$TARGET_REVISION" --context "$CONTEXT" \
       --release "$RELEASE" --namespace "$NAMESPACE" --component "$component" \
       --values charts/in-falcone/values/prod.yaml \
       --values "$REVIEWED_PROD_VALUES_LAYER" || exit 1
     python3 charts/in-falcone/migrations/executor-jwt-env-upgrade.py \
       --revision "$TARGET_REVISION" --context "$CONTEXT" \
       --release "$RELEASE" --namespace "$NAMESPACE" --component "$component" \
       --values charts/in-falcone/values/prod.yaml \
       --values "$REVIEWED_PROD_VALUES_LAYER" --apply || exit 1
   done
   ```

   For staging use its three Argo layers in README order; for Helm use that release's
   exact ordered layers. The helper follows the first paused target apply,
   including on existing TLS releases. It mutates only
   the selected `{release}-{component}`, checks reference-only env and retained
   replicas/annotations. While paused, `--apply` verifies env without waiting for
   a rollout and prints `EXECUTOR_UPGRADE_APPLIED_PAUSED` or
   `EXECUTOR_UPGRADE_UNCHANGED_PAUSED`; it never resumes the Deployment.
   For `--component control-plane`, the corresponding status prefix is
   `CONTROL_PLANE_UPGRADE_`. A failed step leaves both consumers paused; do not
   resume either until both pass verification after the final delivery attempt.
   Kubernetes' controller-owned Deployment revision annotation may advance.
   A concurrent change fails the resourceVersion test: recheck live state and
   retry instead of bypassing the fence.
6. If the first delivery was rejected, rerun the same gated target delivery
   **while both consumers remain paused**; it must now succeed. Confirm no consumer
   apply/retry remains in flight. Check that delivery retained the pause:

   ```sh
   for component in control-plane control-plane-executor; do
     test "$(kubectl --context "$CONTEXT" --namespace "$NAMESPACE" \
       get deployment "$RELEASE-$component" -o jsonpath='{.spec.paused}')" = true || exit 1
   done
   ```

   Rerun the same dry-run and `--apply` commands before resuming. This repairs any
   JWT name removed by a merge based on the historical Helm manifest without
   creating a pod or ReplicaSet with missing JWT config. A failed delivery or
   helper check must leave both consumers paused; fix and retry forward.
   Once the helper confirms nine unique reference-only entries in each consumer,
   resume those Deployments and wait for rollout:

   ```sh
   for component in control-plane control-plane-executor; do
     kubectl --context "$CONTEXT" --namespace "$NAMESPACE" \
       rollout resume "deployment/$RELEASE-$component" || exit 1
     kubectl --context "$CONTEXT" --namespace "$NAMESPACE" \
       rollout status "deployment/$RELEASE-$component" --timeout=300s || exit 1
   done
   ```

   Rerun the helper for both components after rollout, then existing #980
   bearer/isolation checks. Verify nine unique reference-only entries per
   consumer, pod config readiness, Available, replicas/annotations, and unchanged
   status on repeat for both components. Retain only
   statuses/hashes. ConfigMap-only changes do not refresh running env: later audience
   enforcement changes still need the existing APISIX/executor reload procedure.
   If Helm 4 reports a conflict on HPA-managed `spec.replicas`, the env step cannot
   resolve replica ownership. Reconcile only the executor's desired replica count
   with its HPA owner: set `controlPlaneExecutor.replicas` to the current count in
   the reviewed tracked target values, re-render, and retry with those same layers
   without `--force-conflicts`. Matching values permit SSA without overriding that
   count. Any lasting ownership handoff remains an operator rollout decision;
   never force conflicts for the whole release to recover this env transition.

## Failure and rollback

Missing, empty or mismatched ConfigMap data, invalid env, dirty render input or
wrong revision fails before mutation. Correct and retry forward. Never delete
the Service or ConfigMap.
Keep a failed delivery paused and serving the installed ReplicaSet;
correct configuration/env before resume. If new pods fail after resume, old pods
remain under the rolling update; check availability before proceeding. A post-patch rollout timeout does not revert the patch.
If an HPA changes replicas during the rollout, the helper can report a post-patch
live-state verification failure even though it never writes replicas. Check the
HPA's desired count, live replicas, JWT env and Available, then rerun the same step
against the new resourceVersion. Do not reset replicas or assume the patch reverted;
do not proceed to a delivery retry or resume until verification succeeds.

Prefer correcting the target configuration and retrying forward. Alternatively,
an operator may approve reapplying **only** the protected `433be51` executor render
with actual old values, after checking replicas and preserving other-manager
annotations. Restore literals and remove references atomically. No whole-release
forced upgrade or Helm rollback is part of this step; existing database/auth
fail-forward rules remain authoritative. Audience mappers may remain.

For a #1505 rollback, retain protected pre-change renders for both consumers
with their actual installed values. Coordinate restoring both verifier policies
with the source image rollback; preserve replicas and other-manager annotations
and restore literals atomically. The historical executor-only render does not
restore the control-plane policy. Keep both consumers paused while repairing
env, and verify both before resume.

These are new unpublished notes; published 0.4.19 notes/packages and render
baselines remain unchanged. Release review must finalize the shipping version
before packaging; this bounded repair leaves Chart.yaml's version unchanged.

## Kind quickstart public surface (#81)

The optional `values/kind-quickstart.yaml` profile adds the `/v1` and
`/v1/realtime` public paths and a canonical HTTP nip.io issuer. Local kind
setup and the required manual full-platform verification are documented in
`deploy/kind/quickstart/README.md`. The `kind-quickstart-surface` CI proof gates
publication and covers ingress routing and pod-side DNS using disposable stand-ins.

Adding the kind-quickstart profile with a non-empty `controlPlane.keycloakIssuer`
causes one rolling restart of executor, control-plane and APISIX through issuer
checksum annotations. Other installations are unchanged and receive no issuer
checksum annotations. Subsequent identical issuer inputs keep stable annotations. Existing
migration, immutable-image, backup/parity and External Secrets/OpenBao gates remain
in force. The manual Keycloak backchannel/login and full-platform checks must be
recorded on issue #81 before release.

## ServiceMonitors for the cluster's own Prometheus

`observability.serviceMonitors.enabled` (default `false`) renders two `ServiceMonitor`
objects, `{release}-control-plane` and `{release}-gateway`, where the Prometheus operator's
kind exists. Only `values/staging-cluster.yaml` turns it on. Other installations render
the same objects as before. No workload changes or restarts.


## RC 2: four-core Functions preparation (#230)

Staging's alpha and named pools use worker 0.2.8 pinned to
`docker.io/gntik/falcone-serverless-worker@sha256:0b9d362ad88fac3076c53014b748a6d7b67650748c5dc894e849dcdaf1ae018c`.
`global.functionsPoolsWorkerCpuLimit` defaults to `"4"` for all named pool workers,
allowing up to four preparation threads. The alpha pool keeps two cores and its
worker.toml bytes; requests, memory, storage, builder digest and language matrix
stay unchanged. No compile_threads override is emitted. Default and production
renders are unchanged; Chart.yaml remains 0.4.19.

No chart quota or LimitRange covers these pools. Allow 4 additional CPU in limits
per rolling pool including maxSurge 1 (16 for four pools); requests do not grow.
After merge the administrator performs a full staging sync and checks new
Functions in six languages, concurrent and older calls, pool restart continuity,
and memory without OOMKilled during preparation. Revert and fully sync to restore
worker 0.2.7; the cache stays valid and builder stays unchanged. See
`docs/alpha-functions.md` for the rollback digest and quick single-thread override.

## RC 2: source build package reads

The build upload relay now also streams GET
`/v1/internal/function-builds/<build-id>/packages/<sha256>` to the local control
plane with the existing token. Package reads are limited to 10 MiB, 60 seconds
and four concurrent requests per build pod, with backpressure and safe request
logging. Queries, bodies, HEAD and other routes are refused; upload behavior and
NetworkPolicies are unchanged. Namespace quotas admit the extra small package
container, including default ephemeral storage, without increasing build concurrency.

Relay logs include response completion and use a null status when no headers were
sent. Upstream connection failures before headers return 503. Disconnected
pipelined reads release their concurrency slots and are logged exactly once.
Early upload rejections drain the remaining request body so clients can finish
sending before reading the response.

Sync falcone-staging when no build is running: the control plane restarts to load
the relay. Package builds require the companion Falcone endpoint and builder image;
verify them on staging after those are available. Revert and sync to roll back;
builds without packages continue to work, while package builds require this change.
