/** Google sign-in for the approvals page. */
import { mayApprove } from '../auth/allowlist';
import { fetchGoogleUser, googleSignInUrl } from '../auth/google';
import type { Env } from '../env';
import { rateLimiterFor } from '../rate-limit';
import type { Vault } from '../vault/store';
import { createSession } from './approvals';
import { clearCookie, openFlow, redirect, startFlow } from './cookies';
import { messagePage } from './html';

const again = { href: '/login', label: 'Sign in again' };

export async function handleLogin(request: Request, env: Env, vault: Vault): Promise<Response> {
  const url = new URL(request.url);
  const redirectUri = `${url.origin}/login/callback`;

  if (url.pathname === '/login') {
    const visitor = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    if (!(await rateLimiterFor(env.RATE_LIMITER)(`login:${visitor}`))) {
      return messagePage('Please wait', 'Too many sign-in attempts. Try again in a minute.', 429);
    }
    const flow = await startFlow(env, 'login');
    return redirect(await googleSignInUrl(env, { redirectUri, state: flow.state, verifier: flow.verifier }), [flow.cookie]);
  }

  const flow = await openFlow(request, env, 'login');
  const code = url.searchParams.get('code');
  if (!flow || !code) return messagePage('Sign-in did not finish', 'It was cancelled or took too long.', 400, again);

  const user = await fetchGoogleUser(env, code, flow.verifier, redirectUri);
  if (!mayApprove(user.email, env)) {
    console.log(JSON.stringify({ event: 'approver_sign_in_refused', user: user.email }));
    return messagePage('You cannot approve here', `${user.email} is not on this server's list of approvers.`, 403, again);
  }
  await vault.addAudit(Date.now(), user.email, 'signed in', null);
  return redirect('/approvals', [await createSession(vault, user.email), clearCookie(flow.cookieName)]);
}
