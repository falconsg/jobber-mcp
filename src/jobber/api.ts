/**
 * One GraphQL request to Jobber, and what its answer means.
 * https://developer.getjobber.com/docs/using_jobbers_api/api_queries_and_mutations/
 *
 * Jobber answers with HTTP 200 even when it refuses something, so the body decides.
 * Reads may wait and try again. A write is sent once.
 */
import { type Fetcher, limitedJson } from '../http';
import type { Vault } from '../vault/store';
import { type JobberConfig, getAccessToken } from './connection';
import { READS, WRITES } from './documents';
import { JobberError } from './errors';

const ENDPOINT = 'https://api.getjobber.com/api/graphql';
const MAX_BYTES = 2_000_000;
const MAX_TRIES = 3;
/** Wait this long at most for Jobber's query budget to refill. After that, tell the person to try again. */
const LONGEST_WAIT_MS = 15_000;

/** A record as Jobber returned it. */
export type Row = Record<string, any>;

interface GraphQLError {
  message?: string;
  path?: (string | number)[];
  extensions?: { code?: string };
}

interface Answer {
  data?: Row | null;
  errors?: GraphQLError[];
  extensions?: {
    cost?: { requestedQueryCost?: number; throttleStatus?: { currentlyAvailable?: number; restoreRate?: number } };
    versioning?: { warning?: string };
  };
}

const isHidden = (error: GraphQLError) => /hidden due to permissions/i.test(error.message ?? '');
const oneLine = (text: unknown) => String(text ?? '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 300);
const withoutStop = (text: string) => text.replace(/\.$/, '');

export class JobberApi {
  constructor(
    private readonly config: JobberConfig,
    private readonly vault: Vault,
    private readonly fetcher: Fetcher,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async read(name: keyof typeof READS, variables: Row = {}): Promise<Row> {
    let token = await getAccessToken(this.config, this.vault, this.fetcher);
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      let answer: Answer = {};
      try {
        response = await this.post(token, READS[name], variables);
        if (response.ok) answer = await limitedJson(response, MAX_BYTES);
      } catch {
        throw new JobberError('no_answer', 'Jobber did not answer. Try again in a moment', true);
      }
      if (response.status === 401 && attempt === 1) {
        token = await getAccessToken(this.config, this.vault, this.fetcher, token); // gets a new one, or says to reconnect
        continue;
      }
      if (!response.ok) throw refusedRequest(response.status);
      this.logVersionWarning(answer);

      if (answer.errors?.some((error) => error.extensions?.code === 'THROTTLED')) {
        const wait = untilAffordable(answer);
        if (attempt >= MAX_TRIES || wait > LONGEST_WAIT_MS) throw busy();
        await this.sleep(wait);
        continue;
      }
      // An answer with gaps could hide a clash or an existing job, so any error spoils the whole read.
      if (answer.errors?.length) throw readError(answer.errors);
      if (!answer.data) throw new JobberError('jobber_error', 'Jobber sent an empty answer', true);
      return answer.data;
    }
  }

  /**
   * Send one change, once. Returns the mutation's payload without its userErrors.
   * Throws a definite error only when Jobber certainly changed nothing.
   */
  async write(name: keyof typeof WRITES, variables: Row): Promise<Row> {
    const token = await getAccessToken(this.config, this.vault, this.fetcher);
    let response: Response;
    let answer: Answer = {};
    try {
      response = await this.post(token, WRITES[name], variables);
      if (response.ok) answer = await limitedJson(response, MAX_BYTES);
    } catch {
      throw new JobberError('no_answer', 'Jobber did not answer');
    }
    if (!response.ok) throw refusedRequest(response.status);
    this.logVersionWarning(answer);

    const errors = answer.errors ?? [];
    if (errors.some((error) => error.extensions?.code === 'THROTTLED')) throw busy();
    const payload = answer.data?.[name] as Row | null | undefined;
    if (errors.length) {
      // Without "data", the request was turned down before anything ran.
      const neverRan = !('data' in answer) || (!payload && errors.every((error) => isHidden(error) && error.path?.length === 1));
      if (!neverRan) throw new JobberError('unclear', `Jobber reported a problem: ${withoutStop(oneLine(errors[0].message))}`);
      throw errors.some(isHidden) ? noPermission(name) : new JobberError('refused', `Jobber refused the request: ${withoutStop(oneLine(errors[0].message))}`, true);
    }
    if (!payload) throw new JobberError('unclear', 'Jobber sent an empty answer');
    const { userErrors, ...result } = payload;
    if (userErrors?.length) {
      const saved = Object.values(result).some((value) => (Array.isArray(value) ? value.length : value));
      const reasons = withoutStop(oneLine(userErrors.map((error: GraphQLError) => error.message).join(' ')));
      throw new JobberError(saved ? 'unclear' : 'refused', `Jobber ${saved ? 'reported a problem' : 'refused this'}: ${reasons}`, !saved);
    }
    return result;
  }

  /** One request with a token that is not stored, or not stored any more. */
  async once(token: string, document: string): Promise<Row> {
    const response = await this.post(token, document, {});
    if (!response.ok) throw refusedRequest(response.status);
    const answer = await limitedJson<Answer>(response);
    if (answer.errors?.length || !answer.data) throw readError(answer.errors ?? []);
    return answer.data;
  }

  private post(token: string, query: string, variables: Row): Promise<Response> {
    return this.fetcher(ENDPOINT, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-JOBBER-GRAPHQL-VERSION': this.config.JOBBER_API_VERSION,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20_000),
    });
  }

  /** Jobber says in every answer when the API version in use is getting old. */
  private logVersionWarning(answer: Answer): void {
    const warning = answer.extensions?.versioning?.warning;
    if (warning) console.warn(JSON.stringify({ event: 'jobber_version_warning', warning: oneLine(warning) }));
  }
}

const busy = () => new JobberError('busy', "Jobber's request limit is used up. Try again in a minute", true);

const noPermission = (field: unknown) =>
  new JobberError('no_permission', `The app in Jobber's Developer Center lacks a permission: Jobber hid "${oneLine(field)}". SETUP.md lists the permissions to grant`, true);

/** How long until the query budget covers this request again. */
function untilAffordable({ extensions }: Answer): number {
  const { requestedQueryCost = 0, throttleStatus = {} } = extensions?.cost ?? {};
  const missing = requestedQueryCost - (throttleStatus.currentlyAvailable ?? 0);
  return Math.max(0, (missing / (throttleStatus.restoreRate || 500)) * 1000) + 500;
}

/** An HTTP error. After a 5xx a write may still have been saved; a 4xx means it was turned away. */
function refusedRequest(status: number): JobberError {
  if (status === 429) return busy();
  if (status === 401) return new JobberError('signed_out', 'Jobber no longer accepts this connection. Try again, or have an approver reconnect Jobber', true);
  return new JobberError('jobber_error', `Jobber answered with HTTP ${status}`, status >= 400 && status < 500 && status !== 408);
}

function readError(errors: GraphQLError[]): JobberError {
  const hidden = errors.find(isHidden);
  if (hidden) return noPermission(hidden.path?.join('.') ?? hidden.message);
  return new JobberError('jobber_error', `Jobber could not answer: ${withoutStop(oneLine(errors[0]?.message ?? 'no details'))}`, true);
}
