// Entry wrapper holds the migration URL only in process memory, never on disk.
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
export async function runMigration({ env = process.env, read = readFile, launch = spawn } = {}) {
  try {
    const password = await read('/migration/value', 'utf8');
    const url = new URL(env.ALPHA_DATABASE_URL);
    url.username = 'alpha_workflow_migration'; url.password = password;
    const child = launch('node', ['dist/alpha/migrate-cli.js'], { stdio: 'inherit', env: { ...env,
      FWA_MIGRATION_URL: url.href, FWA_RUNTIME_ROLE: 'alpha_workflow_runtime' } });
    return await new Promise((resolve, reject) => {
      child.once('error', () => reject(new Error('ALPHA_MIGRATION_FAILED')));
      child.once('exit', code => resolve(code ?? 1));
    });
  } catch { throw new Error('ALPHA_MIGRATION_FAILED'); }
}
if (process.argv[1]?.endsWith('/migrate.mjs')) runMigration().then(code => { process.exitCode = code; }, () => {
  console.error('ALPHA_MIGRATION_FAILED'); process.exitCode = 1;
});
