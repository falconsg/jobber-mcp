/** Everything a browser can open, except the token endpoints served by workers-oauth-provider. */
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { googleHandler } from '../auth/google-handler';
import type { Env } from '../env';
import { buildServices } from '../services';
import { isTimezone } from '../time';
import { vaultFor } from '../vault/durable-object';
import { APPROVAL_PATHS, handleApprovals } from './approvals';
import { messagePage } from './html';
import { handleLogin } from './login';

const REQUIRED = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'JOBBER_CLIENT_ID', 'JOBBER_CLIENT_SECRET', 'TOKEN_ENCRYPTION_KEY'] as const;

/** Names of settings that are missing or clearly not a value, such as a pasted command. Names only, never values. */
export const settingProblems = (env: Env): string[] => [
  ...REQUIRED.filter((name) => !env[name]?.trim() || /\s/.test(env[name].trim())),
  ...(isTimezone(env.TIMEZONE) ? [] : ['TIMEZONE']),
  ...(/^\d{4}-\d{2}-\d{2}$/.test(env.JOBBER_API_VERSION ?? '') ? [] : ['JOBBER_API_VERSION']),
];

type HandlerEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

export const webHandler = {
  async fetch(request: Request, env: HandlerEnv, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/' && request.method === 'GET') {
        return messagePage(
          'Jobber for Claude',
          'Add the /mcp address of this server as a custom connector in Claude. Proposals are approved on the approvals page.',
          200,
          { href: '/approvals', label: 'Open approvals' },
        );
      }
      const problems = settingProblems(env);
      if (problems.length) {
        return messagePage('Setup is not finished', `These settings are missing or not valid: ${problems.join(', ')}.`, 503);
      }
      if (pathname === '/authorize' || pathname === '/callback') return await googleHandler.fetch!(request as never, env, ctx);

      const services = buildServices(env, vaultFor(env));
      if ((pathname === '/login' || pathname === '/login/callback') && request.method === 'GET') {
        return await handleLogin(request, env, services.vault);
      }
      if (APPROVAL_PATHS.includes(pathname)) return await handleApprovals(request, env, services, ctx);
      return new Response('Not found', { status: 404 });
    } catch (error) {
      console.error(JSON.stringify({ event: 'page_error', path: pathname, message: error instanceof Error ? error.message : 'unknown' }));
      return messagePage('Something went wrong', 'The page could not be loaded. The server log has details.', 500, {
        href: '/approvals',
        label: 'Back to approvals',
      });
    }
  },
};
