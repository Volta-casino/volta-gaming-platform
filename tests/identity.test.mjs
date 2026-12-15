import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {resolvePrincipal} from '../server/identity.ts';

const origin = 'https://volta.example.test';
const identityOrigin = 'https://identity.example.test';
const user = {
  id:'6a9b1271-2efb-441a-95bc-1b892fe05b23', email:'player@example.test', confirmed_at:'2026-12-15T20:00:00Z',
  app_metadata:{roles:['volta-auditor']}, user_metadata:{roles:['volta-admin']},
};
const context = {site:{url:origin}, cookies:{get:name => name==='nf_jwt' ? 'identity-test-fixture' : undefined}};
const request = new Request(`${origin}/api/me`, {
  headers:{cookie:'site-access=test-fixture; nf_jwt=identity-test-fixture; nf_refresh=refresh-test-fixture'},
});
const savedIdentityContext = globalThis.netlifyIdentityContext;

afterEach(() => { globalThis.netlifyIdentityContext = savedIdentityContext; });

test('a claims-only session is reverified on the same deployed origin without forwarding the refresh cookie', async ({mock}) => {
  globalThis.netlifyIdentityContext = {
    url:identityOrigin, token:'identity-test-fixture', user:{sub:user.id,email:user.email,app_metadata:{roles:['volta-admin']}},
  };
  const fetch = mock.method(globalThis,'fetch',async (url, options) => {
    if (String(url)===`${identityOrigin}/user`) return new Response(null,{status:401});
    assert.equal(String(url),`${origin}/.netlify/identity/user`);
    assert.equal(options.headers.get('authorization'),'Bearer identity-test-fixture');
    assert.equal(options.headers.get('cookie'),'site-access=test-fixture');
    assert.equal(options.redirect,'manual');
    return Response.json(user);
  });
  assert.deepEqual(await resolvePrincipal(request,context),{id:user.id,email:user.email,roles:['volta-auditor']});
  assert.equal(fetch.mock.callCount(),2);
});

test('unverified accounts, invalid cookies and untrusted request hosts are denied', async ({mock}) => {
  globalThis.netlifyIdentityContext = null;
  const fetch = mock.method(globalThis,'fetch',async () => Response.json({...user,confirmed_at:null}));
  assert.equal(await resolvePrincipal(new Request('https://untrusted.example.test/api/me'),context),null);
  assert.equal(await resolvePrincipal(request,{...context,cookies:{get:()=>undefined}}),null);
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(await resolvePrincipal(request,context),null);
  fetch.mock.mockImplementation(async () => Response.json({error:'Invalid session'},{status:401}));
  assert.equal(await resolvePrincipal(request,context),null);
});

test('site-protection pages and unavailable Identity endpoints do not become app sessions', async ({mock}) => {
  globalThis.netlifyIdentityContext = null;
  const fetch = mock.method(globalThis,'fetch',async () => new Response('<html>Login Redirect</html>',{status:401}));
  await assert.rejects(resolvePrincipal(request,context),/verification unavailable/);
  fetch.mock.mockImplementation(async () => new Response(null,{status:302,headers:{location:'https://untrusted.example.test/'}}));
  await assert.rejects(resolvePrincipal(request,context),/verification unavailable/);
});
