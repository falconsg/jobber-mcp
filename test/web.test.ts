/** The approvals page, as a browser would use it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoConnect, type DemoEnvironment, demoEnvironment, JORDAN, MORGAN } from '../demo/environment';
import { demoDay } from '../demo/fake-jobber';
import { sha256 } from '../src/crypto';
import type { Env } from '../src/env';
import { mcpApiHandler } from '../src/mcp/handler';
import { webHandler } from '../src/web/router';

const ORIGIN = 'https://jobs.example.com';
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
let demo: DemoEnvironment;
let googleUser: Record<string, unknown>;

beforeEach(async () => {
  demo = await demoEnvironment();
  googleUser = { sub: '1', email: MORGAN, email_verified: true };
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (input === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'google' });
    if (input === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json(googleUser);
    return demo.jobber.fetch(input, init);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A browser with a cookie jar. */
class Browser {
  private readonly cookies = new Map<string, string>();

  async request(path: string, init: RequestInit = {}, env: Env = demo.env): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    const response = await webHandler.fetch(new Request(ORIGIN + path, { ...init, headers }), env as never, ctx);
    for (const cookie of response.headers.getSetCookie()) {
      expect(cookie).toMatch(/^__Host-.+; Path=\/; .*Secure; HttpOnly; SameSite=Lax$/);
      const [name, value] = cookie.split(';')[0].split(/=(.*)/s);
      if (value) this.cookies.set(name, value);
      else this.cookies.delete(name);
    }
    return response;
  }

  cookie(name: string): string {
    return this.cookies.get(name) ?? '';
  }

  async signIn(): Promise<Response> {
    const google = new URL((await this.request('/login')).headers.get('Location')!);
    expect(google.origin).toBe('https://accounts.google.com');
    return this.request(`/login/callback?code=c&state=${google.searchParams.get('state')}`);
  }

  async page(): Promise<string> {
    return (await this.request('/approvals')).text();
  }

  /** Submit a form from the page, with its hidden fields. */
  async post(path: string, fields: Record<string, string> = {}, origin = ORIGIN): Promise<Response> {
    const html = await this.page();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const seen = new RegExp(`name="id" value="${fields.id}"><input type="hidden" name="seen" value="([^"]+)"`).exec(html)?.[1] ?? '';
    const body = new URLSearchParams({ csrf, seen, ...fields }).toString();
    return this.request(path, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(body.length) },
      body,
    });
  }
}

const proposeMove = async (title = 'Drain cleaning', day = demoDay(1)) =>
  (await demo.services.proposals.propose({ kind: 'move', visit_id: demo.jobber.visit(title).id, start: `${day}T13:00`, end: `${day}T15:00` }, JORDAN)).proposal.id;
const signedIn = async () => {
  const browser = new Browser();
  expect((await browser.signIn()).headers.get('Location')).toBe('/approvals');
  return browser;
};

describe('who gets in', () => {
  it('needs a sign-in by someone on the approver list with a verified email', async () => {
    expect((await new Browser().request('/approvals')).headers.get('Location')).toBe('/login');
    googleUser.email = JORDAN; // may use Claude, may not approve
    expect((await new Browser().signIn()).status).toBe(403);
    googleUser = { sub: '1', email: MORGAN, email_verified: false };
    expect((await new Browser().signIn()).status).toBe(500);
  });

  it('refuses a callback with the wrong state', async () => {
    const browser = new Browser();
    await browser.request('/login');
    expect((await browser.request('/login/callback?code=c&state=wrong')).status).toBe(400);
  });

  it('checks the lists again on every request', async () => {
    const browser = await signedIn();
    expect((await browser.request('/approvals')).status).toBe(200);
    expect((await browser.request('/approvals', {}, { ...demo.env, APPROVER_EMAILS: '' })).headers.get('Location')).toBe('/login');

    const ask = (env: Env) => mcpApiHandler.fetch(new Request(`${ORIGIN}/mcp`, { method: 'POST' }), env, { ...ctx, props: { email: JORDAN } } as never);
    expect((await ask({ ...demo.env, ALLOWED_EMAILS: MORGAN })).status).toBe(403);
    expect((await ask(demo.env)).status).not.toBe(403);
  });

  it('names settings that are missing, and nothing more', async () => {
    const response = await new Browser().request('/approvals', {}, { ...demo.env, TIMEZONE: 'Denver', JOBBER_CLIENT_SECRET: '' });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('JOBBER_CLIENT_SECRET, TIMEZONE');
  });
});

