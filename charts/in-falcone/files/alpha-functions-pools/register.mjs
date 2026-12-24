// Registers each named pool's fetch identity and disables those of removed pools. Falcone's own service-account route only registers
// fetchers for the alpha-proofs tenant, so this Job writes the same two records with the control
// plane image's modules: the platform-realm Keycloak client and its service_accounts row (without
// the row the control plane treats the client's tokens as revoked). Never logs a secret, a token
// or a provider body.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const kind = 'alpha-proof-fetcher';
// Marks the registry rows this Job owns; only those are ever retired.
const owner = 'functions-pool-registration';
export class Refused extends Error {}
const refuse = message => { throw new Refused(message); };

const claim = (name, value) => ({ name, protocol: 'openid-connect', protocolMapper: 'oidc-hardcoded-claim-mapper',
  config: { 'claim.name': name, 'claim.value': value, 'jsonType.label': 'String',
    'access.token.claim': 'true', 'id.token.claim': 'true', 'userinfo.token.claim': 'true' } });

// The client must be one of ours and bound to exactly this tenant and workspace.
function bound(client, pool) {
  const claims = (client.protocolMappers ?? []).filter(m => m.protocolMapper === 'oidc-hardcoded-claim-mapper')
    .map(m => `${m.config?.['claim.name']}=${m.config?.['claim.value']}`).sort();
  return [client.attributes?.['in-falcone.kind']].flat()[0] === kind
    && claims.join(' ') === `tenant_id=${pool.tenantId} workspace_id=${pool.workspaceId}`;
}

