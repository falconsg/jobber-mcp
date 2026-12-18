/**
 * `npm run demo:web`: the real approvals page and MCP endpoint on this computer,
 * with the made-up company. Google sign-in is skipped here, in the demo only.
 */
import { createServer, type IncomingMessage } from 'node:http';
import { mcpApiHandler } from '../src/mcp/handler';
import type { Draft } from '../src/proposals/prepare';
import { warningsSeen } from '../src/proposals/service';
import { APPROVAL_PATHS, createSession, handleApprovals } from '../src/web/approvals';
import { redirect } from '../src/web/cookies';
import { messagePage } from '../src/web/html';
import { demoConnect, type DemoEnvironment, demoEnvironment, JORDAN, MORGAN } from './environment';
import { demoDay } from './fake-jobber';

const PORT = Number(process.env.PORT ?? 8788);
const ORIGIN = `http://localhost:${PORT}`;
const background = { waitUntil() {}, passThroughOnException() {} };

async function toRequest(incoming: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const headers = new Headers(incoming.headers as Record<string, string>);
  return new Request(ORIGIN + incoming.url, { method: incoming.method, headers, body: body.length ? body : undefined });
}

export async function run(): Promise<void> {
  const demo = await demoEnvironment();
  // The MCP handler builds its own services, so send its Jobber calls to the made-up company.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith('https://api.getjobber.com/') ? demo.jobber.fetch(String(input), init) : realFetch(input, init)) as typeof fetch;
  await seed(demo);
  // The session stays here instead of in the browser, because Safari refuses secure cookies on http://localhost.
  const signIn = async () => (await createSession(demo.vault, MORGAN)).split(';')[0];
  let session = await signIn();

  const server = createServer(async (incoming, reply) => {
    try {
      const request = await toRequest(incoming);
      const { pathname } = new URL(request.url);
      let response: Response;
      if (request.headers.get('Host') !== `localhost:${PORT}`) {
        response = new Response('Open this demo at localhost.', { status: 403 });
      } else if (pathname === '/mcp') {
        response = await mcpApiHandler.fetch(request, demo.env, { ...background, props: { email: JORDAN } } as unknown as ExecutionContext);
      } else if (pathname === '/login') {
        session = await signIn();
        response = redirect('/approvals');
      } else if (pathname === '/jobber/connect') {
        // For real, this goes to Jobber's own page, where an admin agrees.
        await demoConnect(demo);
        response = redirect('/approvals?m=connected');
      } else if (APPROVAL_PATHS.includes(pathname)) {
        request.headers.set('Cookie', session);
        response = await handleApprovals(request, demo.env, demo.services, background);
      } else if (pathname === '/') {
        response = messagePage('Jobber for Claude', 'This is the demo.', 200, { href: '/approvals', label: 'Open approvals' });
      } else {
        response = new Response('Not found', { status: 404 });
      }
      reply.writeHead(response.status, Object.fromEntries(response.headers));
      reply.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(error);
      reply.writeHead(500).end('The demo hit an error. See the terminal.');
    }
  });
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error;
    console.error(`Another program is using port ${PORT}. Choose another one, for example: PORT=${PORT + 1} npm run demo:web`);
    process.exit(1);
  });
  server.listen(PORT, 'localhost', () => {
    console.log(`Approvals page:   ${ORIGIN}/approvals (signed in as ${MORGAN})`);
    console.log(`For Claude Code:  claude mcp add --transport http jobber-demo ${ORIGIN}/mcp`);
    console.log('Everything is made up and stays on this computer. Press Ctrl+C to stop.');
  });
}

/** A few proposals to look at. */
async function seed({ services: { proposals }, jobber }: DemoEnvironment): Promise<void> {
  const propose = async (draft: Draft) => (await proposals.propose(draft, JORDAN)).proposal;
  const approve = async (draft: Draft) => {
    const { id, warnings } = await propose(draft);
    await proposals.approve(id, MORGAN, await warningsSeen(warnings));
  };
  await approve({ kind: 'move', visit_id: jobber.visit('Filter change').id, start: `${demoDay(3)}T09:00`, end: `${demoDay(3)}T10:00` });
  await propose({ kind: 'invoice', job_id: jobber.find(jobber.jobs, 2098).id, due_in_days: 30 });
  await propose({ kind: 'move', visit_id: jobber.visit('Drain cleaning').id, start: `${demoDay(1)}T13:00`, end: `${demoDay(1)}T15:00` });
  await propose({ kind: 'job', quote_id: jobber.find(jobber.quotes, 1042).id });
}
