/** Wire the pieces together from the Worker's settings. */
import type { Env } from './env';
import { defaultFetcher, type Fetcher } from './http';
import { JobberApi } from './jobber/api';
import { JobberClient } from './jobber/client';
import { ProposalService } from './proposals/service';
import type { Vault } from './vault/store';

export interface Services {
  vault: Vault;
  fetcher: Fetcher;
  api: JobberApi;
  jobber: JobberClient;
  proposals: ProposalService;
}

/** The demo and tests pass their own clock and skip real waiting. */
export interface Timing {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function buildServices(env: Env, vault: Vault, fetcher: Fetcher = defaultFetcher, timing: Timing = {}): Services {
  const api = new JobberApi(env, vault, fetcher, timing.sleep);
  const jobber = new JobberClient(api);
  const proposals = new ProposalService(jobber, vault, {
    changesEnabled: env.CHANGES_ENABLED?.trim().toLowerCase() === 'true',
    timezone: env.TIMEZONE,
    now: timing.now,
  });
  return { vault, fetcher, api, jobber, proposals };
}
