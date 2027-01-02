# RC1 staging rolling updates (#204)

The native workflow engine defaults to `global.alphaWorkflow.engineReplicas=2`;
the native flow worker to `global.nativeWorkflowWorker.replicas=2`. Their enable
switches are unchanged (off in chart defaults). Both use RollingUpdate with
`maxUnavailable: 0`, `maxSurge: 1`, a PDB with `minAvailable: 1`, and a weighted
preference for different hostnames. The preference permits both pods on one node.
The replica values accept 1 or 2. Setting either to 1 restores its Recreate
strategy and removes its PDB and node preference. The worker's one-replica mode
also restores its previous 60-second drain and 75-second pod grace period;
two replicas use 90 and 105 seconds to allow call completion and reporting.

Only named pools rendered by `alpha-functions-pools.yaml` change. Each retains
one replica, uses RollingUpdate (0 unavailable, 1 surge), and retains the worker
startup/readiness probes and component-sync readiness gate. Component fetching
still completes before worker startup. The worker's preStop sleeps for 70 seconds:
10 seconds for endpoint withdrawal plus the longest admitted 60-second call.
The TLS relay has its own 70-second preStop wait; Kubernetes native sidecars
terminate after the main worker, in reverse order. A 160-second pod grace period
covers both waits plus 20 seconds for termination. The worker hook uses kubelet's
`sleep` lifecycle handler (enabled by default since Kubernetes 1.30); it requires
that action to be enabled and does not require a shell or sleep executable in the
worker image. See the [Kubernetes lifecycle documentation](https://kubernetes.io/blog/2025/05/14/kubernetes-v1-33-updates-to-container-lifecycle/). No shared
Functions scripts or original alpha pool objects change. The old
`falcone-alpha-workflow-worker` Deployment remains byte identical.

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

## RC 2 engine update (#224, items 11 and 13)

The #224 rollout pinned engine `acf225f08b67ea161df43e75d1f7610f19364a5fc5b88c3cc5e63f0b074d367c`
(tag `git-fbc5be1bf757`, commit `fbc5be1`, `staging-images` run 53224231962).
It adds error exits (`onError`, #487), expression support for step names such as
`ask`, `format` and `index` (#485), and restored database support (#483).
Only the engine Deployment and wave-3 migration Job change; the Job is now
`in-falcone-alpha-workflow-migrate-fbc5be1bf757`. No migration is added beyond 010.
All worker and Functions image pins and production/default renders stay unchanged.
Delivery is falcone-staging only, risk R2. The administrator fully syncs staging,
then checks standing flows, one error-exit flow and one with a step named `ask`.

Rollback: revert and full sync to engine digest
`767b19f0a68640b171e2f3adaea4c68187e57d14fc469e3ceebfb070376390f3`
and Job `in-falcone-alpha-workflow-migrate-ff8da1c08e30`.
Before going back, no published flow may use `onError`, and no open run of such
a flow may be under way. No database reversal is needed.

## Pinned-source review (original #204 rollout)

Reviewed the source revisions associated with the existing pins; this change
introduces no image or schema upgrade:

* Engine digest `d6a014f265bd4ccbf07594b38be3433aa65a8e653b09e2aa2a7766a9b481463a`,
  source `gntik-ai/falcone-workflow@c12f4ac88e43`:
  [`tasks/index.ts`](https://github.com/gntik-ai/falcone-workflow/blob/c12f4ac88e43/packages/engine/src/tasks/index.ts)
  claims under `FOR UPDATE OF r SKIP LOCKED`, rechecks eligibility under the lock,
  increments durable lease generations and inserts distinct attempt IDs. Begin
  and heartbeat check the current attempt, fencing token and lease expiry.
  [`graph/timers.ts`](https://github.com/gntik-ai/falcone-workflow/blob/c12f4ac88e43/packages/engine/src/graph/timers.ts)
  locks the run with SKIP LOCKED before consuming timer work in a transaction.
  These paths do not require a singleton process or an in-memory leader.
* Native worker tag `git-cae12ac`, source `gntik-ai/falcone@cae12ac`:
  [`native-worker-runtime.mjs`](https://github.com/gntik-ai/falcone/blob/cae12ac/apps/workflow-worker/src/native-worker-runtime.mjs)
  claims through the engine, carries attempt IDs and fencing tokens, renews leases
  at one third of the remaining lease, and cancels work on lost leases. SIGTERM
  stops new claims while active tasks continue heartbeating and reporting until
  the drain deadline. No fixed per-process worker identity is used to own work.
  Local concurrency limits are per replica, so two replicas can perform more work
  concurrently; they are not a global workspace quota.
* [`config/index.ts`](https://github.com/gntik-ai/falcone-workflow/blob/c12f4ac88e43/packages/engine/src/config/index.ts)
  validates one replica's pool plus headrooms, rather than aggregating replicas.
  [`alpha/host.ts`](https://github.com/gntik-ai/falcone-workflow/blob/c12f4ac88e43/packages/engine/src/alpha/host.ts)
  creates one runtime pool with that configured maximum. The default pool is 10;
  two engines plus one surge require 30 runtime connections. The chart supplies
  `FW_DB_BUDGET_TOTAL=34` (30 plus 2 recovery and 2 migration headroom), reverting
  to 14 in one-replica mode. This declares the workflow connection envelope;
  PostgreSQL capacity must also cover the other platform clients and worker pools.

The previous engine digest `241d0e02546c5f6eb858cf6fa47da4b767e45ff2e5eda16c10f76c630208d748`
(source `2f787f90648e`) is compatible at the SQL/schema level with migration 010.
Reviewed its explicit-column writes in
[`runs/index.ts`](https://github.com/gntik-ai/falcone-workflow/blob/2f787f90648e/packages/engine/src/runs/index.ts),
its list/read/control SQL in
[`runs/controls.ts`](https://github.com/gntik-ai/falcone-workflow/blob/2f787f90648e/packages/engine/src/runs/controls.ts),
and current
[`010_run_list_indexes.sql`](https://github.com/gntik-ai/falcone-workflow/blob/c12f4ac88e43/packages/engine/migrations/010_run_list_indexes.sql).
010 adds a stored generated column and indexes and drops `runs_newest`; it does
not remove or change columns used by those old queries or their writes. The old
explicit-column INSERTs omit the generated column correctly. Its expression
ordering still works without the old index, with a possible performance cost.
The two versions reject each other's pagination cursor format with HTTP 400:
clients paging during mixed-version operation must restart their list. This is
schema compatibility by source inspection, not a claim of a runtime dual-version
database test. The update introduced here rolls the same already-migrated image.

## Additional capacity for the pull request

All existing requests and limits are retained. The following are the sums of
explicit CPU/memory settings, including restartable init sidecars. One extra
surge pod is allowed for each independently updated Deployment.

| Extra pod during an update | CPU request | Memory request | CPU limit | Memory limit |
| --- | ---: | ---: | ---: | ---: |
| Engine | 50m | 128Mi | 1 | 512Mi |
| Native worker | 50m | 128Mi | 1 | 512Mi |
| Each named Functions pool | 500m | 1120Mi | 3.5 | 3456Mi |

The pool sum includes worker (250m/1024Mi) plus relay (50m/32Mi),
fetch-token (100m/32Mi), and component-sync (100m/32Mi); the sequential configure
and fetch init peaks are smaller. With staging's one Beta pool and all three
updates overlapping, surge adds **600m CPU / 1376Mi memory requested** and
**5.5 CPU / 4480Mi memory in explicit limits**, above the new steady state.
The second engine and worker add a steady **100m / 256Mi requested**, with
**2 CPU / 1024Mi limits**, above the previous one-copy configuration. Therefore
the rollout peak versus the previous steady state adds **700m / 1632Mi requested**
and **7.5 CPU / 5504Mi limits**. Some existing engine helper/relay containers have
no explicit resources; these totals do not bound their consumption or account
for namespace LimitRange defaults. No resource settings were removed to fit the
extra pods. The administrator must ensure that staging can schedule the surge.

## Verification and rollback

Regression coverage: `node --test --test-concurrency=2 tests/rc1-rolling-update-chart.test.mjs`
renders defaults, enabled defaults, staging and replica-one settings; checks
strategies, replica counts, budgets, PDB selectors, soft affinity, readiness and
shutdown waits; and compares SHA-256 hashes of raw original alpha pool objects
and the old workflow worker captured before this change. Existing workflow,
Functions pool, storage and readiness tests remain applicable.

An actual 60-second Function call across an update and mixed-version engine
execution were not run here: no Kubernetes context is configured and the pinned
image runtimes are not available locally. The administrator's staging proof is
still required after synchronizing staging without pruning. Start flows and a
60-second Function call in each named pool; after the call has begun, restart or
update the engine, native worker and pool Deployments. Confirm replacement pods
are Ready before old pods terminate, each call returns normally once, and flows
continue without a lease-loss or duplicate effect. Check all rollout statuses
and record the run/call IDs and pod termination timing. The original alpha pool
and old workflow worker must keep their pod identities.

Rollback engine and native worker independently with their replica values set
to 1. Restore named Functions pools to Recreate by reverting this change; their
strategy is deliberately independent of the two replica values. No migration
rollback, pruning, or image change is part of this rollout.
