// Verbatim adapter initializer from gntik-ai/falcone at ef98c61:
// apps/control-plane-executor/src/runtime/workflow-backend.mjs
export function createNativeWorkflowBackend({ baseUrl, issuer, audience, caller, keyId, privateKey, plans = [], fetchImpl = fetch, now = Date.now, runStore = new Map() } = {}) {
  const endpoint = new URL(baseUrl);
  if (endpoint.username || endpoint.password || !['http:', 'https:'].includes(endpoint.protocol)) throw new Error('Invalid native workflow URL');
  if (endpoint.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) throw new Error('Native workflow identity requires TLS');
  if (!Array.isArray(plans)) throw new Error('Native workflow plans must be an array');
  const bindings = new Set();
  for (const plan of plans) {
    if (![plan.tenantId, plan.workspaceId, plan.flowId].every(value => typeof value === 'string' && value.length > 0) || !Number.isInteger(plan.version) || plan.version < 1) throw new Error('Invalid native workflow plan binding');
    validate('StartRunRequest', { idempotencyKey: 'configuration', flowRef: plan.flowRef ?? plan.flowId, definitionVersion: String(plan.version), compiledPlanHash: plan.compiledPlanHash });
    const binding = JSON.stringify([plan.tenantId, plan.workspaceId, plan.flowId, plan.version]);
    if (bindings.has(binding)) throw new Error('Duplicate native workflow plan binding');
    bindings.add(binding);
  }
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Native workflow identity requires Ed25519');
  for (const value of [issuer, audience, caller, keyId]) if (!value) throw new Error('Missing native workflow identity configuration');
  // Deployed mappings use the metadata database; standalone tests use a Map.
  // Missing mappings fail closed and never fall back to Temporal.
  const runs = runStore;
  const owns = async (params) => {
    const row = await runs.get(params.executionId);
    return row && row.tenantId === params.identity.tenantId && row.workspaceId === params.identity.workspaceId && row.flowId === params.flowId ? row : null;
  };
  async function request(method, path, identity, body, definition = false) {
    const { tenantId, workspaceId, actorId } = identity;
    if (!tenantId || !workspaceId || !actorId) throw failure(401, 'UNAUTHENTICATED', 'Missing verified workflow identity');
    const iat = Math.floor(now() / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: keyId })}.${encode({ iss: issuer, aud: audience, sub: caller, tenantId, workspaceId, actorSubject: actorId, iat, nbf: iat, exp: iat + 60 })}`;
    const assertion = `${unsigned}.${sign(null, Buffer.from(unsigned), key).toString('base64url')}`;
    let response, data;
    try {
      response = await fetchImpl(new URL(path, endpoint), { method, redirect: 'error', signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${assertion}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      data = await response.json();
    } catch { throw unavailable(); }
    if (definition) {
      if (response.status === 422) throw failure(422, 'NATIVE_DEFINITION_REJECTED', `Unsupported node: ${data.unsupportedNode ?? data.nodeId ?? 'unknown'}`);
      if (![200, 201].includes(response.status)) throw unavailable();
      return data;
    }
    if (response.status === 503) {
      validate(method === 'POST' ? 'RetryableUnavailable' : 'GetUnavailable', data);
      throw unavailable();
    }
    if (response.status === 404) {
      validate('RunNotFound', data);
      throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
    }
    if (response.status === 409) {
      validate('IdempotencyConflict', data);
      throw failure(409, 'WORKFLOW_START_CONFLICT', 'Workflow start conflict');
    }
    if (response.status === 422) {
      validate(data?.reason === 'attributes_limit_exceeded' ? 'AttributesLimitExceeded' : 'StartRejection', data);
      throw failure(422, 'WORKFLOW_START_REJECTED', 'Workflow start rejected');
    }
    if (!(method === 'POST' ? [200, 201] : [200]).includes(response.status)) throw unavailable();
    validate(method === 'POST' ? 'RunReceipt' : 'RunView', data);
    return data;
  }
  const backend = {
    owns,
    acceptDefinition(identity, body) { return request('POST', '/definitions', identity, body, true); },
    async execute(params, _temporalDispatch, services) {
      const { identity, flowId, operation } = params;
      if (operation === 'start_execution') {
        const prepared = await services.prepareNativeStart(params);
        const plan = services.nativePlan ?? plans.find(p => p.tenantId === identity.tenantId && p.workspaceId === identity.workspaceId && p.flowId === flowId && String(p.version) === String(prepared.version));
        if (plan && String(plan.version) !== String(prepared.version)) throw failure(422, 'WORKFLOW_START_REJECTED', `Flow version ${prepared.version} has not been accepted into the native cohort; re-admit this published version with the cohort operator command before starting`);
        if (!plan) throw failure(422, 'WORKFLOW_START_REJECTED', 'No native plan published for this flow version');
        const body = { idempotencyKey: randomUUID(), flowRef: plan.flowRef ?? flowId, definitionVersion: String(prepared.version), compiledPlanHash: plan.compiledPlanHash };
        validate('StartRunRequest', body);
        const receipt = await request('POST', '/runs', identity, body);
        const row = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, flowId, version: prepared.version, runId: receipt.runId };
        await runs.set(prepared.workflowId, row);
        await services.acceptNativeStart(prepared, receipt.runId);
        return { executionId: prepared.workflowId, workflowId: prepared.workflowId, runId: receipt.runId, version: prepared.version, status: 'Running' };
      }
      if (operation === 'list_executions') throw failure(400, 'UNSUPPORTED_OPERATION', 'Native workflow operation is not supported');
      const row = await owns(params);
      if (!row) throw failure(404, 'EXECUTION_NOT_FOUND', 'Execution not found');
      if (operation !== 'get_execution') throw failure(400, 'UNSUPPORTED_OPERATION', 'Native workflow operation is not supported');
      const view = await request('GET', `/runs/${encodeURIComponent(row.runId)}`, identity);
      if (view.runId !== row.runId) throw failure(502, 'WORKFLOW_BACKEND_INVALID_RESPONSE', 'Workflow backend returned another run');
      const status = { succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled', terminated: 'Terminated' }[view.terminalOutcome] ?? 'Running';
      return { executionId: params.executionId, workflowId: params.executionId, status, version: String(row.version), startedAt: null, closedAt: null, input: null, result: null, events: [] };
    }
  };
  backend.start = backend.execute;
  backend.get = backend.execute;
  return backend;
}

export function workflowBackendFromEnv(env = process.env, { pool } = {}) {
  const locator = createBackendLocator(pool);
  if (env.FLOWS_NATIVE_ALPHA !== 'true' && !env.FLOWS_NATIVE_URL) {
    const backend = createWorkflowBackend({ locator });
    backend.ensureSchema = locator.ensureSchema;
    return backend;
  }
  const plans = JSON.parse(env.FLOWS_NATIVE_PLANS ?? '[]');
  const runStore = pool ? createNativeRunStore(pool) : new Map();
  const native = createNativeWorkflowBackend({
    runStore, baseUrl: env.FLOWS_NATIVE_URL,
    issuer: env.FLOWS_NATIVE_ISSUER, audience: env.FLOWS_NATIVE_AUDIENCE,
    caller: env.FLOWS_NATIVE_CALLER, keyId: env.FLOWS_NATIVE_KEY_ID,
    privateKey: readFileSync(env.FLOWS_NATIVE_PRIVATE_KEY_FILE), plans,
  });
  const cohort = createNativeCohort({ pool, definitions: createFlowStore({ pool }), acceptDefinition: native.acceptDefinition });
  const backend = createWorkflowBackend({ locator, nativeAlpha: env.FLOWS_NATIVE_ALPHA === 'true', native, cohort: (identity, flowId) => cohort.resolve(identity, flowId) });
  backend.cohort = cohort;
  backend.ensureSchema = async () => { await locator.ensureSchema(); await runStore.ensureSchema?.(); await cohort.ensureSchema(); };
  return backend;
}
