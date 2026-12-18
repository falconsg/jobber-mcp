/**
 * A made-up home service company behind a simulated Jobber API.
 *
 * Requests go through a real GraphQL engine with Jobber's types and field names, so a
 * misspelled field fails here like it would at Jobber. Ids, errors, query cost and the
 * one-time refresh tokens follow Jobber's documentation.
 */
import { buildSchema, type FieldNode, graphql, Kind, type OperationDefinitionNode, parse, type SelectionSetNode, validate } from 'graphql';
import { toInstant, toLocal } from '../src/time';
import { JOBBER_SCHEMA } from './jobber-schema';

const schema = buildSchema(JOBBER_SCHEMA);

export const DEMO_TIMEZONE = 'America/Denver';
export const DEMO_ACCOUNT = { id: gid('Account', 900), name: 'Larkspur Home Services' };

type Record_ = Record<string, any>;

/** Jobber's ids are base64 text like this one. */
export function gid(type: string, number: number): string {
  return btoa(`gid://Jobber/${type}/${number}`);
}

const DAY_MS = 86_400_000;
/** A day counted from the next weekday after tomorrow, so the demo is never in the past. "2026-12-21" */
export function demoDay(offset = 0): string {
  let day = Date.parse(`${toLocal(Date.now() + 2 * DAY_MS, DEMO_TIMEZONE).slice(0, 10)}T00:00Z`);
  while ([0, 6].includes(new Date(day).getUTCDay())) day += DAY_MS;
  return new Date(day + offset * DAY_MS).toISOString().slice(0, 10);
}
const at = (day: string, time: string) => new Date(toInstant(`${day}T${time}`, DEMO_TIMEZONE)).toISOString().replace('.000', '');

export const TEAM = {
  casey: { id: gid('User', 31), name: { full: 'Casey Sample' } },
  robin: { id: gid('User', 32), name: { full: 'Robin Example' } },
  former: { id: gid('User', 33), name: { full: 'Former Colleague' }, deactivated: true },
} as const;

const TAX = { id: gid('TaxRate', 7), name: 'Sales tax', label: 'Sales tax (8%)', tax: 8 };
const property = (number: number, street1: string) => ({
  id: gid('Property', number),
  address: { street1, street2: '', city: 'Denver', province: 'CO', postalCode: '80299' },
  taxRate: TAX as typeof TAX | null,
});
const client = (number: number, name: string, companyName: string | null = null) => ({ id: gid('Client', number), name, companyName, isArchived: false });
let lineNumber = 5000;
const line = (name: string, quantity: number, unitPrice: number, more: Record_ = {}) => ({
  id: gid('LineItem', ++lineNumber), name, description: '', quantity, unitPrice, totalPrice: round(quantity * unitPrice),
  taxable: false, optional: false, recommended: null, textOnly: false, ...more,
});
const round = (amount: number) => Math.round(amount * 100) / 100;
const sum = (lines: Record_[]) => round(lines.reduce((total, l) => total + l.totalPrice, 0));
const taxOn = (lines: Record_[], rate: number) => round((sum(lines.filter((l) => l.taxable)) * rate) / 100);

interface Arguments {
  first?: number;
  after?: string;
  filter?: Record_;
  searchTerm?: string;
}
/** One page of a Relay connection. Jobber assumes 100 when `first` is missing. */
function page(rows: Record_[], { first = 100, after }: Arguments) {
  const start = after ? Number(atob(after)) : 0;
  const nodes = rows.slice(start, start + first);
  return { nodes, pageInfo: { hasNextPage: start + first < rows.length, endCursor: nodes.length ? btoa(String(start + nodes.length)) : null } };
}
const within = (value: string | null, range?: { after?: string; before?: string }) =>
  !range || (value !== null && (!range.after || Date.parse(value) > Date.parse(range.after)) && (!range.before || Date.parse(value) < Date.parse(range.before)));

