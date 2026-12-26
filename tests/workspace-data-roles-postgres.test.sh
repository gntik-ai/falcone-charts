#!/bin/sh
# Run against a disposable PostgreSQL cluster using the caller's PG* environment.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
database="workspace_roles_test_$$"
# These cluster-wide role names must be absent in the disposable test cluster.
[ "$(psql -XAtqc "SELECT count(*) FROM pg_roles WHERE rolname IN ('falcone','falcone_native_worker','falcone_service','falcone_anon')")" = 0 ]
createdb "$database"
cleanup() {
  dropdb "$database"
  psql -d postgres -Xq -v ON_ERROR_STOP=1 -c 'DROP ROLE IF EXISTS falcone_native_worker, falcone_service, falcone_anon, falcone' >/dev/null
}
trap cleanup EXIT
export PGDATABASE="$database"
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE falcone LOGIN;
CREATE TABLE workspace_api_keys (id integer);
CREATE TABLE flow_audit_outbox (id integer);
CREATE TABLE workspace_llm_usage (usage_id serial);
CREATE TABLE workspace_databases (database_name text);
SELECT format('CREATE TABLE %I (id integer)', t) FROM unnest(ARRAY[
'flow_native_runs','flow_execution_credentials','workspace_llm_providers','workspace_llm_connections',
'workspace_llm_connection_models','workspace_llm_ledger_settings','workspace_llm_budgets',
'workspace_llm_price_lists','workspace_llm_prices']) t \gexec
SQL
# The worker script consumes a password only through the environment.
export NATIVE_WORKER_DB_PASSWORD="$PGPASSWORD"
for pass in 1 2; do
  if [ "$pass" = 2 ]; then
    psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
ALTER DEFAULT PRIVILEGES FOR ROLE falcone IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO falcone_service, falcone_anon;
GRANT ALL ON workspace_api_keys, flow_audit_outbox TO falcone_service, falcone_anon;
GRANT ALL ON flow_audit_outbox TO PUBLIC;
SQL
  fi
  psql -Xq -v ON_ERROR_STOP=1 -v executor_role=falcone \
    -f "$root/charts/in-falcone/files/workspace-data-roles.sql" \
    -f "$root/charts/in-falcone/bootstrap/migrations/20260616-007-revoke-data-role-control-table-grants.sql" \
    -f "$root/charts/in-falcone/bootstrap/migrations/20260930-008-flow-audit-outbox-grants.sql" \
    -f "$root/charts/in-falcone/files/native-workflow-worker/role.sql"
  psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_authid WHERE rolname IN ('falcone_service','falcone_anon')
      AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication)
      AND rolpassword IS NULL) <> 2 THEN RAISE EXCEPTION 'role attributes'; END IF;
  IF NOT pg_has_role('falcone','falcone_service','MEMBER') OR NOT pg_has_role('falcone','falcone_anon','MEMBER')
     OR NOT pg_has_role('falcone_native_worker','falcone_service','MEMBER')
     OR pg_has_role('falcone_native_worker','falcone_anon','MEMBER') THEN RAISE EXCEPTION 'memberships'; END IF;
  IF has_table_privilege('falcone_service','workspace_api_keys','SELECT')
     OR has_table_privilege('falcone_anon','workspace_api_keys','SELECT') THEN RAISE EXCEPTION 'control plane access'; END IF;
END $$;
SET SESSION AUTHORIZATION falcone;
BEGIN;
SET LOCAL ROLE falcone_service;
ROLLBACK;
BEGIN;
SET LOCAL ROLE falcone_anon;
ROLLBACK;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION falcone_native_worker;
BEGIN;
SET LOCAL ROLE falcone_service;
ROLLBACK;
RESET SESSION AUTHORIZATION;
SQL
done

# A configured executor login need not be named falcone.
psql -Xq -v ON_ERROR_STOP=1 -c 'ALTER ROLE falcone RENAME TO workspace_executor'
# Restore the fixture name even if the custom-login assertions fail.
cleanup_custom_login() {
  psql -d postgres -Xq -v ON_ERROR_STOP=1 -c 'ALTER ROLE workspace_executor RENAME TO falcone' >/dev/null
  cleanup
}
trap cleanup_custom_login EXIT
psql -Xq --single-transaction -v ON_ERROR_STOP=1 -v executor_role=workspace_executor \
  -f "$root/charts/in-falcone/files/workspace-data-roles.sql" \
  -f "$root/charts/in-falcone/bootstrap/migrations/20260616-007-revoke-data-role-control-table-grants.sql" \
  -f "$root/charts/in-falcone/bootstrap/migrations/20260930-008-flow-audit-outbox-grants.sql"
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
SET SESSION AUTHORIZATION workspace_executor;
BEGIN;
SET LOCAL ROLE falcone_service;
ROLLBACK;
BEGIN;
SET LOCAL ROLE falcone_anon;
ROLLBACK;
RESET SESSION AUTHORIZATION;
SQL
