/**
 * Turn what Claude asked for into exactly what would be sent to Jobber.
 *
 * `prepare` reads the records, refuses what doesn't fit, and returns the request, the
 * words the approver sees, and any warnings. It runs when a change is proposed and
 * again when it is approved. If the second result differs, something changed in
 * Jobber in between and nothing is sent.
 */
import { z } from 'zod';
import type { Row } from '../jobber/api';
import { type JobberClient, type Person, peopleOn, safeLink, showAddress } from '../jobber/client';
import { badInput } from '../jobber/errors';
import { LocalTime, showSchedule, toInstant, toJobberInput } from '../time';

/** Jobber's ids are base64 text such as "Z2lkOi8vSm9iYmVyL0pvYi8xMjM0". */
export const IdInput = z.string().regex(/^[A-Za-z0-9+/_-]{8,200}={0,2}$/, 'Use the id exactly as a find tool returned it');

const when = {
  start: LocalTime.describe("Start in the business's local time, like 2026-12-21T09:00"),
  end: LocalTime.describe("End in the business's local time, like 2026-12-21T11:00"),
};

export const JobInput = z.strictObject({ quote_id: IdInput.describe('An approved quote, from find_quotes') });
export const VisitInput = z.strictObject({
  job_id: IdInput.describe('From find_jobs'),
  ...when,
  assign_to: z.array(IdInput).max(10).default([]).describe('Ids from find_team_members. Empty leaves the visit unassigned'),
  title: z.string().trim().min(1).max(200).optional().describe("Leave out to use the job's title"),
  instructions: z.string().trim().min(1).max(2000).optional().describe('Notes for the team'),
});
export const MoveInput = z.strictObject({ visit_id: IdInput.describe('From find_visits'), ...when });
export const InvoiceInput = z.strictObject({
  job_id: IdInput.describe('A finished job, from find_jobs'),
  due_in_days: z.number().int().min(0).max(90).default(30).describe('Days from the invoice date until payment is due'),
});

export type Draft =
  | ({ kind: 'job' } & z.output<typeof JobInput>)
  | ({ kind: 'visit' } & z.output<typeof VisitInput>)
  | ({ kind: 'move' } & z.output<typeof MoveInput>)
  | ({ kind: 'invoice' } & z.output<typeof InvoiceInput>);

export interface Line {
  name: string;
  description: string;
  quantity: number;
  unitPrice: number;
  total: number;
}

/** The proposal as a person reads it: names, not ids. */
export interface Summary {
  kind: Draft['kind'];
  title: string;
  /** Label and value, in the order to show them. */
  details: [string, string][];
  lines: Line[];
  /** What the lines come to: before tax for a job, with tax for an invoice. */
  total: number | null;
  instructions: string | null;
  /** Ids of the people a visit should have afterwards. */
  assigned?: string[];
  /** Whether the client hears about this from Jobber. */
  clientMessages: string;
  /** Where to look in Jobber before and after. */
  source: { label: string; url: string | null };
}

export interface Prepared {
  summary: Summary;
  /** The variables of the one mutation that will be sent. */
  variables: Row;
  /** Clashes and look-alikes. The approver has to have seen each one. */
  warnings: string[];
}

export interface Context {
  jobber: JobberClient;
  timezone: string;
  now: number;
}

/**
 * What Jobber's help pages say about messages to clients. README.md links each page.
 * None of the pages covers changes made through the API, so the page says what is documented.
 */
export const CLIENT_MESSAGES = {
  job: 'None. Jobber sends a booking confirmation only when someone sends it, and this job starts without visits, so no visit reminder is set yet.',
  visit: "None about this change. Jobber's automatic visit reminders, if they are on, go out for this time. If the visit is near, one can go out right away.",
  move: "None about this change. Jobber's own app asks whether to tell the client about a new time, and this server can't, so tell them yourself if they need to know. Jobber's automatic visit reminders, if they are on, go out for the new time. If the visit is near, one can go out right away.",
  invoice: 'None. It is saved as a draft, and someone has to send it in Jobber.',
} as const;

