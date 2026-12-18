/**
 * The stored connection to one Jobber account.
 *
 * Tokens are sealed (AES-256-GCM) before they reach storage. Jobber gives a new
 * refresh token each time and ends the old one at once, so two refreshes at the
 * same moment could lose the connection. A lease in the Durable Object lets one
 * request refresh while the others wait.
 */
import { randomToken, seal, unseal } from '../crypto';
import type { Env } from '../env';
import type { Fetcher } from '../http';
import type { Vault } from '../vault/store';
import { JobberError } from './errors';
import { requestTokens, type Tokens } from './oauth';

export type JobberConfig = Pick<Env, 'JOBBER_CLIENT_ID' | 'JOBBER_CLIENT_SECRET' | 'JOBBER_API_VERSION' | 'TOKEN_ENCRYPTION_KEY'>;

const PURPOSE = 'jobber-tokens';
const REFRESH_WAITS_MS = [250, 500, 1000, 2000, 4000];

const notConnected = () =>
  new JobberError('not_connected', 'Jobber is not connected. An approver can connect it on the approvals page', true);

/** The account this server is connected to. */
export async function currentAccount(vault: Vault): Promise<{ id: string; name: string }> {
  const { status, accountId, accountName } = await vault.connection();
  if (status !== 'connected' || !accountId) throw notConnected();
  return { id: accountId, name: accountName ?? '' };
}

/** Finish "Connect Jobber": swap the code for tokens, see which account they belong to, and store them. */
export async function connectJobber(
  config: JobberConfig,
  vault: Vault,
  callback: { code: string; redirectUri: string; verifier: string },
  readAccount: (accessToken: string) => Promise<{ id: string; name: string }>,
  fetcher: Fetcher,
): Promise<{ id: string; name: string }> {
  const lease = randomToken();
  const locked = await vault.beginConnectionChange('connect', lease, Date.now());
  if (!locked) throw new JobberError('busy', 'Jobber is already connected, or a connection is in progress', true);
  try {
    const tokens = await requestTokens(
      config,
      { grant_type: 'authorization_code', code: callback.code, redirect_uri: callback.redirectUri, code_verifier: callback.verifier },
      fetcher,
    );
    const account = await readAccount(tokens.accessToken);
    const data = await seal(tokens, config.TOKEN_ENCRYPTION_KEY, PURPOSE);
    if (!(await vault.finishConnectionChange(lease, locked.revision, { data, status: 'connected', account }))) {
      throw new JobberError('busy', 'The Jobber connection changed while signing in. Try again', true);
    }
    return account;
  } catch (error) {
    // Authorizing again ended any earlier connection, so the old tokens are of no use.
    await vault.finishConnectionChange(lease, locked.revision, { data: null, status: 'needs_reconnect' });
    throw error;
  }
}

/**
 * A valid access token, refreshed when it has under a minute left or when Jobber
 * has just turned it down (`rejected`).
 */
export async function getAccessToken(config: JobberConfig, vault: Vault, fetcher: Fetcher, rejected?: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const { status, data } = await vault.connection();
    if (status !== 'connected' || !data) throw notConnected();
    const saved = await unseal<Tokens>(data, config.TOKEN_ENCRYPTION_KEY, PURPOSE);
    if (saved.accessExpiresAt > Date.now() + 60_000 && saved.accessToken !== rejected) return saved.accessToken;

    const lease = randomToken();
    const locked = await vault.beginConnectionChange('refresh', lease, Date.now());
    if (locked) return refresh(config, vault, lease, locked, fetcher, rejected);
    if (attempt >= REFRESH_WAITS_MS.length) {
      throw new JobberError('busy', 'The Jobber sign-in is being renewed. Try again in a moment', true);
    }
    await new Promise((resolve) => setTimeout(resolve, REFRESH_WAITS_MS[attempt]));
  }
}

async function refresh(
  config: JobberConfig,
  vault: Vault,
  lease: string,
  locked: { data: string | null; revision: number },
  fetcher: Fetcher,
  rejected?: string,
): Promise<string> {
  try {
    // Use the tokens that came with the lease: someone else may have refreshed since we looked.
    const latest = await unseal<Tokens>(String(locked.data), config.TOKEN_ENCRYPTION_KEY, PURPOSE);
    if (latest.accessExpiresAt > Date.now() + 60_000 && latest.accessToken !== rejected) {
      await vault.finishConnectionChange(lease, locked.revision, { data: locked.data, status: 'connected' });
      return latest.accessToken;
    }
    const tokens = await requestTokens(config, { grant_type: 'refresh_token', refresh_token: latest.refreshToken }, fetcher);
    // Save before use: Jobber has already ended the old refresh token.
    const data = await seal(tokens, config.TOKEN_ENCRYPTION_KEY, PURPOSE);
    if (!(await vault.finishConnectionChange(lease, locked.revision, { data, status: 'connected' }))) throw notConnected();
    return tokens.accessToken;
  } catch (error) {
    // After a refusal someone has to connect again. After silence, the old token may still work, so keep it and let the next request try.
    const refused = error instanceof JobberError && error.code === 'sign_in_refused';
    await vault.finishConnectionChange(lease, locked.revision, { data: locked.data, status: refused ? 'needs_reconnect' : 'connected' });
    throw error;
  }
}
