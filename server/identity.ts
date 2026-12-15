import { getUser } from '@netlify/identity';
import type { Context } from '@netlify/functions';
import type { Principal } from './security.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function confirmedPrincipal(id: unknown, email: unknown, confirmedAt: unknown, roles: unknown): Principal | null {
  if (typeof id !== 'string' || !uuid.test(id) || typeof email !== 'string' || !email || typeof confirmedAt !== 'string' || !confirmedAt) return null;
  return {id, email, roles:Array.isArray(roles) ? roles.filter(role => typeof role === 'string') : []};
}

export async function resolvePrincipal(request: Request, context: Context): Promise<Principal | null> {
  const jwt = context.cookies?.get('nf_jwt');
  if (!jwt) return null;
  const identity = await getUser();
  const principal = identity && confirmedPrincipal(identity.id, identity.email, identity.confirmedAt, identity.roles);
  if (principal) return principal;

  const origin = new URL(request.url);
  const deployedUrls = [context.site?.url, process.env.URL, process.env.DEPLOY_URL, process.env.DEPLOY_PRIME_URL];
  if (context.deploy?.id && context.site?.name) deployedUrls.push(`https://${context.deploy.id}--${context.site.name}.netlify.app`);
  if (origin.protocol !== 'https:' || origin.port || !deployedUrls.some(value => value && new URL(value).hostname === origin.hostname)) return null;

  const headers = new Headers({Authorization:`Bearer ${jwt}`});
  const siteCookies = request.headers.get('cookie')?.split(';').filter(cookie => !/^\s*nf_(jwt|refresh)=/.test(cookie)).join(';');
  if (siteCookies?.trim()) headers.set('cookie',siteCookies);
  const response = await fetch(new URL('/.netlify/identity/user',origin), {
    headers, redirect:'manual', cache:'no-store', signal:AbortSignal.timeout(5000),
  });
  const isJson = response.headers.get('content-type')?.includes('application/json');
  if (isJson && [400,401,403,404,422].includes(response.status)) return null;
  if (!response.ok || !isJson) throw new Error('Identity session verification unavailable.');
  const user = await response.json();
  return confirmedPrincipal(user?.id, user?.email, user?.confirmed_at, user?.app_metadata?.roles);
}
