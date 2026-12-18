/** Run the real server code on a laptop: SQLite in memory, the made-up company, no accounts and no keys. */
import { DatabaseSync } from 'node:sqlite';
import { randomToken } from '../src/crypto';
import type { Env } from '../src/env';
import { connectJobber } from '../src/jobber/connection';
import { READS } from '../src/jobber/documents';
import { buildServices, type Services } from '../src/services';
import { type Sql, type Vault, VaultStore } from '../src/vault/store';
import { DEMO_TIMEZONE, FakeJobber } from './fake-jobber';

/** Jordan asks Claude and proposes. Morgan approves. */
export const JORDAN = 'jordan@example.com';
export const MORGAN = 'morgan@example.com';

/** Node's SQLite behind the small interface VaultStore needs. */
function nodeSql(): Sql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...values) {
      if (/^\s*CREATE TABLE/.test(query)) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.prepare(query).all(...values) as Record<string, any>[];
      return { toArray: () => rows };
    },
  };
}

/** In production these calls cross into a Durable Object, so here they return promises too. */
function memoryVault(): Vault {
  const store = new VaultStore(nodeSql());
  return new Proxy({} as Vault, {
    get: (_, method: keyof VaultStore) =>
      method in store ? async (...args: unknown[]) => (store[method] as (...a: unknown[]) => unknown)(...args) : undefined,
  });
}

export interface DemoEnvironment {
  env: Env;
  vault: Vault;
  jobber: FakeJobber;
  services: Services;
  /** How long the server chose to wait for Jobber's query budget. The demo doesn't really wait. */
  waits: number[];
}

export async function demoEnvironment(overrides: Partial<Env> = {}, { connected = true, now = undefined as (() => number) | undefined } = {}): Promise<DemoEnvironment> {
  const vault = memoryVault();
  const jobber = new FakeJobber();
  const env = {
    OAUTH_KV: {} as KVNamespace,
    VAULT: { getByName: () => vault } as unknown as Env['VAULT'],
    ALLOWED_EMAILS: `${JORDAN}, ${MORGAN}`,
    APPROVER_EMAILS: MORGAN,
    TIMEZONE: DEMO_TIMEZONE,
    JOBBER_API_VERSION: '2026-11-26',
    CHANGES_ENABLED: 'true',
    GOOGLE_CLIENT_ID: 'not-used',
    GOOGLE_CLIENT_SECRET: 'not-used',
    JOBBER_CLIENT_ID: 'not-used',
    JOBBER_CLIENT_SECRET: 'not-used',
    TOKEN_ENCRYPTION_KEY: randomToken(),
    ...overrides,
  } satisfies Env;
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    jobber.refill(ms);
  };
  const demo = { env, vault, jobber, services: buildServices(env, vault, jobber.fetch, { now, sleep }), waits };
  if (connected) await demoConnect(demo);
  return demo;
}

/** What happens after an admin clicks Connect Jobber and agrees on Jobber's own page. */
export const demoConnect = ({ env, vault, jobber, services }: Pick<DemoEnvironment, 'env' | 'vault' | 'jobber' | 'services'>) =>
  connectJobber(
    env,
    vault,
    { code: 'demo-code', redirectUri: 'http://localhost/jobber/callback', verifier: 'demo' },
    async (token) => (await services.api.once(token, READS.account)).account,
    jobber.fetch,
  );
