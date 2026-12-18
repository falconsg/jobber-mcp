/** The connection to Jobber: sign-in, refresh, errors, limits. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoConnect, type DemoEnvironment, demoEnvironment } from '../demo/environment';
import { DEMO_ACCOUNT, demoDay, gid, TEAM } from '../demo/fake-jobber';
import type { Fetcher } from '../src/http';
import { JobberApi } from '../src/jobber/api';
import { JobberClient, safeLink } from '../src/jobber/client';
import { getAccessToken } from '../src/jobber/connection';
import { authorizationUrl } from '../src/jobber/oauth';
import { buildServices } from '../src/services';

let demo: DemoEnvironment;
beforeEach(async () => {
  demo = await demoEnvironment();
});
afterEach(() => vi.restoreAllMocks());

const token = (rejected?: string) => getAccessToken(demo.env, demo.vault, demo.jobber.fetch, rejected);
const page = { first: 10 };
/** The same server, with Jobber answering as `fetcher` says. */
const clientWith = (fetcher: Fetcher) => new JobberClient(new JobberApi(demo.env, demo.vault, fetcher, async () => {}));
const answering = (body: object, status = 200) => clientWith(async () => Response.json(body, { status }));

describe('connecting', () => {
  it('sends an admin to Jobber with a state and a PKCE challenge, and no scopes', async () => {
    const url = new URL(await authorizationUrl(demo.env, { redirectUri: 'https://a.example/jobber/callback', state: 's', verifier: 'v' }));
    expect(url.origin + url.pathname).toBe('https://api.getjobber.com/api/oauth/authorize');
    expect([...url.searchParams.keys()].sort()).toEqual(['client_id', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'response_type', 'state']);
  });

  it('stores the account and only encrypted tokens', async () => {
    const saved = await demo.vault.connection();
    expect(saved).toMatchObject({ status: 'connected', accountId: DEMO_ACCOUNT.id, accountName: DEMO_ACCOUNT.name });
    expect(saved.data).toMatch(/^v1\./);
    expect(saved.data).not.toContain(await token());
  });

  it('does not replace a working connection', async () => {
    await expect(demoConnect(demo)).rejects.toThrow('already connected');
  });

  it('says to connect first', async () => {
    demo = await demoEnvironment({}, { connected: false });
    await expect(demo.services.jobber.clients(undefined, page)).rejects.toThrow('not connected');
  });
});

describe('the one-time refresh token', () => {
  it('is used once when many requests need a new token at the same moment', async () => {
    const old = await token();
    const tokens = await Promise.all(Array.from({ length: 5 }, () => token(old)));
    expect(new Set(tokens).size).toBe(1);
    expect(tokens[0]).not.toBe(old);
    expect(demo.jobber.refreshes).toBe(1);
  });

  it('is used when Jobber ends an access token early', async () => {
    demo.jobber.expireAccessToken();
    expect((await demo.services.jobber.clients(undefined, page)).rows).toHaveLength(3);
    expect(demo.jobber.refreshes).toBe(1);
  });

  it('asks for a new connection when Jobber refuses it', async () => {
    const refuse: Fetcher = async () => new Response('The provided refresh token is not valid.', { status: 401 });
    await expect(getAccessToken(demo.env, demo.vault, refuse, await token())).rejects.toThrow('no longer accepts');
    expect((await demo.vault.connection()).status).toBe('needs_reconnect');
    await demoConnect(demo);
    expect((await demo.vault.connection()).status).toBe('connected');
  });

  it('is kept when Jobber does not answer, and works the next time', async () => {
    const old = await token();
    const silent: Fetcher = async () => { throw new TypeError('network'); };
    await expect(getAccessToken(demo.env, demo.vault, silent, old)).rejects.toThrow('did not answer');
    expect(await token(old)).not.toBe(old);
  });
});