/** Found by a person who has to check in Jobber whether a change arrived. Only the team sees instructions. */
export const approvalMark = (id: string) => `Approved as ${id}.`;

export function prepare(draft: Draft, id: string, context: Context): Promise<Prepared> {
  switch (draft.kind) {
    case 'job':
      return prepareJob(draft.quote_id, id, context);
    case 'visit':
      return prepareVisit(draft, id, context);
    case 'move':
      return prepareMove(draft, context);
    case 'invoice':
      return prepareInvoice(draft, context);
  }
}

/** The one record a draft is about. Two open proposals for the same one are never allowed. */
export function subjectOf(draft: Draft): string {
  switch (draft.kind) {
    case 'job':
      return `job:${draft.quote_id}`;
    case 'visit':
      return `visit:${draft.job_id}:${draft.start}`;
    case 'move':
      return `move:${draft.visit_id}`;
    case 'invoice':
      return `invoice:${draft.job_id}`;
  }
}

export const money = (amount: number) => amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cents = (amount: number) => Math.round(amount * 100);
export const isSameAmount = (a: number, b: number, tolerance = 1) => Math.abs(cents(a) - cents(b)) <= tolerance;
const sum = (lines: Row[]) => lines.reduce((total, line) => total + cents(line.totalPrice), 0) / 100;

const toLine = (line: Row): Line => ({
  name: line.name,
  description: line.description ?? '',
  quantity: line.quantity,
  unitPrice: line.unitPrice,
  total: line.totalPrice,
});
const lineInput = ({ name, description, quantity, unitPrice, taxable }: Row) => ({
  name,
  ...(description ? { description } : {}),
  quantity,
  unitPrice,
  taxable: taxable === true,
});

function allLines(record: Row, name: string): Row[] {
  if (record.lineItems.pageInfo.hasNextPage) throw badInput(`${name} has more than 100 lines, which is too many to check here`);
  return record.lineItems.nodes;
}

const quoteName = (quote: Row) => `Quote ${quote.quoteNumber}`;
export const jobName = (job: Row) => `Job ${job.jobNumber}`;
const isClosed = (job: Row) => job.jobStatus === 'archived' || Boolean(job.completedAt);

async function prepareJob(quoteId: string, id: string, { jobber }: Context): Promise<Prepared> {
  const quote = await jobber.quote(quoteId);
  const name = quoteName(quote);
  const existing = quote.jobs?.nodes ?? [];
  if (existing.length) throw badInput(`${name} already has a job: ${existing.map((job: Row) => job.jobNumber).join(', ')}`);
  if (quote.quoteStatus !== 'approved') throw badInput(`${name} is not approved. Its status is ${quote.quoteStatus.replaceAll('_', ' ')}`);
  if (!quote.property) throw badInput(`${name} has no property, and Jobber needs one for a job`);
  // The API has no way to carry these over, so the client could be billed the wrong amount later.
  if (cents(quote.amounts.discountAmount) || cents(quote.amounts.depositAmount)) {
    throw badInput(`${name} has a discount or a deposit, which Jobber's API cannot copy to a job. Use Convert to Job in Jobber`);
  }

  const lines = allLines(quote, name);
  const isIncluded = (line: Row) => !line.textOnly && (!line.optional || line.recommended === true);
  const included = lines.filter(isIncluded);
  const optional = lines.filter((line) => !line.textOnly && !isIncluded(line)).map((line) => line.name);
  const textOnly = lines.filter((line) => line.textOnly).map((line) => line.name);
  if (!included.length) throw badInput(`${name} has no lines to copy`);
  if (!isSameAmount(sum(included), quote.amounts.subtotal)) {
    throw badInput(`The lines of ${name} do not add up to its subtotal. Use Convert to Job in Jobber`);
  }

  const title = quote.title || name;
  return {
    summary: {
      kind: 'job',
      title,
      details: [
        ['Client', quote.client.name],
        ['Property', showAddress(quote.property)],
        ['From', `${name}, approved`],
        ['Total before tax', money(quote.amounts.subtotal)],
        ...(optional.length ? [['Not chosen, left out', optional.join(', ')] as [string, string]] : []),
        ...(textOnly.length ? [['Text only, left out', textOnly.join(', ')] as [string, string]] : []),
        ['Visits', 'None yet. Schedule them after the job exists'],
        ['Invoicing', 'One fixed price. Jobber will not invoice it or remind you to'],
      ],
      lines: included.map(toLine),
      total: quote.amounts.subtotal,
      instructions: null,
      clientMessages: CLIENT_MESSAGES.job,
      source: { label: name, url: safeLink(quote.jobberWebUri) },
    },
    variables: {
      input: {
        propertyId: quote.property.id,
        quoteId: quote.id,
        title,
        instructions: approvalMark(id),
        // NEVER: with any other schedule Jobber can create, and for some clients charge, invoices by itself.
        invoicing: { invoicingType: 'FIXED_PRICE', invoicingSchedule: 'NEVER' },
        scheduling: { createVisits: false, notifyTeam: false },
        lineItems: included.map((line) => ({ ...lineInput(line), saveToProductsAndServices: false, quoteLineItemId: line.id })),
      },
    },
    warnings: [],
  };
}

