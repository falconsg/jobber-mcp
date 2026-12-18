/**
 * Routes for the approvals page. Every request needs a session whose email is on
 * the approver list right now; every change also needs the session's form token
 * and must come from this site.
 */
import { mayApprove } from '../auth/allowlist';
import { randomToken, sameSecret, sha256 } from '../crypto';
import type { Env } from '../env';
import { connectJobber, getAccessToken } from '../jobber/connection';
import { DISCONNECT, READS } from '../jobber/documents';
import { JobberError } from '../jobber/errors';
import { authorizationUrl } from '../jobber/oauth';
import { warningsSeen } from '../proposals/service';
import type { Services } from '../services';
import type { Vault } from '../vault/store';
import { approvalsPage } from './approvals-page';
import { clearCookie, openFlow, readCookie, redirect, setCookie, startFlow } from './cookies';
import { htmlResponse, messagePage } from './html';

const SESSION_COOKIE = '__Host-session';
const SESSION_SECONDS = 8 * 3600;
const MAX_FORM_BYTES = 4096;

const MESSAGES: Record<string, string> = {
  rejected: 'Rejected. Nothing was changed in Jobber.',
  resolved: 'Thanks, that is settled.',
  connected: 'Jobber is connected. Check that the account name below is the right one.',
  disconnected: 'Jobber is disconnected.',
  disconnect_unconfirmed: 'The connection was removed here, but Jobber did not confirm. Also disconnect the app in Jobber, under Apps.',
  connect_failed: 'Jobber could not be connected. Please try again. The server log has the reason.',
  gone: 'That proposal was already decided.',
};

/** Start a browser session. Only the hash of the session id is stored. */
export async function createSession(vault: Vault, email: string, now = Date.now()): Promise<string> {
  const id = randomToken();
  await vault.createSession(await sha256(id), email, randomToken(), now + SESSION_SECONDS * 1000, now);
  return setCookie(SESSION_COOKIE, id, SESSION_SECONDS);
}

interface Session {
  idHash: string;
  email: string;
  csrf: string;
}

async function currentSession(request: Request, env: Env, vault: Vault): Promise<Session | null> {
  const id = readCookie(request, SESSION_COOKIE);
  if (!id) return null;
  const idHash = await sha256(id);
  const session = await vault.session(idHash, Date.now());
  return session && mayApprove(session.email, env) ? { ...session, idHash } : null;
}

async function checkedForm(request: Request, session: Session): Promise<FormData | null> {
  if (request.headers.get('Origin') !== new URL(request.url).origin) return null;
  if (!(Number(request.headers.get('Content-Length') ?? Number.NaN) <= MAX_FORM_BYTES)) return null;
  const form = await request.formData();
  return (await sameSecret(String(form.get('csrf') ?? ''), session.csrf)) ? form : null;
}

const back = (message?: string) => redirect(`/approvals${message ? `?m=${message}` : ''}`);

export const APPROVAL_PATHS = [
  '/approvals', '/approvals/decide', '/approvals/resolve', '/jobber/connect', '/jobber/callback', '/jobber/disconnect', '/logout',
];

export type Background = Pick<ExecutionContext, 'waitUntil'>;