describe('deciding', () => {
  it('shows the clash and the effect on the client, then approves', async () => {
    const id = await proposeMove();
    const browser = await signedIn();
    const html = await browser.page();
    expect(html).toContain('Casey Sample is already booked then');
    expect(html).toContain('automatic visit reminders');
    expect(html).toContain('Approve and move visit anyway');
    const after = await (await browser.post('/approvals/decide', { id, decision: 'approve' })).text();
    expect(after).toContain('role="status"><p>Done in Jobber: visit on job 2101');
    expect(demo.jobber.changes).toHaveLength(1);
  });

  it('does not accept an approval from a page without the warning', async () => {
    const id = await proposeMove();
    const response = await (await signedIn()).post('/approvals/decide', { id, decision: 'approve', seen: '' });
    expect(await response.text()).toContain('The warnings are different');
    expect(demo.jobber.changes).toHaveLength(0);
  });

  it('refuses forms from other sites, without the token, or too large', async () => {
    const id = await proposeMove();
    const browser = await signedIn();
    const form = { id, decision: 'approve' };
    expect((await browser.post('/approvals/decide', form, 'https://evil.example')).status).toBe(403);
    expect((await browser.post('/approvals/decide', { ...form, csrf: 'guess' })).status).toBe(403);
    expect((await browser.post('/approvals/decide', { ...form, more: 'x'.repeat(5000) })).status).toBe(403);
    expect((await browser.request(`/approvals/decide?id=${id}&decision=approve`)).headers.get('Location')).toBe('/approvals');
    expect(demo.jobber.changes).toHaveLength(0);
  });

  it('says so when the session ended while the page was open', async () => {
    const id = await proposeMove();
    const browser = await signedIn();
    await demo.vault.endSession(await sha256(browser.cookie('__Host-session')));
    const response = await browser.request('/approvals/decide', { method: 'POST', body: new URLSearchParams({ id, decision: 'approve' }) });
    expect(response.status).toBe(401);
    expect(await response.text()).toContain('nothing was changed');
  });

  it('rejects', async () => {
    const id = await proposeMove();
    const browser = await signedIn();
    expect((await browser.post('/approvals/decide', { id, decision: 'reject' })).headers.get('Location')).toBe('/approvals?m=rejected');
    expect((await browser.post('/approvals/decide', { id, decision: 'reject' })).headers.get('Location')).toBe('/approvals?m=gone');
  });

  it('walks a person through a change with an unknown outcome', async () => {
    const id = await proposeMove();
    const browser = await signedIn();
    demo.jobber.trouble = 'saved_but_no_answer';
    const html = await (await browser.post('/approvals/decide', { id, decision: 'approve' })).text();
    expect(html).toContain('This may or may not be in Jobber.');
    expect(html).toContain('look for the visit at its new time');
    expect((await browser.post('/approvals/resolve', { id, decision: 'found' })).headers.get('Location')).toBe('/approvals?m=resolved');
    expect(await browser.page()).toContain('Checked in Jobber by hand');
  });

  it('shows text from Jobber as text', async () => {
    demo.jobber.visit('Drain cleaning').title = '<img src=x onerror=alert(1)>';
    await proposeMove('<img src=x onerror=alert(1)>');
    const response = await (await signedIn()).request('/approvals');
    expect(await response.text()).not.toContain('<img');
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
  });
});

describe('the Jobber connection', () => {
  const connect = async (browser: Browser, code = 'demo-code') => {
    const jobber = new URL((await browser.post('/jobber/connect')).headers.get('Location')!);
    expect(jobber.origin).toBe('https://api.getjobber.com');
    expect(jobber.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/jobber/callback`);
    return browser.request(`/jobber/callback?code=${code}&state=${jobber.searchParams.get('state')}`);
  };

  it('is made by an approver and shows which account it is', async () => {
    demo = await demoEnvironment({}, { connected: false });
    const browser = await signedIn();
    expect(await browser.page()).toContain('Connect Jobber');
    expect((await connect(browser, 'wrong')).headers.get('Location')).toBe('/approvals?m=connect_failed');
    expect((await connect(browser)).headers.get('Location')).toBe('/approvals?m=connected');
    expect(await browser.page()).toContain('Larkspur Home Services in Jobber');
  });

  it('cannot be finished from another browser', async () => {
    demo = await demoEnvironment({}, { connected: false });
    const [mine, other] = [await signedIn(), await signedIn()];
    const state = new URL((await mine.post('/jobber/connect')).headers.get('Location')!).searchParams.get('state');
    expect((await other.request(`/jobber/callback?code=demo-code&state=${state}`)).headers.get('Location')).toBe('/approvals?m=connect_failed');
  });

  it('ends on both sides, keeps the proposals, and can be made again', async () => {
    const id = await proposeMove();
    const browser = await signedIn();
    const token = (await demo.vault.connection()).data;
    expect((await browser.post('/jobber/disconnect')).headers.get('Location')).toBe('/approvals?m=disconnected');
    expect(demo.jobber.requests.at(-1)!.name).toBe('AppDisconnect');
    expect((await demo.vault.connection()).data).toBeNull();
    expect(token).not.toBeNull();
    await demoConnect(demo);
    expect(await browser.page()).toContain(id);
  });

  it('is removed here even when Jobber does not confirm', async () => {
    const browser = await signedIn();
    demo.jobber.hidden.add('appDisconnect');
    expect((await browser.post('/jobber/disconnect')).headers.get('Location')).toBe('/approvals?m=disconnect_unconfirmed');
    expect((await demo.vault.connection()).status).toBe('disconnected');
  });
});
