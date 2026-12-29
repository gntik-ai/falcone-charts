# Native workflow worker (beta, non-production, #154)

`global.nativeWorkflowWorker.enabled` (default `false`) adds Falcone's own
worker for the native Workflow engine: `node dist/native-worker.js` from the
pinned `workflow-worker` image (falcone #2286). It needs no Temporal. It was
approved as a beta item for falcone-staging, to be finished by 31 December 2026.
The chart refuses it in `prod`/`production` scope and without the native engine
(`global.alphaBootstrap.enabled=true`).

## Image pins and staging enablement

**falcone-staging enables the native worker as of this change (#169), on
25 December 2026.** The administrator confirmed that the `git-9cfc683` images
contain `dist/native-worker.js` (falcone #2286, #2311) and the control plane's
flow function-invocation route (falcone #2305). The Argo CD overlay currently pins
`git-d1d09a7`; this change leaves those image pins unchanged. The confirmation
covers `git-9cfc683` only. Before syncing, the administrator must confirm that
the currently pinned images contain the required features, or that their tag
descends from `9cfc683` and retains those features.

For this sync and later image tag updates, the images must hold:

| Image | Needs |
| --- | --- |
| `in-falcone-workflow-worker` | `dist/native-worker.js` (falcone #2286, #2311) |
| `in-falcone-control-plane` | the flow function-invocation route (falcone #2305) |

`values/staging-argocd.yaml` sets `global.nativeWorkflowWorker.enabled=true`.
Argo CD applies `values/staging.yaml`, `values/staging-cluster.yaml`, then
`values/staging-argocd.yaml`, in that order. `values/staging.yaml` alone keeps
the worker off and retains the historical digest pins of the August repair
([inventory](staging-infrastructure-repair.md)); that `workflow-worker` image
has no native command.

It also needs `global.alphaBootstrap.enabled=true`, and the flow
execution-token Secret ([runbook](flow-execution-token-secret.md)). Function
steps need `global.alphaFunctions` as set for staging.

## Who serves which task

| Tasks | Served by |
| --- | --- |
| `functions.invoke` in the engine worker's workspace (`flowsWorkspaceId` of `ids.json`) | the engine's worker, `<release>-alpha-workflow-worker` |
| Everything else, including `functions.invoke` in all other workspaces | the native worker, `<release>-native-workflow-worker` |

The engine's worker does not change: one replica with
`FW_ALPHA_FUNCTIONS_INVOKE=true`. It stops at start with any other value, and
the `flows-native` proof needs it. An init container of the native worker reads
the same `ids.json` and writes `/config/native.json` with
`EXCLUDE_FUNCTIONS_WORKSPACES`, which falcone reads as
`NATIVE_WORKER_EXCLUDE_FUNCTIONS_WORKSPACES` through
`NATIVE_WORKER_CONFIG_FILE`. Do not also set that environment variable: it would
override the file. If `ids.json` changes, restart both workers.

## Credentials

The create-only OpenBao seed (`openbao-function-invocation-seed`) generates
these once. No value is in chart values or Git.

| OpenBao record (`secret/alpha/workflow/…`) | Properties | Kubernetes Secret | Used by |
| --- | --- | --- | --- |
| `native-worker` | `private-key` | `in-falcone-native-workflow-worker` | native worker only |
| `native-worker` | `public-key` | `in-falcone-native-workflow-worker-public` | engine and control plane |
| `native-worker-db` | `value` | `in-falcone-native-workflow-worker-db` | role Job and native worker |

The `alpha-workflow` OpenBao policy lets External Secrets read both records. The
worker's ServiceAccount has no API token and no OpenBao binding. The engine
trusts the public key for caller `native-workflow-worker`, key ID
`native-workflow-worker-v1`.

The public-key volume of the control plane is `optional`: without
`alphaFunctions` the control plane syncs in wave 0, before the Secret exists.
falcone reads the file on every request, and answers `503` on the invocation
route until it is there.

With plain Helm, an upgrade also runs the seed as the ordinary Job
`openbao-native-worker-provision-<revision>`, because `--wait` runs hooks only
after the workloads are ready. A fresh install has no initialized OpenBao: install
with the worker off, then enable it with an upgrade.

## Email (`email.send`, #194)

`global.nativeWorkflowWorker.email` holds the mail settings. It is off by
default, and takes effect only where the worker is on.

| Value | Worker variable | falcone-staging |
| --- | --- | --- |
| `enabled` | — | `true` |
| `host` | `FLOW_SMTP_HOST` | `smtp.resend.com` |
| `port` | `FLOW_SMTP_PORT` | `465` |
| `security` (`tls` or `starttls`) | `FLOW_SMTP_SECURITY` | `tls` |
| `username` | `FLOW_SMTP_USERNAME` | `resend` |
| `from` | `FLOW_SMTP_FROM` | `falcone@gntik.ai` |

The schema refuses `enabled: true` without `host` or `from`, any other
`security`, and any password field. `values/staging.yaml` sets these values;
the worker itself is on only with `values/staging-argocd.yaml`. Changing a
setting changes the `checksum/mail-settings` pod annotation, so the sync
restarts the worker.

### Password

The password is property `password` of the OpenBao record
`secret/alpha/workflow/email`. The administrator enters it; the bootstrap never
creates, generates or overwrites this record. ExternalSecret
`native-workflow-worker-email` copies it into Secret
`in-falcone-native-workflow-worker-email`, which only the native worker mounts.
It is read from the file named by `FLOW_SMTP_PASSWORD_FILE`
(`/email/password`), never from an environment value.

**Before the sync that enables email:** enter the password in OpenBao. The mount
is required, so without the Secret the new worker pod does not start, and
because the Deployment is `Recreate`, no native worker runs meanwhile. No other
step comes first: a normal (full) Argo CD sync runs the seed Job (Sync hook,
wave 1), which writes the `alpha-workflow` policy with the read path for this
record, before the ExternalSecret (wave 2) and the worker (wave 6). A selective
sync does not run hooks, so do not use one for this change.

The Secret first appears during that sync, when ExternalSecret
`native-workflow-worker-email` becomes `Ready`. Check it before the worker
restarts: Argo CD's `ExternalSecret` health check holds the sync at wave 2 while
it is not `Ready`, so the wave 6 worker is then left as it was.

**Replacing the password:** update the property in OpenBao, wait for the
ExternalSecret to refresh (`eso.refreshInterval`, `1h` by default), then restart
the worker (`kubectl rollout restart deployment/<release>-native-workflow-worker`).
The worker reads the password once at start.

## Database role

The workspace-data-roles Job (Argo wave 3) creates `falcone_service` and
`falcone_anon`, grants the executor login membership of both, and applies the
control-plane grant revocations from migrations 007 and 008. It also runs on
staging when the native worker is off.

The ordinary Job `in-falcone-native-workflow-worker-role-<hash>-<revision>`
(Argo wave 4) waits for the control plane and executor to create the tables, then
applies `files/native-workflow-worker/role.sql` as the PostgreSQL administrator.
It creates the login `falcone_native_worker`, with no superuser, role creation or
RLS bypass:

* read on the flow run, execution credential, workspace database and LLM tables;
* insert on LLM usage, insert and update on ledger settings;
* `CONNECT` on registered workspace databases (`wsdb_*`), kept for new ones by a
  trigger on `workspace_databases`;
* membership of `falcone_service`, which `db.query` uses.

The script is idempotent and sets the password from the Secret on each run.

## Sync, readiness and verification

The administrator syncs falcone-staging after the change that enables it. Argo
order: seed (wave 1), ExternalSecrets, settings and network policy (2), workspace-data-roles Job (3), native role Job
(4), engine and worker Deployments (6). Then:

1. The role Job is complete and the three ExternalSecrets are `Ready` (four
   with email, as on falcone-staging).
2. The `<release>-native-workflow-worker` Deployment is Ready. Its `/readyz`
   readiness probe and its `live` probe (which calls `/livez`) pass.
3. The worker logs no authentication refusal from the engine, and the engine's
   worker and the `flows-native` proof still succeed.
4. Run one native flow in a workspace other than the engine worker's, with a
   step that has a visible effect (for example an `http.request` to an endpoint
   you control). The effect happens exactly once, and the engine worker's log
   does not show the task.
5. Run one `functions.invoke` step in each of those two workspaces. Each
   activates the Function once: the engine's worker serves its own workspace,
   the native worker the other.

With two replicas, the pod has 105 seconds to stop and the worker 90 seconds
(`NATIVE_WORKER_GRACE_MS`) to finish running steps, including a 60-second Function
call and its response. The one-replica rollback keeps the previous 75/60 seconds. Startup and liveness restart
it after the engine certificate or its signing key has rotated.

## Beta limitations

* falcone staging only; no production use.
* Two replicas with `RollingUpdate` by default; `global.nativeWorkflowWorker.replicas=1`
  restores the one-replica `Recreate` behavior. See [RC1 rollout](rc1-rolling-updates.md).
* `storage.put`, `storage.get`, `events.publish` and `db.query` on MongoDB are
  claimed but fail with `CAPABILITY_UNAVAILABLE`, as is `email.send` without the
  mail settings above. PostgreSQL `db.query` works.
* Outbound HTTP reaches public addresses only.

## Rollback

To turn off email only, set `global.nativeWorkflowWorker.email.enabled=false` in
`values/staging.yaml` and sync with pruning. The OpenBao record stays, unused.

Set `global.nativeWorkflowWorker.enabled=false` (remove the block that enabled
it) and sync with pruning. The Deployment, ServiceAccount, NetworkPolicy,
settings, ExternalSecrets and the trust settings in the engine and control plane
go away. The engine's worker is unaffected. Flows that need the native worker's
tasks then wait or time out.

The OpenBao records, the Kubernetes Secrets (orphaned, retained) and the database
role, grants and trigger stay, and are used again if it is re-enabled. No data
migration has to be reversed. To remove database access entirely, an
administrator runs `ALTER ROLE falcone_native_worker NOLOGIN`.