/** Check a new time and give it back as two moments. */
function period({ start, end }: { start: string; end: string }, { timezone, now }: Context): [number, number] {
  const [from, to] = [toInstant(start, timezone), toInstant(end, timezone)];
  if (to <= from) throw badInput('The end has to be after the start');
  if (to - from > 31 * 86_400_000) throw badInput('A visit cannot be longer than 31 days here');
  if (from <= now) throw badInput('The start has already passed');
  return [from, to];
}

const touches = (item: Row, from: number, to: number) =>
  Boolean(item.startAt) && Date.parse(item.startAt) < to && Date.parse(item.endAt ?? item.startAt) > from;

const KINDS: Record<string, string> = { Visit: 'visit', Event: 'event', Task: 'task', BasicTask: 'task', Assessment: 'assessment' };

/** What the assigned people already have in their calendars during the new time. */
async function clashes(people: Person[], [from, to]: [number, number], { jobber, timezone }: Context, except: string[]): Promise<string[]> {
  if (!people.length) return [];
  const { items, complete } = await jobber.schedule(people.map(({ id }) => id), from, to);
  const found = items
    .filter((item) => !except.includes(item.id) && touches(item, from, to))
    .map((item) => {
      const busy = people.filter(({ id }) => item.assignedUsers?.nodes.some((user: Row) => user.id === id));
      const who = busy.map(({ name }) => name).join(' and ') || 'Someone assigned';
      const kind = KINDS[item.__typename] ?? 'calendar item';
      return `${who} ${busy.length > 1 ? 'are' : 'is'} already booked then: ${kind} "${item.title || 'Untitled'}", ${showSchedule(item as never, timezone)}`;
    });
  const shown = found.slice(0, 10);
  if (found.length > shown.length) shown.push(`${found.length - shown.length} more clashes`);
  if (!complete) shown.push('There is too much on the calendar then to check all of it. Look at the schedule in Jobber');
  return shown;
}

const names = (people: Person[]) => people.map(({ name }) => name).join(', ') || 'Nobody';

async function activePeople(jobber: JobberClient, ids: string[]): Promise<Person[]> {
  if (!ids.length) return [];
  const found = new Map<string, Person>();
  let after: string | undefined;
  do {
    const { rows, next } = await jobber.team({ first: 100, after });
    for (const person of rows) found.set(person.id, person);
    after = next ?? undefined;
  } while (after && ids.some((id) => !found.has(id)));
  return ids.map((id) => {
    const person = found.get(id);
    if (!person) throw badInput('One of the people to assign is not an active team member. Look them up with find_team_members');
    return person;
  });
}

