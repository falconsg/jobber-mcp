/**
 * The interactive half of connecting Claude: /authorize and /callback.
 *
 * Claude (the MCP client) is sent to /authorize. We show a consent page, then
 * hand the browser to "Sign in with Google". Google sends it back to /callback,
 * where we check the account against the allowlist and finish the grant.
 * Token, registration and metadata endpoints are served by workers-oauth-provider.
 */
import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';
import type { AuthProps, Env } from '../env';
import { consentPage, messagePage } from '../web/html';
import { randomToken } from '../crypto';
import { mayUseClaude } from './allowlist';
import { fetchGoogleUser, googleSignInUrl } from './google';

type HandlerEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

function redirect(location: string, headers: Headers = new Headers()): Response {
  headers.set('Location', location);
  return new Response(null, { status: 302, headers });
}

const callbackUrl = (request: Request) => `${new URL(request.url).origin}/callback`;

export const googleHandler: ExportedHandler<HandlerEnv> = {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/authorize' && request.method === 'GET') return await showConsent(request, env);
      if (pathname === '/authorize' && request.method === 'POST') return await handleConsent(request, env);
      if (pathname === '/callback' && request.method === 'GET') return await handleCallback(request, env);
      return new Response('Not found', { status: 404 });
    } catch (error) {
      return renderAuthError(error);
    }
  },
};

/** GET /authorize: validate the client's request, then ask for consent. */
async function showConsent(request: Request, env: HandlerEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  consent.headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(
    consentPage({
      clientName: details.clientName,
      clientDomain: details.clientDomain,
      redirectHost: details.redirectHost,
      redirectIsLoopback: details.redirectIsLoopback,
      handle: consent.handle,
    }),
    { headers: consent.headers },
  );
}

/** POST /authorize: on approval, start Google sign-in with PKCE. */
async function handleConsent(request: Request, env: HandlerEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = String(form.get('handle') ?? '');
  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(request, handle);
  const verifier = randomToken();
  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { verifier },
    headers: approved.headers,
  });
  const google = await googleSignInUrl(env, {
    redirectUri: callbackUrl(request),
    state,
    verifier,
  });
  return redirect(google, headers);
}

/** GET /callback: exchange Google's code, check the allowlist, finish the grant. */
async function handleCallback(request: Request, env: HandlerEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const params = new URL(request.url).searchParams;
  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);

  if (params.get('error') || !params.get('code')) {
    return redirect(authorizationErrorRedirect(original, 'access_denied'), headers);
  }

  const user = await fetchGoogleUser(env, String(params.get('code')), data.verifier, callbackUrl(request));
  if (!mayUseClaude(user.email, env)) {
    console.log(JSON.stringify({ event: 'sign_in_refused', user: user.email }));
    return messagePage(
      'Access not allowed',
      `${user.email} is not on the list of people who may use this server. Ask its owner to add you, then connect again.`,
      403,
    );
  }

  const props: AuthProps = { email: user.email };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: user.sub,
    metadata: { email: props.email },
    scope: original.scope,
    props,
  });
  console.log(JSON.stringify({ event: 'sign_in', user: props.email }));
  return redirect(redirectTo, headers);
}

/** Map OAuth errors to a redirect (when safe) or a local error page. */
function renderAuthError(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302); // client and redirect URI were validated
    return messagePage('Sign-in could not continue', `${error.description} Please start connecting again from Claude.`, 400);
  }
  if (error instanceof CimdFetchError) {
    return messagePage('Sign-in could not continue', 'The app asking for access could not be verified.', 400);
  }
  console.error(JSON.stringify({ event: 'auth_error', message: error instanceof Error ? error.message : 'unknown' }));
  return messagePage('Sign-in failed', 'Something went wrong while signing in. Please try again.', 500);
}
