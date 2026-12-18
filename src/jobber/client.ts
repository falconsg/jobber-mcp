/** The few things this server reads and writes in Jobber, in plain method calls. */
import type { JobberApi, Row } from './api';
import { badInput } from './errors';

export interface Page {
  /** Records per page. */
  first: number;
  /** Where the previous page ended. */
  after?: string;
}

export interface Listed {
  rows: Row[];
  /** Pass as `after` for the next page. Null on the last one. */
  next: string | null;
}

export interface Person {
  id: string;
  name: string;
}

const list = (connection: Row): Listed => ({
  rows: connection.nodes ?? [],
  next: connection.pageInfo?.hasNextPage ? (connection.pageInfo.endCursor ?? '') : null,
});

export const peopleOn = (visit: Row): Person[] => (visit.assignedUsers?.nodes ?? []).map((user: Row) => ({ id: user.id, name: user.name.full }));

/** A link to Jobber's own site, or null. Never pass on an address that points anywhere else. */
export function safeLink(uri: unknown): string | null {
  try {
    const url = new URL(String(uri));
    return url.protocol === 'https:' && (url.hostname === 'getjobber.com' || url.hostname.endsWith('.getjobber.com')) ? url.href : null;
  } catch {
    return null;
  }
}

export function showAddress(property: Row | null | undefined): string {
  const { street1, street2, city, province, postalCode } = property?.address ?? {};
  return [street1, street2, city, [province, postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ') || 'No address';
}

export class JobberClient {
  constructor(private readonly api: JobberApi) {}

  async clients(search: string | undefined, page: Page): Promise<Listed> {
    return list((await this.api.read('clients', { search, ...page })).clients);
  }

  async quotes(options: { clientId?: string; search?: string; status: string }, page: Page): Promise<Listed> {
    const filter = { status: options.status, ...(options.clientId ? { clientId: options.clientId } : {}) };
    return list((await this.api.read('quotes', { filter, search: options.search, ...page })).quotes);
  }

  async jobs(options: { search?: string; status?: string }, page: Page): Promise<Listed> {
    const filter = options.status ? { status: options.status } : undefined;
    return list((await this.api.read('jobs', { filter, search: options.search, ...page })).jobs);
  }

  /** Visits that start in a period. */
  async visits(options: { from: number; to: number; assignedTo?: string }, page: Page): Promise<Listed> {
    const filter = { startAt: range(options.from, options.to), ...(options.assignedTo ? { assignedTo: options.assignedTo } : {}) };
    return list((await this.api.read('visits', { filter, ...page })).visits);
  }

  /** Visits of one job, also ones without a date. */
  async jobVisits(jobId: string, page: Page, startsBetween?: [from: number, to: number]): Promise<Listed> {
    const filter = startsBetween && { startAt: range(...startsBetween) };
    const job = found((await this.api.read('jobVisits', { id: jobId, filter, ...page })).job, 'job');
    const { visits, ...rest } = job;
    const { rows, next } = list(visits);
    return { rows: rows.map((visit) => ({ ...visit, client: job.client, job: rest })), next };
  }

  /** Active team members. */
  async team(page: Page): Promise<{ rows: Person[]; next: string | null }> {
    const { rows, next } = list((await this.api.read('users', { ...page })).users);
    return { rows: rows.map((user) => ({ id: user.id, name: user.name.full })), next };
  }

  async quote(id: string): Promise<Row> {
    return found((await this.api.read('quote', { id })).quote, 'quote');
  }

  async job(id: string): Promise<Row> {
    return found((await this.api.read('job', { id })).job, 'job');
  }

  async visit(id: string): Promise<Row> {
    return found((await this.api.read('visit', { id })).visit, 'visit');
  }

  async invoice(id: string): Promise<Row> {
    return found((await this.api.read('invoice', { id })).invoice, 'invoice');
  }

  /** Everything on these people's calendars that touches a period: visits, tasks, events and assessments. */
  async schedule(people: string[], from: number, to: number): Promise<{ items: Row[]; complete: boolean }> {
    const filter = { assignedTo: people, occursWithin: { startAt: iso(from), endAt: iso(to) } };
    const { rows, next } = list((await this.api.read('schedule', { filter })).scheduledItems);
    return { items: rows, complete: next === null };
  }

  // Each of these sends one change and returns the id of the record it touched.

  async createJob(variables: Row): Promise<string | null> {
    return (await this.api.write('jobCreate', variables)).job?.id ?? null;
  }

  async createVisit(variables: Row): Promise<string | null> {
    return (await this.api.write('visitCreate', variables)).createdVisits?.[0]?.id ?? null;
  }

  async moveVisit(variables: Row): Promise<string | null> {
    return (await this.api.write('visitEditSchedule', variables)).visit?.id ?? null;
  }

  async createInvoice(variables: Row): Promise<string | null> {
    return (await this.api.write('invoiceCreate', variables)).invoice?.id ?? null;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const range = (from: number, to: number) => ({ after: iso(from), before: iso(to) });

/** Jobber answers null for an id it does not know. */
function found(row: Row | null | undefined, kind: string): Row {
  if (!row) throw badInput(`Jobber has no ${kind} with that id`);
  return row;
}