/** How the next change goes wrong. */
export type Trouble = 'saved_but_no_answer' | 'server_error' | 'refused' | 'throttled' | 'saved_differently';

export class FakeJobber {
  readonly clients = [client(11, 'Harriet Sample'), client(12, 'Oak Lane Bakery', 'Oak Lane Bakery'), client(13, 'Tomas Example')];
  readonly quotes: Record_[] = [];
  readonly jobs: Record_[] = [];
  readonly visits: Record_[] = [];
  readonly events: Record_[] = [];
  readonly invoices: Record_[] = [];
  /** Every change that was saved, in order: the mutation's name and what was sent. */
  readonly changes: { name: string; input: Record_ }[] = [];
  /** Every request to the GraphQL endpoint. */
  readonly requests: { name: string; version: string | null; cost: number }[] = [];

  trouble: Trouble | null = null;
  /** Fields the app has no permission for, such as "invoices". */
  readonly hidden = new Set<string>();
  /** Set by tests to run something right after a change is saved. */
  onSaved: (() => void) | null = null;
  budget = 10_000;
  /** Jobber gives 500 points back every second. */
  refill = (ms: number) => void (this.budget = Math.min(10_000, this.budget + ms / 2));

  private serial = 100;
  private refreshToken = '';
  private accessToken = '';
  refreshes = 0;

  constructor() {
    const [harriet, bakery, tomas] = this.clients;
    const home = property(21, '418 Sample Street');
    const shop = property(22, '77 Oak Lane');
    const house = property(23, '9 Placeholder Court');
    const { casey, robin } = TEAM;
    const day = demoDay();
    const next = demoDay(1);

    this.addQuote(1042, 'Water heater replacement', 'approved', harriet, home, [
      line('50 gallon water heater', 1, 1450, { description: 'Gas, 12 year warranty', taxable: true }),
      line('Installation', 5, 120, { description: 'Includes removing the old unit' }),
      line('Expansion tank', 1, 185, { optional: true, recommended: false, taxable: true }),
      line('Warranty', 0, 0, { textOnly: true }),
    ]);
    this.addQuote(1043, 'Bathroom repipe', 'approved', tomas, house, [line('Repipe', 1, 3200)], { depositAmount: 800 });
    this.addQuote(1044, 'Water softener', 'awaiting_response', bakery, shop, [line('Water softener', 1, 1100, { taxable: true })]);
    const disposalLines = () => [line('Garbage disposal', 1, 289, { taxable: true }), line('Labor', 1.5, 120)];
    const converted = this.addQuote(1031, 'Garbage disposal replacement', 'converted', tomas, house, disposalLines());

    const finished = this.addJob(2098, 'Garbage disposal replacement', tomas, house, disposalLines(), { jobStatus: 'requires_invoicing', quote: converted });
    this.addVisit(finished, 'Garbage disposal replacement', demoDay(-9), '09:00', '11:00', [robin], { isComplete: true });
    const billed = this.addJob(2099, 'Faucet repair', harriet, home, [line('Faucet repair', 1, 165)], { jobStatus: 'requires_invoicing' });
    this.addVisit(billed, 'Faucet repair', demoDay(-12), '13:00', '14:00', [casey], { isComplete: true });
    this.addInvoice(billed, 'awaiting_payment', billed.lines, null);

    const drain = this.addJob(2101, 'Drain cleaning', bakery, shop, [line('Drain cleaning', 1, 240)], { jobStatus: 'upcoming' });
    this.addVisit(drain, 'Drain cleaning', day, '09:00', '11:00', [casey]);
    const furnace = this.addJob(2102, 'Furnace tune-up', tomas, house, [line('Furnace tune-up', 1, 180)], { jobStatus: 'upcoming' });
    this.addVisit(furnace, 'Furnace tune-up', next, '13:00', '15:00', [casey]);
    this.addVisit(furnace, 'Filter change', null, null, null, []);
    const plan = this.addJob(2103, 'Grease trap plan', bakery, shop, [line('Grease trap service', 1, 95)], {
      jobStatus: 'active', jobType: 'RECURRING', billingType: 'VISIT_BASED',
    });
    this.addVisit(plan, 'Grease trap service', demoDay(-2), '07:00', '08:00', [robin], { isComplete: true });

    this.events.push({
      __typename: 'Event', id: gid('Event', 61), title: 'Team meeting', startAt: at(next, '08:00'), endAt: at(next, '08:30'), allDay: false,
      users: [casey, robin], assignedUsers(args: Arguments) { return page(this.users, args); },
    });
  }

