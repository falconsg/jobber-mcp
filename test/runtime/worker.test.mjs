/**
 * The built Worker in Cloudflare's own runtime (workerd, through Miniflare), with
 * a real Durable Object and KV. Only Google and Jobber are replaced.
 *
 *   connect Jobber -> connect Claude over OAuth -> read -> propose -> approve in the browser -> read back
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const ORIGIN = 'https://jobs.example.com';
const JORDAN = 'jordan@example.com';
const MORGAN = 'morgan@example.com';
const id = (type, number) => Buffer.from(`gid://Jobber/${type}/${number}`).toString('base64');
const hasNoMore = { pageInfo: { hasNextPage: false, endCursor: null } };
const quote = {
  id: id('Quote', 1042), quoteNumber: '1042', title: 'Water heater replacement', quoteStatus: 'approved',
  jobberWebUri: 'https://secure.getjobber.com/quotes/1042', client: { id: id('Client', 11), name: 'Harriet Sample' },
  property: { id: id('Property', 21), address: { street1: '418 Sample Street', city: 'Denver', province: 'CO', postalCode: '80299' } },
  amounts: { subtotal: 1450, discountAmount: 0, depositAmount: 0, taxAmount: 0, total: 1450 },
  lineItems: {
    nodes: [{ id: id('LineItem', 1), name: 'Water heater', description: '', quantity: 1, unitPrice: 1450, totalPrice: 1450, taxable: false, optional: false, recommended: null, textOnly: false }],
    ...hasNoMore,
  },
  jobs: { nodes: [] },
};
const created = [];
let mf;

async function outside(request) {
  const url = new URL(request.url);
  if (url.href === 'https://oauth2.googleapis.com/token') {
    return Response.json({ access_token: new URLSearchParams(await request.text()).get('code') });
  }
  if (url.href === 'https://openidconnect.googleapis.com/v1/userinfo') {
    const email = request.headers.get('Authorization').replace('Bearer ', '');
    return Response.json({ sub: email, email, email_verified: true });
  }
  if (url.href === 'https://api.getjobber.com/api/oauth/token') {
    return Response.json({ access_token: 'jobber-access', refresh_token: 'jobber-refresh', token_type: 'bearer', expires_in: 3600 });
  }
  if (url.href !== 'https://api.getjobber.com/api/graphql' || request.headers.get('Authorization') !== 'Bearer jobber-access') {
    return new Response('unexpected request in test', { status: 500 });
  }
  const { query, variables } = await request.json();
  const name = /^\w+ (\w+)/.exec(query)[1];
  if (name === 'Account') return Response.json({ data: { account: { id: id('Account', 900), name: 'Larkspur Home Services' } } });
  if (name === 'Quotes') return Response.json({ data: { quotes: { nodes: [quote], ...hasNoMore } } });
  if (name === 'Quote') return Response.json({ data: { quote: variables.id === quote.id ? quote : null } });
  if (name === 'JobCreate') {
    created.push(variables.input);
    return Response.json({ data: { jobCreate: { job: { id: id('Job', 2104) }, userErrors: [] } } });
  }
  if (name === 'Job') {
    const job = {
      id: id('Job', 2104), jobNumber: 2104, jobberWebUri: 'https://secure.getjobber.com/work_orders/2104', property: quote.property,
      quote: { id: quote.id, quoteStatus: 'converted' }, lineItems: { nodes: [{ totalPrice: 1450 }], ...hasNoMore },
    };
    return Response.json({ data: { job } });
  }
  return new Response('unexpected request in test', { status: 500 });
}

before(() => {
  assert.ok(readdirSync('dist').includes('index.js'), 'run npm run build:check first');
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: 'dist/index.js',
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      durableObjects: { VAULT: { className: 'JobberVault', useSQLite: true } },
      kvNamespaces: ['OAUTH_KV'],
      bindings: {
        ALLOWED_EMAILS: JORDAN,
        APPROVER_EMAILS: MORGAN,
        TIMEZONE: 'America/Denver',
        JOBBER_API_VERSION: '2026-11-26',
        CHANGES_ENABLED: 'true',
        GOOGLE_CLIENT_ID: 'id',
        GOOGLE_CLIENT_SECRET: 'secret',
        JOBBER_CLIENT_ID: 'id',
        JOBBER_CLIENT_SECRET: 'secret',
        TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
      },
      outboundService: outside,
    }),
  );
});
after(() => mf.dispose());

/** A browser with its own cookies. */
function browser() {
  const jar = new Map();
  return async (path, { form, ...init } = {}) => {
    const body = form && new URLSearchParams(form).toString();
    const response = await mf.dispatchFetch(ORIGIN + path, {
      redirect: 'manual',
      ...init,
      ...(form ? { method: 'POST', body } : {}),
      headers: {
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...init.headers,
        ...(form ? { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [name, value] = cookie.split(';')[0].split(/=(.*)/s);
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    return response;
  };
}
const stateOf = (response) => encodeURIComponent(new URL(response.headers.get('Location')).searchParams.get('state'));
const csrfOf = (html) => /name="csrf" value="([^"]+)"/.exec(html)[1];

/** Connect Claude through OAuth 2.1 with PKCE, signing in to Google as `who`. */
async function connectClaude(who) {
  const browse = browser();
  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const registered = await browse('/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(registered.status, 201);
  const { client_id } = await registered.json();
  const verifier = 'v'.repeat(64);
  const authorize = new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: redirect, state: 's', scope: 'offline_access', resource: `${ORIGIN}/mcp`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  const consent = await (await browse(`/authorize?${authorize}`)).text();
  assert.match(consent, /cannot create, change or send/);
  const approved = await browse('/authorize', { form: { handle: /name="handle" value="([^"]+)"/.exec(consent)[1], decision: 'approve' } });
  assert.match(approved.headers.get('Location'), /^https:\/\/accounts\.google\.com\//);
  const finished = await browse(`/callback?code=${who}&state=${stateOf(approved)}`);
  if (finished.status !== 302) return { refused: finished.status };
  const code = new URL(finished.headers.get('Location')).searchParams.get('code');
  const token = await browse('/token', {
    form: { grant_type: 'authorization_code', code, redirect_uri: redirect, client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` },
  });
  return token.json();
}

async function callTool(token, name, args) {
  const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (response.status !== 200) return { status: response.status };
  const text = await response.text();
  const message = JSON.parse(text.startsWith('{') ? text : /^data: (.+)$/m.exec(text)[1]);
  return JSON.parse(message.result.content[0].text);
}

test('connect Jobber, propose through Claude, approve in the browser, create once, disconnect', async () => {
  // Morgan signs in on the approvals page and connects Jobber.
  const browse = browser();
  const login = await browse('/login');
  assert.equal((await browse(`/login/callback?code=${MORGAN}&state=${stateOf(login)}`)).headers.get('Location'), '/approvals');
  const connect = await browse('/jobber/connect', { form: { csrf: csrfOf(await (await browse('/approvals')).text()) } });
  assert.match(connect.headers.get('Location'), /^https:\/\/api\.getjobber\.com\/api\/oauth\/authorize\?/);
  assert.equal((await browse(`/jobber/callback?code=c&state=${stateOf(connect)}`)).headers.get('Location'), '/approvals?m=connected');

  assert.equal((await connectClaude(MORGAN)).refused, 403); // may approve, but may not connect Claude
  const { access_token: claude } = await connectClaude(JORDAN);
  assert.ok(claude);
  assert.equal((await callTool('wrong', 'get_proposals', {})).status, 401);

  const { approved_quotes } = await callTool(claude, 'find_quotes', {});
  assert.equal(approved_quotes[0].number, '1042');
  const { proposal } = await callTool(claude, 'propose_job', { quote_id: quote.id });
  assert.equal(proposal.status, 'pending');
  assert.equal(created.length, 0);

  // Morgan approves and double-clicks.
  const html = await (await browse('/approvals')).text();
  assert.match(html, /Larkspur Home Services/);
  const form = { csrf: csrfOf(html), id: proposal.id, decision: 'approve', seen: /name="seen" value="([^"]+)"/.exec(html)[1] };
  const pages = await Promise.all([browse('/approvals/decide', { form }), browse('/approvals/decide', { form })]);
  const texts = await Promise.all(pages.map((p) => p.text()));
  assert.equal(texts.filter((t) => t.includes('role="status"><p>Done in Jobber: Job 2104')).length, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].instructions, `Approved as ${proposal.id}.`);

  const done = await callTool(claude, 'get_proposals', {});
  assert.deepEqual([done.proposals[0].status, done.proposals[0].in_jobber], ['done', 'Job 2104']);

  // This simulated Jobber does not know the disconnect request, so the page has to say it was not confirmed.
  const gone = await browse('/jobber/disconnect', { form: { csrf: form.csrf } });
  assert.equal(gone.headers.get('Location'), '/approvals?m=disconnect_unconfirmed');
});

test('deciding on something that is gone, and signing out', async () => {
  const browse = browser();
  const login = await browse('/login');
  await browse(`/login/callback?code=${MORGAN}&state=${stateOf(login)}`);
  const csrf = csrfOf(await (await browse('/approvals')).text());
  const answer = (path, decision) => browse(path, { form: { csrf, id: 'JBP-0000000000', decision } });
  assert.equal((await answer('/approvals/decide', 'reject')).headers.get('Location'), '/approvals?m=gone');
  assert.match(await (await answer('/approvals/resolve', 'found')).text(), /already settled/);
  assert.equal((await browse('/logout', { form: { csrf } })).headers.get('Location'), '/');
  assert.equal((await browse('/approvals')).headers.get('Location'), '/login');
});
