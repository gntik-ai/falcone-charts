// Runs only in the migration Job. pg errors and SQL never go to logs.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
const literal = s => "'" + s.replaceAll("'", "''") + "'";
export async function provisionRoles({ Client, read = readFile, host = process.env.PGHOST }) {
  let client;
  try {
    client = new Client({ host, user: 'postgres', database: 'postgres',
      password: await read('/postgres/POSTGRESQL_POSTGRES_PASSWORD', 'utf8'), connectionTimeoutMillis: 10000 });
    await client.connect();
    for (const [role, file] of [['alpha_workflow_migration', '/migration/value'], ['alpha_workflow_runtime', '/runtime/value']]) {
      const password = await read(file, 'utf8');
      if (!(await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role])).rowCount) await client.query(`CREATE ROLE ${role}`);
      await client.query(`ALTER ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB PASSWORD ${literal(password)}`);
    }
    if (!(await client.query('SELECT 1 FROM pg_database WHERE datname=$1', ['falcone_workflow_alpha'])).rowCount)
      await client.query('CREATE DATABASE falcone_workflow_alpha OWNER alpha_workflow_migration');
    await client.query('REVOKE ALL ON DATABASE falcone_workflow_alpha FROM PUBLIC');
    await client.query('GRANT CONNECT ON DATABASE falcone_workflow_alpha TO alpha_workflow_runtime');
    await client.end();
    client = new Client({ host, user: 'postgres', database: 'falcone_workflow_alpha',
      password: await read('/postgres/POSTGRESQL_POSTGRES_PASSWORD', 'utf8'), connectionTimeoutMillis: 10000 });
    await client.connect();
    await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await client.query('ALTER SCHEMA public OWNER TO alpha_workflow_migration');
    await client.end();
  } catch { await client?.end().catch(() => {}); throw new Error('ALPHA_ROLES_FAILED'); }
}
if (process.argv[1]?.endsWith('/roles.mjs')) {
  const require = createRequire('/app/package.json');
  provisionRoles({ Client: require('pg').Client }).catch(() => { console.error('ALPHA_ROLES_FAILED'); process.exitCode = 1; });
}
