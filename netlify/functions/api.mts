import type { Config, Context } from '@netlify/functions';
import serverless from 'serverless-http';
import { app } from '../../server/api.ts';
import { resolvePrincipal } from '../../server/identity.ts';
import { providerWebhookPath } from '../../server/payment-provider.ts';

const handleExpress = serverless(app);
export const config: Config = {path:['/api/*'], preferStatic:false};

export default async function api(request: Request, context: Context) {
  const url = new URL(request.url);
  const webhook = url.pathname === '/api/payments/webhook' || providerWebhookPath.test(url.pathname);
  const publicStatus = url.pathname === '/api/status' && request.method === 'GET';
  const respond = (status: number, error: string) => Response.json({error}, {status, headers:{'Cache-Control':'no-store'}});
  if (!['GET','HEAD','POST'].includes(request.method)) return respond(405, 'Method not allowed.');
  if (!webhook && !['GET','HEAD'].includes(request.method) && request.headers.get('origin') !== url.origin) return respond(403, 'Cross-origin request refused.');
  if (Number(request.headers.get('content-length') ?? 0) > 24576) return respond(413, 'Request is too large.');
  const body = Buffer.from(await request.arrayBuffer());
  if (body.length > 24576) return respond(413, 'Request is too large.');
  let actor = null;
  if (!webhook && !publicStatus) {
    try { actor = await resolvePrincipal(request,context); }
    catch { return respond(503, 'VOLTA could not verify your session right now. Please try again.'); }
    if (!actor) return respond(401, 'Sign in with a confirmed account.');
  }
  const result = await handleExpress({version:'2.0', rawPath:url.pathname, rawQueryString:url.search.slice(1), headers:Object.fromEntries(request.headers),
    requestContext:{requestId:context.requestId, http:{method:request.method, sourceIp:context.ip}}, body:body.toString('base64'), isBase64Encoded:true,
    voltaActor:actor, voltaProduction:context.deploy?.context === 'production' && context.deploy.published === true,
    voltaSandbox:context.deploy?.context === 'deploy-preview' || context.deploy?.context === 'dev'}, {}) as {
      headers:Record<string, string>; body:string; statusCode:number; isBase64Encoded:boolean;
    };
  const headers = new Headers(result.headers);
  headers.delete('content-length');
  return new Response(result.isBase64Encoded ? Buffer.from(result.body, 'base64') : result.body, {status:result.statusCode, headers});
}