async function prepareVisit(draft: Extract<Draft, { kind: 'visit' }>, id: string, context: Context): Promise<Prepared> {
  const { jobber, timezone } = context;
  const time = period(draft, context);
  const job = await jobber.job(draft.job_id);
  const name = jobName(job);
  if (isClosed(job)) throw badInput(`${name} is closed. Reopen it in Jobber first`);
  const people = await activePeople(jobber, [...new Set(draft.assign_to)]);

  // The same job twice at the same time is most likely a repeat, whoever is assigned.
  const repeats: Row[] = [];
  let after: string | undefined;
  do {
    const { rows, next } = await jobber.jobVisits(draft.job_id, { first: 20, after }, [time[0] - 31 * 86_400_000, time[1]]);
    repeats.push(...rows.filter((visit) => touches(visit, ...time)));
    after = next ?? undefined;
  } while (after);
  const repeatWarnings = repeats.map((visit) =>
      `${name} already has a visit then: "${visit.title || 'Untitled'}", ${showSchedule(visit as never, timezone)}, assigned to ${names(peopleOn(visit))}`,
  );
  const title = draft.title ?? job.title ?? name;

  return {
    summary: {
      kind: 'visit',
      title,
      details: [
        ['Client', job.client.name],
        ['Property', showAddress(job.property)],
        ['Job', `${job.jobNumber}${job.title ? `, ${job.title}` : ''}`],
        ['When', showSchedule({ startAt: new Date(time[0]).toISOString(), endAt: new Date(time[1]).toISOString() }, timezone)],
        ['Assigned to', names(people)],
      ],
      lines: [],
      total: null,
      instructions: draft.instructions ?? null,
      assigned: people.map((person) => person.id),
      clientMessages: CLIENT_MESSAGES.visit,
      source: { label: name, url: safeLink(job.jobberWebUri) },
    },
    variables: {
      jobId: job.id,
      input: {
        visits: [
          {
            title,
            instructions: [draft.instructions, approvalMark(id)].filter(Boolean).join('\n\n'),
            schedule: {
              startAt: toJobberInput(draft.start, timezone),
              endAt: toJobberInput(draft.end, timezone),
              teamMemberIdsToAssign: people.map((person) => person.id),
              notifyTeam: false,
            },
          },
        ],
      },
    },
    warnings: [...repeatWarnings, ...(await clashes(people, time, context, repeats.map((visit) => visit.id)))],
  };
}

async function prepareMove(draft: Extract<Draft, { kind: 'move' }>, context: Context): Promise<Prepared> {
  const { jobber, timezone } = context;
  const time = period(draft, context);
  const visit = await jobber.visit(draft.visit_id);
  const job = visit.job;
  if (visit.isComplete) throw badInput('That visit is already complete');
  if (isClosed(job)) throw badInput(`${jobName(job)} is closed. Reopen it in Jobber first`);
  if (visit.assignedUsers?.pageInfo?.hasNextPage) throw badInput('More than 20 people are assigned to that visit, which is too many to check here');
  if (!visit.allDay && visit.startAt && Date.parse(visit.startAt) === time[0] && Date.parse(visit.endAt) === time[1]) {
    throw badInput('The visit is already at that time');
  }
  const people = peopleOn(visit);

  return {
    summary: {
      kind: 'move',
      title: visit.title || job.title || jobName(job),
      details: [
        ['Client', visit.client.name],
        ['Property', showAddress(visit.property)],
        ['Job', `${job.jobNumber}${job.title ? `, ${job.title}` : ''}`],
        ['Now', showSchedule(visit as never, timezone)],
        ['New time', showSchedule({ startAt: new Date(time[0]).toISOString(), endAt: new Date(time[1]).toISOString() }, timezone)],
        ['Assigned to', `${names(people)}${people.length ? ' (stays the same)' : ''}`],
      ],
      lines: [],
      total: null,
      instructions: null,
      assigned: people.map((person) => person.id),
      clientMessages: CLIENT_MESSAGES.move,
      source: { label: jobName(job), url: safeLink(job.jobberWebUri) },
    },
    variables: { id: visit.id, input: { startAt: toJobberInput(draft.start, timezone), endAt: toJobberInput(draft.end, timezone) } },
    warnings: await clashes(people, time, context, [visit.id]),
  };
}

