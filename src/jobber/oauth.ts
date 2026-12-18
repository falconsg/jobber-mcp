/**
 * Jobber OAuth 2.0: authorization URL, code exchange and refresh.
 * https://developer.getjobber.com/docs/building_your_app/app_authorization/
 *
 * There is no scope parameter: what the app may do is chosen in Jobber's Developer Center.
 */
import { sha256 } from '../crypto';
import { type Fetcher, limitedJson } from '../http';
import { JobberError } from './errors';

export const JOBBER_OAUTH = {
  authorize: 'https://api.getjobber.com/api/oauth/authorize',
  token: 'https://api.getjobber.com/api/oauth/token',
} as const;

export interface AppCredentials {
  JOBBER_CLIENT_ID: string;
  JOBBER_CLIENT_SECRET: string;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
}

export async function authorizationUrl(app: AppCredentials, options: { redirectUri: string; state: string; verifier: string }): Promise<string> {
  const url = new URL(JOBBER_OAUTH.authorize);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: app.JOBBER_CLIENT_ID,
    redirect_uri: options.redirectUri,
    state: options.state,
    code_challenge: await sha256(options.verifier),
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

export type Grant =
  | { grant_type: 'authorization_code'; code: string; redirect_uri: string; code_verifier: string }
  | { grant_type: 'refresh_token'; refresh_token: string };

/** `sign_in_refused` means the code or refresh token is no good. Any other error may be temporary. */
export async function requestTokens(app: AppCredentials, grant: Grant, fetcher: Fetcher, now = Date.now()): Promise<Tokens> {
  let response: Response;
  let data: Record<string, unknown>;
  try {
    response = await fetcher(JOBBER_OAUTH.token, {
      method: 'POST',
      redirect: 'manual',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: app.JOBBER_CLIENT_ID, client_secret: app.JOBBER_CLIENT_SECRET, ...grant }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 400 || response.status === 401) {
      throw new JobberError('sign_in_refused', 'Jobber no longer accepts the saved connection. An approver can connect Jobber again on the approvals page', true);
    }
    data = await limitedJson(response);
  } catch (error) {
    if (error instanceof JobberError) throw error;
    throw new JobberError('sign_in_failed', 'Jobber sign-in did not answer. Try again in a moment', true);
  }
  const refreshToken = data.refresh_token ?? (grant.grant_type === 'refresh_token' ? grant.refresh_token : null);
  if (!response.ok || typeof data.access_token !== 'string' || typeof refreshToken !== 'string') {
    throw new JobberError('sign_in_failed', `Jobber sign-in failed (HTTP ${response.status}). Try again in a moment`, true);
  }
  if (data.warning) console.warn(JSON.stringify({ event: 'jobber_sign_in_warning', warning: String(data.warning).slice(0, 300) }));
  // Jobber's tokens last 60 minutes. It may leave expires_in out.
  const seconds = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
  return { accessToken: data.access_token, refreshToken, accessExpiresAt: now + seconds * 1000 };
}
