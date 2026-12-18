/**
 * Bindings, settings and secrets available to the Worker.
 * Values come from wrangler.jsonc (bindings, vars) and `wrangler secret put` (secrets).
 */
import type { JobberVault } from './vault/durable-object';

export interface Env {
  /** KV namespace used by @cloudflare/workers-oauth-provider for Claude's own sign-in. */
  OAUTH_KV: KVNamespace;
  /** Durable Object holding the encrypted Jobber tokens, proposals, sessions and activity log. */
  VAULT: DurableObjectNamespace<JobberVault>;
  /** Optional Cloudflare rate limiting binding (see wrangler.jsonc "ratelimits"). */
  RATE_LIMITER?: RateLimit;

  /** Comma-separated Google accounts that may connect Claude (read and propose). */
  ALLOWED_EMAILS?: string;
  /** Comma-separated Google accounts that may approve proposals and connect Jobber. */
  APPROVER_EMAILS?: string;
  /** The business's time zone, the same as in Jobber, e.g. "America/Denver". */
  TIMEZONE: string;
  /** Sent as X-JOBBER-GRAPHQL-VERSION. */
  JOBBER_API_VERSION: string;
  /** Approved proposals are carried out in Jobber only when this is "true". */
  CHANGES_ENABLED?: string;

  /** Secrets. */
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  JOBBER_CLIENT_ID: string;
  JOBBER_CLIENT_SECRET: string;
  /** 32 random bytes, base64url. Encrypts Jobber tokens and sign-in cookies. */
  TOKEN_ENCRYPTION_KEY: string;
}

/** What we store in the grant after a successful sign-in. The MCP handler gets it as ctx.props. */
export interface AuthProps extends Record<string, unknown> {
  email: string;
}

/** Minimal shape of the Workers rate limiting binding. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}