async function prepareInvoice({ job_id, due_in_days }: Extract<Draft, { kind: 'invoice' }>, { jobber }: Context): Promise<Prepared> {
  const job = await jobber.job(job_id);
  const name = jobName(job);
  const live = job.invoices.nodes.filter((invoice: Row) => invoice.invoiceStatus !== 'voided');
  if (live.length) {
    throw badInput(`${name} already has an invoice: ${live.map((i: Row) => `${i.invoiceNumber} (${i.invoiceStatus.replaceAll('_', ' ')})`).join(', ')}`);
  }
  if (job.invoices.pageInfo.hasNextPage) throw badInput(`${name} has too many invoices to check here`);
  if (job.jobType !== 'ONE_OFF' || job.billingType !== 'FIXED_PRICE') {
    throw badInput(`${name} is a recurring job or is billed per visit. Invoice it in Jobber`);
  }
  const isFinished = Boolean(job.completedAt) || (job.visits.nodes.length > 0 && job.visitsInfo.incompleteTotal === 0);
  if (!isFinished) throw badInput(`${name} is not finished. Close it in Jobber, or complete its visits, first`);
  if (job.willClientBeAutomaticallyCharged) {
    throw badInput(`${name} is set to charge the client automatically. Invoice it in Jobber`);
  }
  const { quote } = job;
  if (quote) {
    const { subtotal, discountAmount, depositAmount, taxAmount, total } = quote.amounts;
    if (cents(discountAmount) || cents(depositAmount)) {
      throw badInput(`${quoteName(quote)}, which ${name} came from, has a discount or a deposit. Invoice the job in Jobber so it is taken into account`);
    }
    if (!isSameAmount(subtotal + taxAmount, total)) {
      throw badInput(`${quoteName(quote)}, which ${name} came from, includes tax in its prices. Invoice the job in Jobber`);
    }
  }

  const lines = allLines(job, name);
  if (!lines.length) throw badInput(`${name} has no lines to invoice`);
  const rate: Row | null = (quote ? quote.taxDetails?.totalTaxRate : job.property?.taxRate) ?? null;
  const subtotal = sum(lines);
  const tax = cents((sum(lines.filter((line) => line.taxable)) * (rate?.tax ?? 0)) / 100) / 100;
  const title = job.title || name;

  return {
    summary: {
      kind: 'invoice',
      title,
      details: [
        ['Client', job.client.name],
        ['Property', showAddress(job.property)],
        ['Job', `${job.jobNumber}, finished`],
        ['Subtotal', money(subtotal)],
        ['Tax', rate ? `${money(tax)}, ${rate.label}` : `None. The ${quote ? 'quote' : 'property'} has no tax rate in Jobber`],
        ['Total', money(subtotal + tax)],
        ['Payment due', due_in_days ? `${due_in_days} days after the invoice date` : 'On the invoice date'],
      ],
      lines: lines.map(toLine),
      total: subtotal + tax,
      instructions: null,
      clientMessages: CLIENT_MESSAGES.invoice,
      source: { label: name, url: safeLink(job.jobberWebUri) },
    },
    variables: {
      input: {
        clientId: job.client.id,
        // Jobber refuses a property next to a job: the job already has one.
        jobIds: [job.id],
        subject: title,
        markSent: false,
        dueDetails: { invoiceNet: due_in_days },
        tax: { taxCalculationMethod: 'EXCLUSIVE', ...(rate ? { taxRateId: rate.id } : {}) },
        lineItems: lines.map(lineInput),
      },
    },
    warnings: [],
  };
}