  find = (rows: Record_[], number: number): Record_ => rows.find((r) => r.number === number || r.jobNumber === number || r.quoteNumber === String(number))!;
  visit = (title: string): Record_ => this.visits.find((v) => v.title === title)!;
  private nextNumber = () => ++this.serial;

  private addQuote(number: number, title: string, quoteStatus: string, who: Record_, where: Record_, lines: Record_[], amounts: Record_ = {}): Record_ {
    const jobs = this.jobs;
    const quote: Record_ = {
      id: gid('Quote', number), quoteNumber: String(number), title, quoteStatus, jobberWebUri: `https://secure.getjobber.com/quotes/${number}`,
      client: who, property: where, lines, extra: amounts,
      get amounts() {
        const chosen = this.lines.filter((l: Record_) => !l.textOnly && (!l.optional || l.recommended));
        const [subtotal, taxAmount, discountAmount] = [sum(chosen), taxOn(chosen, TAX.tax), this.extra.discountAmount ?? 0];
        return { subtotal, taxAmount, discountAmount, depositAmount: 0, total: round(subtotal - discountAmount + taxAmount), ...this.extra };
      },
      get taxDetails() { return { totalTaxAmount: this.amounts.taxAmount, totalTaxRate: TAX }; },
      lineItems(args: Arguments) { return page(this.lines, args); },
      jobs(args: Arguments) { return page(jobs.filter((job) => job.quote === this), args); },
    };
    this.quotes.push(quote);
    return quote;
  }

  private addJob(number: number, title: string, who: Record_, where: Record_, lines: Record_[], more: Record_ = {}): Record_ {
    const { visits, invoices } = this;
    const job: Record_ = {
      id: gid('Job', number), jobNumber: number, title, jobStatus: 'unscheduled', jobType: 'ONE_OFF', billingType: 'FIXED_PRICE',
      completedAt: null, willClientBeAutomaticallyCharged: false, instructions: null, jobberWebUri: `https://secure.getjobber.com/work_orders/${number}`,
      client: who, property: where, quote: null, lines,
      get total() { return sum(this.lines); },
      get visitsInfo() { return { incompleteTotal: visits.filter((v) => v.job === this && !v.isComplete).length }; },
      visits({ filter, ...args }: Arguments) { return page(visits.filter((v) => v.job === this && within(v.startAt, filter?.startAt)), args); },
      invoices(args: Arguments) { return page(invoices.filter((i) => i.job === this), args); },
      lineItems(args: Arguments) { return page(this.lines, args); },
      ...more,
    };
    this.jobs.push(job);
    return job;
  }

  private addVisit(job: Record_, title: string | null, day: string | null, from: string | null, to: string | null, users: readonly Record_[], more: Record_ = {}): Record_ {
    const visit: Record_ = {
      __typename: 'Visit', id: gid('Visit', 7000 + this.nextNumber()), title, instructions: null, allDay: false, isComplete: false,
      startAt: day && from ? at(day, from) : null, endAt: day && to ? at(day, to) : null,
      job, client: job.client, property: job.property, users: [...users],
      assignedUsers(args: Arguments) { return page(this.users, args); },
      ...more,
    };
    this.visits.push(visit);
    return visit;
  }