// kc-admin can only generate secrets, so setting the mounted one, and proving that it works, call
// Keycloak directly with the same admin settings.
export function keycloakCredentials(env, request = fetch) {
  const base = String(env.KEYCLOAK_BASE_URL ?? '').replace(/\/+$/, '');
  const send = (url, options) => request(url, { redirect: 'error', signal: AbortSignal.timeout(15000), ...options });
  const grant = (realm, fields) => send(`${base}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
  return {
    async setClientSecret(realm, uuid, secret) {
      const login = await grant('master', { grant_type: 'password', client_id: 'admin-cli',
        username: env.KEYCLOAK_ADMIN_USERNAME, password: env.KEYCLOAK_ADMIN_PASSWORD });
      if (!login.ok) refuse('identity administrator login refused');
      const { access_token: token } = await login.json();
      const response = await send(`${base}/admin/realms/${encodeURIComponent(realm)}/clients/${encodeURIComponent(uuid)}`, {
        method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ secret }) });
      if (!response.ok) refuse('fetch credential update refused');
    },
    async verifyToken(realm, clientId, secret) {
      const response = await grant(realm, { grant_type: 'client_credentials', client_id: clientId, client_secret: secret });
      if (!response.ok) refuse('token issuance failed');
    },
  };
}

export async function registerPool(pool, { db, store, kc, credentials, realm, audience, secret }) {
  const clientId = `sa-alpha-proof-fetcher-${pool.workspaceId}`;
  // getWorkspace and getTenant also match slugs; only exact ids bind an identity.
  const workspace = await store.getWorkspace(db, pool.workspaceId);
  if (workspace?.id !== pool.workspaceId || workspace.tenant_id !== pool.tenantId) refuse('workspace does not belong to the tenant');
  const tenant = await store.getTenant(db, pool.tenantId);
  if (tenant?.id !== pool.tenantId || tenant.status !== 'active') refuse('tenant is not active');
  if (tenant.slug === 'alpha-proofs') refuse('the alpha-proofs workspaces belong to the existing pool');
  if (!/^[a-f0-9]{64}$/.test(secret)) refuse('fetch credential refused');

  const rows = (await store.listServiceAccounts(db, workspace.id)).items.filter(row => row.kc_client_id === clientId);
  const row = rows[0];
  let client = await kc.findClient(realm, clientId);
  if (row) {
    if (row.status !== 'active' || row.tenant_id !== tenant.id || row.iam_realm !== realm) refuse('registry row refused');
    if (!client || !bound(client, pool)) refuse('registered client is missing or bound elsewhere');
    await kc.ensureClientDefaultScope(realm, client.id, 'basic');
    // The mounted Secret is what the pool will present, whatever the client held before.
    await credentials.setClientSecret(realm, client.id, secret);
    await kc.setClientEnabled(realm, client.id, true);
    await credentials.verifyToken(realm, clientId, secret);
    return 'reused';
  }
  if (client) {
    // Only a disabled leftover of this registration is replaced; anything else is inspected by hand.
    if (client.enabled !== false || !bound(client, pool)) refuse('an unregistered client already exists');
    await kc.deleteClient(realm, client.id);
  }
  // Disabled until the registry row, its revocation handle, is persisted.
  const uuid = await kc.createConfidentialClient(realm, { clientId, secret, serviceAccountsEnabled: true,
    standardFlowEnabled: false, enabled: false, defaultClientScopes: [], optionalClientScopes: [],
    protocolMappers: [claim('tenant_id', tenant.id), claim('workspace_id', workspace.id), {
      name: 'alpha-proof-audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
      config: { 'included.custom.audience': audience, 'access.token.claim': 'true' } }],
    attributes: { 'in-falcone.kind': kind, 'access.token.signed.response.alg': 'RS256' } });
  await kc.ensureClientDefaultScope(realm, uuid, 'basic');
  await store.insertServiceAccount(db, { id: randomUUID(), workspaceId: workspace.id, tenantId: tenant.id,
    iamRealm: realm, kcClientId: clientId, kcClientUuid: uuid, displayName: kind, createdBy: owner });
  await kc.setClientEnabled(realm, uuid, true);
  await credentials.verifyToken(realm, clientId, secret);
  return 'registered';
}

// Disables, never deletes, the client of every owned registration that no entry names any more, and
// rejects its already issued tokens. The row stays active so that the pool can be added again.
export async function retire(pools, { db, store, kc, log = console.log }) {
  const { rows } = await db.query(
    'SELECT id, workspace_id, tenant_id, iam_realm, kc_client_id FROM service_accounts WHERE created_by = $1', [owner]);
  let failed = 0;
  for (const row of rows) {
    if (pools.some(pool => pool.workspaceId === row.workspace_id && pool.tenantId === row.tenant_id)) continue;
    try {
      const client = await kc.findClient(row.iam_realm, row.kc_client_id);
      if (client) await kc.setClientEnabled(row.iam_realm, client.id, false);
      await store.markServiceAccountCredentialsInvalidated(db, row.id);
      log(`removed workspace ${row.workspace_id}: fetch client disabled`);
    } catch {
      failed++;
      log(`removed workspace ${row.workspace_id}: disabling failed`);
    }
  }
  return failed;
}

// Every removal and pool is attempted, so one wrong entry does not hide the others; any refusal
// fails the Job.
export async function register(pools, { readSecret, log = console.log, ...context }) {
  if (!context.realm || !context.audience) refuse('identity configuration required');
  const retained = await retire(pools, { ...context, log });
  let failed = 0;
  for (const pool of pools) {
    try {
      const outcome = await registerPool(pool, { ...context, secret: await readSecret(pool) });
      log(`pool ${pool.name}: ${outcome}`);
    } catch (error) {
      failed++;
      const reason = error instanceof Refused ? error.message
        : Number.isInteger(error?.kcStatus) ? `Keycloak status ${error.kcStatus}` : 'registration failed';
      log(`pool ${pool.name}: ${reason}`);
    }
  }
  if (retained) refuse(`${retained} removed client(s) not disabled, ${failed} pool registration(s) failed`);
  if (failed) refuse(`${failed} pool registration(s) failed`);
}

export async function main(env = process.env, { load = path => import(path), require = createRequire('/app/server.mjs'),
  read = readFile, log = console.log, request = fetch } = {}) {
  const { kcAdmin } = await load('/app/kc-admin.mjs');
  const store = await load('/app/tenant-store.mjs');
  const { withPostgresSsl } = await load('/app/transport-security.mjs');
  const db = new (require('pg').Pool)(withPostgresSsl({ max: 1 }, env));
  try {
    await register(JSON.parse(env.FUNCTIONS_POOLS), { db, store, kc: kcAdmin, log,
      credentials: keycloakCredentials(env, request),
      realm: env.KEYCLOAK_PLATFORM_REALM, audience: env.KEYCLOAK_AUDIENCE,
      readSecret: pool => read(`/pool-secrets/${pool.name}/value`, 'utf8') });
  } finally { await db.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  main().catch(error => {
    console.error(error instanceof Refused ? error.message : 'pool registration failed');
    process.exitCode = 1;
  });