describe('reading', () => {
  it('sends the API version and only fields Jobber has', async () => {
    const { jobber } = demo.services;
    const { jobs, quotes, visits, invoices } = demo.jobber;
    const ms = Date.parse(`${demoDay()}T00:00Z`);
    await jobber.clients('a', page);
    await jobber.quotes({ status: 'approved', clientId: quotes[0].client.id }, page);
    await jobber.quote(quotes[0].id);
    await jobber.jobs({ status: 'upcoming' }, page);
    await jobber.job(jobs[0].id);
    await jobber.jobVisits(jobs[0].id, page);
    await jobber.visits({ from: ms, to: ms + 1e8, assignedTo: TEAM.casey.id }, page);
    await jobber.visit(visits[0].id);
    await jobber.invoice(invoices[0].id);
    await jobber.team(page);
    await jobber.schedule([TEAM.casey.id], ms, ms + 1e8);
    expect(new Set(demo.jobber.requests.map((r) => r.version))).toEqual(new Set(['2026-11-26']));
    expect(new Set(demo.jobber.requests.map((r) => r.name)).size).toBe(12); // these, and the account when connecting
  });

  it('stays far below the cost of 10,000 that Jobber allows, even with the largest pages', async () => {
    const { jobber } = demo.services;
    const largest = { first: 25 };
    await jobber.visits({ from: 0, to: 1 }, largest);
    await jobber.jobVisits(demo.jobber.jobs[0].id, largest);
    await jobber.jobs({}, largest);
    await jobber.job(demo.jobber.jobs[0].id);
    await jobber.schedule([TEAM.casey.id], 0, 1);
    expect(Math.max(...demo.jobber.requests.map((r) => r.cost))).toBeLessThan(2_500);
  });

  it('goes through pages', async () => {
    const first = await demo.services.jobber.clients(undefined, { first: 2 });
    const second = await demo.services.jobber.clients(undefined, { first: 2, after: first.next! });
    expect([first.rows.length, second.rows.length, second.next]).toEqual([2, 1, null]);
  });

  it('waits as long as the query budget needs, and no longer than 15 seconds', async () => {
    demo.jobber.budget = 0;
    await demo.services.jobber.job(demo.jobber.jobs[0].id);
    expect(demo.waits).toHaveLength(1);
    expect(demo.waits[0]).toBeGreaterThan(1_000);
    expect(demo.waits[0]).toBeLessThan(5_000);

    const extensions = { cost: { requestedQueryCost: 9_000, throttleStatus: { currentlyAvailable: 0, restoreRate: 500 } } };
    const throttled = answering({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions });
    await expect(throttled.clients(undefined, page)).rejects.toThrow('request limit');
    await expect(answering({}, 429).clients(undefined, page)).rejects.toThrow('request limit');
  });

  it('names the missing permission instead of showing an empty list', async () => {
    demo.jobber.hidden.add('quotes');
    await expect(demo.services.jobber.quotes({ status: 'approved' }, page)).rejects.toThrow('Jobber hid "quotes"');
  });

  it('does not use an answer that has gaps', async () => {
    const partial = answering({ data: { job: { id: 'x' } }, errors: [{ message: 'The field invoices on an object of type Job was hidden due to permissions', path: ['job', 'invoices'] }] });
    await expect(partial.job('x')).rejects.toThrow('job.invoices');
  });

  it('says when an id is unknown', async () => {
    await expect(demo.services.jobber.quote(gid('Quote', 1))).rejects.toThrow('no quote with that id');
  });

  it('logs when the API version is getting old', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await answering({ data: { clients: { nodes: [] } }, extensions: { versioning: { warning: 'Version 2025-04-16 ends soon' } } }).clients(undefined, page);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('2025-04-16 ends soon'));
  });

  it('only links to Jobber', () => {
    expect(safeLink('https://secure.getjobber.com/quotes/1')).toBe('https://secure.getjobber.com/quotes/1');
    for (const bad of ['javascript:alert(1)', 'http://secure.getjobber.com/', 'https://getjobber.com.evil.example/', null]) expect(safeLink(bad)).toBeNull();
  });
});

describe('what an answer to a change means', () => {
  const hidden = { message: 'The field jobCreate on an object of type Mutation was hidden due to permissions', path: ['jobCreate'] };
  it.each<[string, boolean, object, number?]>([
    ['refused by a rule', true, { data: { jobCreate: { job: null, userErrors: [{ message: 'No.', path: [] }] } } }],
    ['unknown field', true, { errors: [{ message: "Field 'x' doesn't exist" }] }],
    ['no permission', true, { data: null, errors: [hidden] }],
    ['throttled', true, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] }],
    ['HTTP 401', true, {}, 401],
    ['HTTP 429', true, {}, 429],
    ['HTTP 500', false, {}, 500],
    ['HTTP 408', false, {}, 408],
    ['error after it ran', false, { data: null, errors: [{ message: 'Internal error', path: ['jobCreate'] }] }],
    ['a job it cannot show', false, { data: null, errors: [{ message: 'The field job was hidden due to permissions', path: ['jobCreate', 'job'] }] }],
    ['saved with a complaint', false, { data: { jobCreate: { job: { id: 'j' }, userErrors: [{ message: 'Hm.', path: [] }] } } }],
    ['empty', false, { data: {} }],
  ])('%s: certainly nothing saved = %s', async (_, definite, body, status) => {
    await expect(answering(body, status).createJob({ input: {} })).rejects.toMatchObject({ definite });
  });

  it('sends a change once, even when the first try gets no answer', async () => {
    let tries = 0;
    const client = clientWith(async () => {
      tries++;
      throw new TypeError('network');
    });
    await expect(client.createJob({ input: {} })).rejects.toMatchObject({ definite: false });
    expect(tries).toBe(1);
  });
});

it('keeps proposals of one Jobber account away from another', async () => {
  const draft = { kind: 'job', quote_id: demo.jobber.quotes[0].id } as const;
  const { proposal } = await demo.services.proposals.propose(draft, 'jordan@example.com');
  await demo.vault.disconnect();
  const lease = (await demo.vault.beginConnectionChange('connect', 'other', Date.now()))!;
  await demo.vault.finishConnectionChange('other', lease.revision, { data: null, status: 'connected', account: { id: 'other', name: 'Other company' } });
  const { proposals } = buildServices(demo.env, demo.vault, demo.jobber.fetch);
  expect(await proposals.list()).toEqual([]);
  expect((await proposals.approve(proposal.id, 'morgan@example.com', '')).outcome).toBe('not_pending');
  expect(await proposals.reject(proposal.id, 'morgan@example.com')).toBe(false);
});