  private addInvoice(job: Record_ | null, invoiceStatus: string, lines: Record_[], rate: typeof TAX | null): Record_ {
    const [subtotal, taxAmount] = [sum(lines), rate ? taxOn(lines, rate.tax) : 0];
    const number = 3000 + this.invoices.length + 1;
    const invoice = {
      id: gid('Invoice', number), invoiceNumber: String(number), subject: job?.title ?? 'For services rendered', invoiceStatus, job,
      jobberWebUri: `https://secure.getjobber.com/invoices/${number}`, client: job?.client,
      amounts: { subtotal, taxAmount, total: round(subtotal + taxAmount) },
      jobs(args: Arguments) { return page(job ? [job] : [], args); },
    };
    this.invoices.push(invoice);
    return invoice;
  }

  // What each query and mutation answers

  private readonly root: Record_ = {
    account: () => DEMO_ACCOUNT,
    clients: ({ searchTerm, ...args }: Arguments) => page(this.clients.filter((c) => matches(searchTerm, c.name)), args),
    quotes: ({ filter, searchTerm, ...args }: Arguments) =>
      page(
        this.quotes.filter(
          (q) => (!filter?.status || q.quoteStatus === filter.status) && (!filter?.clientId || q.client.id === filter.clientId) && matches(searchTerm, q.title, q.quoteNumber, q.client.name),
        ),
        args,
      ),
    quote: ({ id }: Record_) => this.byId(this.quotes, id),
    jobs: ({ filter, searchTerm, ...args }: Arguments) =>
      page(this.jobs.filter((j) => (!filter?.status || j.jobStatus === filter.status) && matches(searchTerm, j.title, String(j.jobNumber), j.client.name)), args),
    job: ({ id }: Record_) => this.byId(this.jobs, id),
    visits: ({ filter, ...args }: Arguments) =>
      page(
        this.visits
          .filter((v) => within(v.startAt, filter?.startAt) && (!filter?.assignedTo || v.users.some((u: Record_) => u.id === filter.assignedTo)))
          .sort((a, b) => String(a.startAt).localeCompare(String(b.startAt))),
        args,
      ),
    visit: ({ id }: Record_) => this.byId(this.visits, id),
    invoice: ({ id }: Record_) => this.byId(this.invoices, id),
    users: ({ filter, ...args }: Arguments) =>
      page(Object.values(TEAM).filter((u) => ('deactivated' in u ? 'DEACTIVATED' : 'ACTIVATED') === (filter?.status ?? 'ACTIVATED')), args),
    scheduledItems: ({ filter, ...args }: Arguments) => {
      const [from, to] = [Date.parse(filter!.occursWithin.startAt), Date.parse(filter!.occursWithin.endAt)];
      const overlaps = (item: Record_) => item.startAt && Date.parse(item.startAt) <= to && Date.parse(item.endAt) >= from;
      return page(
        [...this.visits, ...this.events].filter((item) => overlaps(item) && item.users.some((u: Record_) => filter!.assignedTo.includes(u.id))),
        args,
      );
    },

    jobCreate: ({ input }: Record_) =>
      this.change('jobCreate', input, 'job', () => {
        const where = [...this.quotes.map((q) => q.property), ...this.jobs.map((j) => j.property)].find((p) => p.id === input.propertyId);
        if (!where) return 'Property does not exist';
        const quote = this.byId(this.quotes, input.quoteId);
        const owner = quote?.client ?? this.jobs.find((j) => j.property === where)!.client;
        const lines = (input.lineItems ?? []).map((l: Record_) => line(l.name, l.quantity, l.unitPrice, { description: l.description ?? '', taxable: l.taxable ?? false }));
        const { invoicingType: billingType } = input.invoicing;
        // Jobber's help pages say converting a quote marks it Converted. They do not say whether the API does.
        if (quote) quote.quoteStatus = 'converted';
        return this.addJob(Math.max(...this.jobs.map((j) => j.jobNumber)) + 1, input.title ?? null, owner, where, lines, { quote, billingType, instructions: input.instructions ?? null });
      }),

    visitCreate: ({ jobId, input }: Record_) => {
      const result = this.change('visitCreate', { jobId, ...input }, 'visit', () => {
        const job = this.byId(this.jobs, jobId);
        if (!job) return 'Job does not exist';
        const [{ title, instructions, schedule }] = input.visits;
        const users = Object.values(TEAM).filter((u) => schedule.teamMemberIdsToAssign?.includes(u.id));
        return this.addVisit(job, title, schedule.startAt.date, schedule.startAt.time.slice(0, 5), schedule.endAt.time.slice(0, 5), users, {
          instructions, endAt: at(schedule.endAt.date, schedule.endAt.time.slice(0, 5)),
        });
      });
      return { createdVisits: result.visit ? [result.visit] : [], userErrors: result.userErrors };
    },

    visitEditSchedule: ({ id, input }: Record_) =>
      this.change('visitEditSchedule', { id, ...input }, 'visit', () => {
        const visit = this.byId(this.visits, id);
        if (!visit) return 'Visit does not exist';
        return Object.assign(visit, {
          allDay: false, startAt: at(input.startAt.date, input.startAt.time.slice(0, 5)), endAt: at(input.endAt.date, input.endAt.time.slice(0, 5)),
        });
      }),

    invoiceCreate: ({ input }: Record_) =>
      this.change('invoiceCreate', input, 'invoice', () => {
        if (input.propertyId && input.jobIds?.length) return 'Cannot set a property when jobs or visits are attached';
        const job = this.byId(this.jobs, input.jobIds?.[0]);
        if (!job) return 'Job does not exist';
        const lines = input.lineItems.map((l: Record_) => line(l.name, l.quantity, l.unitPrice, { taxable: l.taxable ?? false }));
        return this.addInvoice(job, input.markSent ? 'awaiting_payment' : 'draft', lines, input.tax.taxRateId === TAX.id ? TAX : null);
      }),

    appDisconnect: () => {
      this.accessToken = this.refreshToken = '';
      return { app: { name: 'Jobber for Claude' }, userErrors: [] };
    },
  };

