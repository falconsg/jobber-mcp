/**
 * Handles authenticated requests to /mcp (streamable HTTP).
 * workers-oauth-provider has already checked the access token and put the
 * signed-in person on ctx.props.
 */
import { createMcpHandler } from 'agents/mcp/server';
import { mayUseClaude } from '../auth/allowlist';
import type { AuthProps, Env } from '../env';
import { consoleLogger } from '../log';
import { rateLimiterFor } from '../rate-limit';
import { buildServices } from '../services';
import { vaultFor } from '../vault/durable-object';
import { settingProblems } from '../web/router';
import { buildMcpServer } from './server';

export const MCP_PATH = '/mcp';

export const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { email } = (ctx as ExecutionContext & { props?: Partial<AuthProps> }).props ?? {};
    if (!email) return new Response('Unauthorized', { status: 401 });

    // Checked on every call, so removing someone takes effect at once.
    if (!mayUseClaude(email, env)) {
      console.log(JSON.stringify({ event: 'access_refused', user: email }));
      return new Response('Forbidden: this account may not use this server.', { status: 403 });
    }
    const problems = settingProblems(env);
    if (problems.length) return new Response(`Setup is not finished: ${problems.join(', ')}`, { status: 503 });

    const { jobber, proposals } = buildServices(env, vaultFor(env));
    const handler = createMcpHandler(
      () =>
        buildMcpServer({
          jobber,
          proposals,
          approvalsUrl: `${new URL(request.url).origin}/approvals`,
          timezone: env.TIMEZONE,
          email,
          rateLimit: rateLimiterFor(env.RATE_LIMITER),
          log: consoleLogger,
        }),
      { route: MCP_PATH },
    );
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
