-- The native workflow worker's own login: only the tables its code reads and writes.
-- Idempotent. The password comes from the environment and is never written anywhere else.
\getenv password NATIVE_WORKER_DB_PASSWORD
SELECT 'CREATE ROLE falcone_native_worker'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'falcone_native_worker')\gexec
ALTER ROLE falcone_native_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD :'password';

BEGIN;
SELECT format('GRANT CONNECT ON DATABASE %I TO falcone_native_worker', current_database())\gexec
GRANT USAGE ON SCHEMA public TO falcone_native_worker;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM falcone_native_worker;
GRANT SELECT ON public.flow_native_runs, public.flow_execution_credentials, public.workspace_databases,
  public.workspace_llm_providers, public.workspace_llm_connections, public.workspace_llm_connection_models,
  public.workspace_llm_usage, public.workspace_llm_ledger_settings, public.workspace_llm_budgets,
  public.workspace_llm_price_lists, public.workspace_llm_prices TO falcone_native_worker;
GRANT INSERT ON public.workspace_llm_usage TO falcone_native_worker;
-- UPDATE is what SELECT ... FOR UPDATE on the ledger currency requires.
GRANT INSERT, UPDATE ON public.workspace_llm_ledger_settings TO falcone_native_worker;
SELECT format('GRANT USAGE ON SEQUENCE %s TO falcone_native_worker',
  pg_get_serial_sequence('public.workspace_llm_usage', 'usage_id'))
 WHERE pg_get_serial_sequence('public.workspace_llm_usage', 'usage_id') IS NOT NULL\gexec

-- db.query runs as falcone_service (SET LOCAL ROLE), as it does for the platform credential.
SELECT 'GRANT falcone_service TO falcone_native_worker'
 WHERE EXISTS (SELECT FROM pg_roles WHERE rolname = 'falcone_service')\gexec

-- Falcone revokes PUBLIC CONNECT on every workspace database, and creates databases at any time.
-- Grant CONNECT when a database is registered. A failed grant never blocks provisioning.
CREATE OR REPLACE FUNCTION public.grant_native_worker_connect() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.database_name LIKE 'wsdb\_%' AND EXISTS (SELECT FROM pg_database WHERE datname = NEW.database_name) THEN
    BEGIN
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO falcone_native_worker', NEW.database_name);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'native worker CONNECT grant failed (%)', SQLSTATE;
    END;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.grant_native_worker_connect() FROM PUBLIC;
DROP TRIGGER IF EXISTS grant_native_worker_connect ON public.workspace_databases;
CREATE TRIGGER grant_native_worker_connect AFTER INSERT OR UPDATE OF database_name ON public.workspace_databases
  FOR EACH ROW EXECUTE FUNCTION public.grant_native_worker_connect();
SELECT format('GRANT CONNECT ON DATABASE %I TO falcone_native_worker', d.datname)
  FROM pg_database d JOIN public.workspace_databases w ON w.database_name = d.datname
 WHERE d.datname LIKE 'wsdb\_%'\gexec
COMMIT;