  private byId = (rows: Record_[], id: string | undefined): Record_ | null => rows.find((row) => row.id === id) ?? null;

  private change(name: string, input: Record_, record: string, save: () => Record_ | string): Record_ {
    if (this.trouble === 'refused') {
      this.trouble = null;
      return { [record]: null, userErrors: [{ message: 'Account is read only right now.', path: ['input'] }] };
    }
    const saved = save();
    if (typeof saved === 'string') return { [record]: null, userErrors: [{ message: saved, path: ['input'] }] };
    if (this.trouble === 'saved_differently') {
      this.trouble = null;
      if ('startAt' in saved) saved.startAt = at(demoDay(5), '06:00');
      else if ('lines' in saved) saved.lines[0].totalPrice += 10;
      else saved.invoiceStatus = 'awaiting_payment';
    }
    this.changes.push({ name, input });
    this.onSaved?.();
    return { [record]: saved, userErrors: [] };
  }

  // The two addresses the server talks to

  /** Where tests and the demo send the server's requests. */
  readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    if (url === 'https://api.getjobber.com/api/oauth/token') return this.token(new URLSearchParams(String(init.body)));
    if (url === 'https://api.getjobber.com/api/graphql') return this.graphql(new Headers(init.headers), JSON.parse(String(init.body)));
    throw new Error(`Unexpected request in the demo: ${url}`);
  };

  private token(form: URLSearchParams): Response {
    const isRefresh = form.get('grant_type') === 'refresh_token';
    if (isRefresh && form.get('refresh_token') !== this.refreshToken) {
      return new Response('The provided refresh token is not valid.', { status: 401 });
    }
    if (!isRefresh && (form.get('code') !== 'demo-code' || !form.get('code_verifier'))) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    if (isRefresh) this.refreshes++;
    // Each refresh token works once: handing out a new one ends the old one.
    const turn = this.nextNumber();
    this.accessToken = `access-${turn}`;
    this.refreshToken = `refresh-${turn}`;
    return Response.json({ access_token: this.accessToken, refresh_token: this.refreshToken, token_type: 'bearer', expires_in: 3600 });
  }

  /** End the access token early, as Jobber may. */
  expireAccessToken(): void {
    this.accessToken = 'ended';
  }

  private async graphql(headers: Headers, { query, variables }: { query: string; variables: Record_ }): Promise<Response> {
    if (!this.accessToken || headers.get('Authorization') !== `Bearer ${this.accessToken}`) return new Response('Unauthorized', { status: 401 });
    const document = parse(query);
    const operation = document.definitions[0] as OperationDefinitionNode;
    const cost = costOf(operation.selectionSet, variables);
    this.requests.push({ name: operation.name?.value ?? '', version: headers.get('X-JOBBER-GRAPHQL-VERSION'), cost });

    const isWrite = operation.operation === 'mutation';
    if (isWrite && this.trouble === 'server_error') {
      this.trouble = null;
      return new Response('Service temporarily unavailable', { status: 503 });
    }
    const throttled = cost > this.budget || (isWrite && this.trouble === 'throttled');
    const extensions = (actualQueryCost: number) => ({
      cost: { requestedQueryCost: cost, actualQueryCost, throttleStatus: { maximumAvailable: 10_000, currentlyAvailable: this.budget, restoreRate: 500 } },
      versioning: { version: headers.get('X-JOBBER-GRAPHQL-VERSION') },
    });
    if (throttled) {
      if (isWrite) this.trouble = null;
      return Response.json({
        errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED', documentation: 'https://developer.getjobber.com/docs/using_jobbers_api/api_rate_limits' } }],
        extensions: extensions(0),
      });
    }

    const invalid = validate(schema, document);
    if (invalid.length) return Response.json({ errors: invalid.map(({ message }) => ({ message })), extensions: extensions(0) });
    const hiddenField = operation.selectionSet.selections.map((s) => (s as FieldNode).name.value).find((name) => this.hidden.has(name));
    if (hiddenField) {
      const message = `The field ${hiddenField} on an object of type ${isWrite ? 'Mutation' : 'Query'} was hidden due to permissions`;
      return Response.json({ data: null, errors: [{ message, path: [hiddenField] }], extensions: extensions(0) });
    }
    this.budget -= cost;
    const losesAnswer = isWrite && this.trouble === 'saved_but_no_answer';
    const result = await graphql({ schema, source: query, rootValue: this.root, variableValues: variables });
    if (losesAnswer) {
      this.trouble = null;
      throw new TypeError('network connection lost');
    }
    return Response.json({ ...result, extensions: extensions(cost) });
  }
}

const matches = (search: string | undefined, ...values: string[]) => !search || values.some((value) => value?.toLowerCase().includes(search.toLowerCase()));

/** Jobber's published cost rule: one point a field, and a connection costs its fields times `first`. */
function costOf(selection: SelectionSetNode, variables: Record_): number {
  let cost = 0;
  for (const field of selection.selections) {
    if (field.kind !== Kind.FIELD) continue;
    const { name, arguments: args, selectionSet } = field;
    if (!selectionSet) {
      cost += 1;
      continue;
    }
    const inner = costOf(selectionSet, variables);
    const isConnection = selectionSet.selections.some((s) => s.kind === Kind.FIELD && ['nodes', 'edges'].includes(s.name.value));
    if (!isConnection) {
      cost += ['nodes', 'edges', 'node'].includes(name.value) ? inner : 1 + inner;
      continue;
    }
    const first = args?.find((a) => a.name.value === 'first')?.value;
    const size = first?.kind === Kind.INT ? Number(first.value) : first?.kind === Kind.VARIABLE ? Number(variables[first.name.value] ?? 100) : 100;
    cost += 1 + size * inner;
  }
  return cost;
}
