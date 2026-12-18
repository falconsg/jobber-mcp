/** "Sign in with Google" with PKCE. Identity only: no access to anyone's Google data is requested. */
import { sha256 } from '../crypto';
import type { Env } from '../env';
import { defaultFetcher, limitedJson } from '../http';

export interface GoogleUser {
  /** Google's stable account id. */
  sub: string;
  /** Verified by Google, in lower case. */
  email: string;
}

export async function googleSignInUrl(
  env: Env,
  options: { redirectUri: string; state: string; verifier: string },
): Promise<string> {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: 'openid email',
    state: options.state,
    code_challenge: await sha256(options.verifier),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return url.href;
}

/** Exchange the code and read who signed in. Google's token is used once and not stored. */
export async function fetchGoogleUser(env: Env, code: string, verifier: string, redirectUri: string): Promise<GoogleUser> {
  const tokenResponse = await defaultFetcher('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokenResponse.ok) throw new Error(`Google token exchange failed (${tokenResponse.status})`);
  const { access_token } = await limitedJson<{ access_token?: string }>(tokenResponse);
  if (!access_token) throw new Error('Google token exchange returned no access token');

  const userResponse = await defaultFetcher('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${access_token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!userResponse.ok) throw new Error(`Google userinfo failed (${userResponse.status})`);
  const user = await limitedJson<{ sub?: string; email?: string; email_verified?: boolean }>(userResponse);
  if (!user.sub || !user.email || user.email_verified !== true) throw new Error('Google returned no verified email');
  return { sub: user.sub, email: user.email.toLowerCase() };
}
