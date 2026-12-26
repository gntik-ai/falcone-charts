import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// Source contract: no APISIX instance, Keycloak, or network is needed. The
// existing Lua unit harness covers signature verification and audience rules.
test('issuer-jwks-auth trusts the internal JWKS base as an issuer for console sign-in', () => {
  const source = readFileSync(new URL('../charts/in-falcone/files/apisix/plugins/issuer-jwks-auth.lua', import.meta.url), 'utf8')

  // Exclude key retrieval: using the internal base to download certificates
  // does not make an issuer under that base trusted. Keep the remaining helper
  // functions as well as rewrite(), so issuer validation may use a helper.
  const fetchStart = source.indexOf('local function get_keys(')
  const fetchEnd = source.indexOf('\nlocal function allowed_audience(', fetchStart)
  assert.ok(fetchStart >= 0 && fetchEnd > fetchStart, 'locate the JWKS retrieval function')
  const issuerValidation = source.slice(0, fetchStart) + source.slice(fetchEnd)

  assert.match(issuerValidation, /\bconf\.issuer_base_url\b/, 'the public issuer base remains trusted')
  assert.match(issuerValidation, /\bconf\.jwks_base_url\b/,
    'Issuer validation must also trust jwks_base_url: a console token with iss '
    + 'http://falcone-keycloak:8080/realms/tenant-a must be accepted when its signature, '
    + 'expiry and audience are valid, instead of returning 401 Unauthorized')
})