export async function handleApprovals(request: Request, env: Env, services: Services, background: Background): Promise<Response> {
  const { vault, proposals } = services;
  const url = new URL(request.url);
  const session = await currentSession(request, env, vault);
  if (!session && request.method === 'GET') return redirect('/login');
  if (!session) {
    // Not a redirect: the page's own security policy stops a form from ending up at Google.
    return messagePage('Please sign in again', 'You were signed out, so nothing was changed.', 401, { href: '/login', label: 'Sign in' });
  }

  if (request.method === 'GET') {
    if (url.pathname === '/approvals') return show(env, services, session, MESSAGES[url.searchParams.get('m') ?? '']);
    if (url.pathname === '/jobber/callback') return jobberCallback(request, env, services, session);
    return back();
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const form = await checkedForm(request, session);
  if (!form) {
    return messagePage('Please try again', 'This form has expired. Nothing was changed.', 403, { href: '/approvals', label: 'Back to approvals' });
  }
  const id = String(form.get('id') ?? '');
  const decision = form.get('decision');

  switch (url.pathname) {
    case '/approvals/decide': {
      if (decision === 'reject') return back((await proposals.reject(id, session.email)) ? 'rejected' : 'gone');
      if (decision !== 'approve') return back();
      const work = proposals.approve(id, session.email, String(form.get('seen') ?? ''));
      background.waitUntil(work); // finish even if the person closes the page or clicks twice
      return show(env, services, session, (await work).message);
    }
    case '/approvals/resolve': {
      if (decision !== 'found' && decision !== 'missing') return back();
      const done = await proposals.resolve(id, decision === 'found', session.email);
      return done ? back('resolved') : show(env, services, session, 'It is still being sent, or was already settled. If it stays here, try again in two minutes.');
    }
    case '/jobber/connect': {
      const flow = await startFlow(env, `jobber:${session.idHash}`);
      const redirectUri = `${url.origin}/jobber/callback`;
      return redirect(await authorizationUrl(env, { redirectUri, state: flow.state, verifier: flow.verifier }), [flow.cookie]);
    }
    case '/jobber/disconnect': {
      const confirmed = await disconnect(env, services);
      await vault.addAudit(Date.now(), session.email, 'disconnected Jobber', null);
      return back(confirmed ? 'disconnected' : 'disconnect_unconfirmed');
    }
    case '/logout':
      await vault.endSession(session.idHash);
      return redirect('/', [clearCookie(SESSION_COOKIE)]);
    default:
      return back();
  }
}

async function show(env: Env, services: Services, session: Session, message?: string): Promise<Response> {
  const [connection, proposals, audit] = await Promise.all([
    services.vault.connection(),
    services.proposals.list(),
    services.vault.audit(30),
  ]);
  return htmlResponse(
    approvalsPage({
      email: session.email,
      csrf: session.csrf,
      connection: connection.status,
      accountName: connection.accountName,
      changesEnabled: services.proposals.changesEnabled,
      timezone: env.TIMEZONE,
      proposals: await Promise.all(proposals.map(async (proposal) => ({ ...proposal, seen: await warningsSeen(proposal.warnings) }))),
      audit,
      message,
    }),
  );
}

async function jobberCallback(request: Request, env: Env, { vault, fetcher, api }: Services, session: Session): Promise<Response> {
  const url = new URL(request.url);
  const flow = await openFlow(request, env, `jobber:${session.idHash}`);
  const code = url.searchParams.get('code');
  // Always leave this URL at once: it carries a one-time code.
  if (!flow || !code) return redirect('/approvals?m=connect_failed', [clearCookie(flow?.cookieName)]);
  try {
    const account = await connectJobber(
      env,
      vault,
      { code, redirectUri: `${url.origin}/jobber/callback`, verifier: flow.verifier },
      async (token) => {
        const { account } = await api.once(token, READS.account);
        return { id: String(account.id), name: String(account.name) };
      },
      fetcher,
    );
    await vault.addAudit(Date.now(), session.email, 'connected Jobber', account.name);
    return redirect('/approvals?m=connected', [clearCookie(flow.cookieName)]);
  } catch (error) {
    console.error(JSON.stringify({ event: 'connect_failed', reason: error instanceof JobberError ? error.message : 'unknown' }));
    return redirect('/approvals?m=connect_failed', [clearCookie(flow.cookieName)]);
  }
}

/** Forget the tokens whatever happens, and tell Jobber. Returns whether Jobber confirmed. */
async function disconnect(env: Env, { vault, fetcher, api }: Services): Promise<boolean> {
  const token = await getAccessToken(env, vault, fetcher).catch(() => null);
  await vault.disconnect();
  if (!token) return false;
  try {
    const { appDisconnect } = await api.once(token, DISCONNECT);
    return !appDisconnect?.userErrors?.length;
  } catch {
    return false;
  }
}
