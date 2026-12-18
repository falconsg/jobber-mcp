/** From a proposal to a change in Jobber, and everything that should stop one. */
import { beforeEach, describe, expect, it } from 'vitest';
import { type DemoEnvironment, demoEnvironment, JORDAN, MORGAN } from '../demo/environment';
import { DEMO_TIMEZONE, demoDay, gid, TEAM } from '../demo/fake-jobber';
import type { Draft } from '../src/proposals/prepare';
import { type Proposal, warningsSeen } from '../src/proposals/service';
import { buildServices } from '../src/services';
import { toInstant } from '../src/time';
import type { Vault } from '../src/vault/store';

let demo: DemoEnvironment;
beforeEach(async () => {
  demo = await demoEnvironment();
});

const quote = (number: number) => demo.jobber.find(demo.jobber.quotes, number);
const job = (number: number) => demo.jobber.find(demo.jobber.jobs, number);
const visit = (title: string) => demo.jobber.visit(title);
const propose = async (draft: Draft) => (await demo.services.proposals.propose(draft, JORDAN)).proposal;
const approve = async ({ id, warnings }: Proposal) => demo.services.proposals.approve(id, MORGAN, await warningsSeen(warnings));
const stored = async ({ id }: Proposal) => (await demo.services.proposals.list()).find((p) => p.id === id)!;
const at = (day: string, time: string) => new Date(toInstant(`${day}T${time}`, DEMO_TIMEZONE)).toISOString();
const detail = (p: Proposal, label: string) => p.summary.details.find(([l]) => l === label)?.[1];

const newJob = (number = 1042): Draft => ({ kind: 'job', quote_id: quote(number).id });
const newInvoice = (number = 2098): Draft => ({ kind: 'invoice', job_id: job(number).id, due_in_days: 30 });
const moveDrain = (day = demoDay(2), start = '13:00', end = '15:00'): Draft => ({
  kind: 'move', visit_id: visit('Drain cleaning').id, start: `${day}T${start}`, end: `${day}T${end}`,
});
const newVisit = (more: Partial<Extract<Draft, { kind: 'visit' }>> = {}): Draft => ({
  kind: 'visit', job_id: job(2101).id, start: `${demoDay(3)}T09:00`, end: `${demoDay(3)}T10:00`, assign_to: [TEAM.robin.id], ...more,
});

describe('a job from a quote', () => {
  it('copies the chosen lines, starts without visits and tells nobody', async () => {
    const proposal = await propose(newJob());
    expect(demo.jobber.changes).toHaveLength(0);
    expect(detail(proposal, 'Not chosen, left out')).toBe('Expansion tank');
    expect(detail(proposal, 'Text only, left out')).toBe('Warranty');

    expect((await approve(proposal)).outcome).toBe('done');
    const [{ name, input }] = demo.jobber.changes;
    expect(name).toBe('jobCreate');
    expect(input).toMatchObject({
      propertyId: quote(1042).property.id,
      quoteId: quote(1042).id,
      title: 'Water heater replacement',
      instructions: `Approved as ${proposal.id}.`,
      invoicing: { invoicingType: 'FIXED_PRICE', invoicingSchedule: 'NEVER' },
      scheduling: { createVisits: false, notifyTeam: false },
    });
    expect(input.lineItems).toEqual([
      { name: '50 gallon water heater', description: 'Gas, 12 year warranty', quantity: 1, unitPrice: 1450, taxable: true, saveToProductsAndServices: false, quoteLineItemId: expect.any(String) },
      { name: 'Installation', description: 'Includes removing the old unit', quantity: 5, unitPrice: 120, taxable: false, saveToProductsAndServices: false, quoteLineItemId: expect.any(String) },
    ]);
    expect((await stored(proposal)).record).toMatchObject({ label: 'Job 2104', url: 'https://secure.getjobber.com/work_orders/2104' });
  });

  it('includes an optional line the client chose', async () => {
    quote(1042).lines[2].recommended = true;
    const proposal = await propose(newJob());
    expect(proposal.summary.lines).toHaveLength(3);
    expect(proposal.summary.total).toBe(2235);
  });

  it.each([
    ['not approved', 1044, 'not approved'],
    ['a deposit', 1043, 'discount or a deposit'],
    ['converted already', 1031, 'already has a job: 2098'],
  ])('refuses a quote with %s', async (_, number, reason) => {
    await expect(propose(newJob(number))).rejects.toThrow(reason);
  });

  it('refuses a discount, missing property, or lines that do not add up', async () => {
    quote(1042).extra = { discountAmount: 50 };
    await expect(propose(newJob())).rejects.toThrow('discount');
    quote(1042).extra = { subtotal: 1999 };
    await expect(propose(newJob())).rejects.toThrow('do not add up');
    quote(1042).property = null;
    await expect(propose(newJob())).rejects.toThrow('no property');
  });

  it('says so when Jobber did not mark the quote as converted', async () => {
    const proposal = await propose(newJob());
    const { amounts } = quote(1042);
    expect(amounts.total).toBe(2166);
    Object.defineProperty(quote(1042), 'quoteStatus', { get: () => 'approved', set: () => {} });
    expect((await approve(proposal)).message).toContain('not converted');
  });
});

describe('visits', () => {
  it('adds a visit with the right people, without asking Jobber to notify anyone', async () => {
    const proposal = await propose(newVisit({ instructions: 'Use the back door.' }));
    expect(proposal.warnings).toEqual([]);
    expect(proposal.summary.clientMessages).toMatch(/automatic visit reminders/);
    expect((await approve(proposal)).outcome).toBe('done');
    expect(demo.jobber.changes[0].input).toEqual({
      jobId: job(2101).id,
      visits: [
        {
          title: 'Drain cleaning',
          instructions: `Use the back door.\n\nApproved as ${proposal.id}.`,
          schedule: {
            startAt: { date: demoDay(3), time: '09:00:00', timezone: 'America/Denver' },
            endAt: { date: demoDay(3), time: '10:00:00', timezone: 'America/Denver' },
            teamMemberIdsToAssign: [TEAM.robin.id],
            notifyTeam: false,
          },
        },
      ],
    });
  });

  it('warns about a clash, but not about visits that only touch', async () => {
    const clash = await propose(moveDrain(demoDay(1)));
    expect(clash.warnings).toEqual([expect.stringMatching(/^Casey Sample is already booked then: visit "Furnace tune-up", .* 1:00 PM to 3:00 PM$/)]);
    await demo.services.proposals.reject(clash.id, MORGAN);
    expect((await propose(moveDrain(demoDay(1), '11:00', '13:00'))).warnings).toEqual([]);
  });

  it('warns about other calendar items and names everyone who is busy', async () => {
    const { warnings } = await propose(newVisit({ start: `${demoDay(1)}T08:00`, end: `${demoDay(1)}T09:00`, assign_to: [TEAM.casey.id, TEAM.robin.id] }));
    expect(warnings).toEqual([expect.stringMatching(/^Casey Sample and Robin Example are already booked then: event "Team meeting"/)]);
  });

  it('warns when the job already has a visit then, whoever is assigned', async () => {
    const { warnings } = await propose(newVisit({ start: `${demoDay()}T10:00`, end: `${demoDay()}T12:00` }));
    expect(warnings).toEqual([expect.stringMatching(/^Job 2101 already has a visit then: .* assigned to Casey Sample$/)]);
  });

  it('finds a repeated visit on a job with a visit every day', async () => {
    const template = visit('Drain cleaning');
    demo.jobber.visits.unshift(
      ...Array.from({ length: 24 }, (_, i) => ({ ...template, id: gid('Visit', 900 + i), startAt: at(demoDay(i - 20), '09:00'), endAt: at(demoDay(i - 20), '10:00') })),
    );
    expect((await propose(newVisit())).warnings).toEqual([expect.stringMatching(/^Job 2101 already has a visit then/)]);
  });

  it('gives a visit without a date its first time', async () => {
    const proposal = await propose({ kind: 'move', visit_id: visit('Filter change').id, start: `${demoDay()}T09:00`, end: `${demoDay()}T10:00` });
    expect([detail(proposal, 'Now'), detail(proposal, 'Assigned to')]).toEqual(['Not scheduled', 'Nobody']);
    expect((await approve(proposal)).outcome).toBe('done');
    expect(visit('Filter change').startAt).not.toBeNull();
  });

  it('refuses a time that makes no sense', async () => {
    await expect(propose(moveDrain(demoDay(2), '15:00', '13:00'))).rejects.toThrow('after the start');
    await expect(propose(moveDrain(demoDay(-30)))).rejects.toThrow('already passed');
    await expect(propose(moveDrain(demoDay(), '09:00', '11:00'))).rejects.toThrow('already at that time');
  });

  it('refuses completed visits, closed jobs and people who left', async () => {
    const done = demo.jobber.visits.find((v) => v.isComplete)!;
    await expect(propose({ ...moveDrain(), visit_id: done.id } as Draft)).rejects.toThrow('already complete');
    await expect(propose(newVisit({ assign_to: [TEAM.former.id] }))).rejects.toThrow('not an active team member');
    job(2101).completedAt = '2026-12-01T00:00:00Z';
    await expect(propose(moveDrain())).rejects.toThrow('closed');
    await expect(propose(newVisit())).rejects.toThrow('closed');
  });
});

describe('a draft invoice', () => {
  it('bills the job lines with the tax of the quote, as a draft', async () => {
    const proposal = await propose(newInvoice());
    expect([detail(proposal, 'Subtotal'), detail(proposal, 'Tax'), detail(proposal, 'Total')]).toEqual(['469.00', '23.12, Sales tax (8%)', '492.12']);
    expect((await approve(proposal)).message).toContain('draft invoice 3002');
    const { input } = demo.jobber.changes[0];
    expect(input).toMatchObject({
      clientId: job(2098).client.id, jobIds: [job(2098).id], markSent: false, dueDetails: { invoiceNet: 30 },
      tax: { taxCalculationMethod: 'EXCLUSIVE', taxRateId: gid('TaxRate', 7) },
    });
    expect(input).not.toHaveProperty('propertyId');
    expect(demo.jobber.invoices.at(-1)!.invoiceStatus).toBe('draft');
  });

  it('accepts a closed job without visits, and says when there is no tax rate', async () => {
    job(2101).completedAt = '2026-12-01T00:00:00Z';
    job(2101).property = { ...job(2101).property, taxRate: null };
    const proposal = await propose(newInvoice(2101));
    expect(detail(proposal, 'Tax')).toBe('None. The property has no tax rate in Jobber');
    expect((await approve(proposal)).outcome).toBe('done');
  });

  it.each([
    ['has an invoice', 2099, 'already has an invoice: 3001 (awaiting payment)'],
    ['is not finished', 2101, 'not finished'],
    ['is recurring', 2103, 'recurring'],
  ])('refuses a job that %s', async (_, number, reason) => {
    await expect(propose(newInvoice(number))).rejects.toThrow(reason);
  });

  it('allows a new invoice after the old one was voided', async () => {
    demo.jobber.invoices[0].invoiceStatus = 'voided';
    expect((await propose(newInvoice(2099))).status).toBe('pending');
  });

  it('refuses when money is handled elsewhere: automatic payments, deposits, prices with tax', async () => {
    job(2098).willClientBeAutomaticallyCharged = true;
    await expect(propose(newInvoice())).rejects.toThrow('automatically');
    job(2098).willClientBeAutomaticallyCharged = false;
    quote(1031).extra = { depositAmount: 100 };
    await expect(propose(newInvoice())).rejects.toThrow('deposit');
    quote(1031).extra = { total: 469 };
    await expect(propose(newInvoice())).rejects.toThrow('includes tax');
  });
});

describe('approving', () => {
  it('sends a change once when a person clicks twice', async () => {
    const proposal = await propose(newJob());
    const outcomes = (await Promise.all([approve(proposal), approve(proposal)])).map((r) => r.outcome).sort();
    expect(outcomes).toEqual(['done', 'not_pending']);
    expect(demo.jobber.changes).toHaveLength(1);
  });

  it.each([['job', newJob], ['move', moveDrain], ['visit', newVisit], ['invoice', newInvoice]])('does not tell a late second click that no %s was made', async (_, draft) => {
    const proposal = await propose(draft());
    const answers = [await demo.vault.proposal(proposal.id)]; // what the second click saw before the first was done
    expect((await approve(proposal)).outcome).toBe('done');
    const late = new Proxy(demo.vault, {
      get: (vault, key: keyof Vault) => (key === 'proposal' ? async (id: string) => answers.pop() ?? vault.proposal(id) : vault[key]),
    });
    const second = await buildServices(demo.env, late, demo.jobber.fetch).proposals.approve(proposal.id, MORGAN, await warningsSeen([]));
    expect(answers).toEqual([]);
    expect(second.message).toContain('already approved');
    expect(demo.jobber.changes).toHaveLength(1);
  });

  it.each<[string, () => Draft, () => void, string]>([
    ['the quote price', newJob, () => Object.assign(quote(1042).lines[0], { unitPrice: 1500, totalPrice: 1500 }), '"Total before tax", "Lines" changed'],
    ['the quote status', newJob, () => void (quote(1042).quoteStatus = 'changes_requested'), 'not approved'],
    ['the visit time', moveDrain, () => void (visit('Drain cleaning').startAt = at(demoDay(), '08:00')), '"Now" changed'],
    ['who is assigned', moveDrain, () => void (visit('Drain cleaning').users = [TEAM.robin]), '"Assigned to" changed'],
    ['whether the visit is done', moveDrain, () => void (visit('Drain cleaning').isComplete = true), 'already complete'],
    ['the job lines', newInvoice, () => Object.assign(job(2098).lines[1], { quantity: 2, totalPrice: 240 }), '"Subtotal", "Total", "Lines" changed'],
    ['a hidden detail that would be sent', newInvoice, () => void (job(2098).lines[1].taxable = true), 'changed'],
  ])('stops when %s changed after the proposal', async (_, draft, change, reason) => {
    const proposal = await propose(draft());
    change();
    const result = await approve(proposal);
    expect(result).toMatchObject({ outcome: 'blocked', message: expect.stringContaining(reason) });
    expect(demo.jobber.changes).toHaveLength(0);
    expect((await stored(proposal)).status).toBe('pending');
  });

  it('stops when someone made the job or invoice in Jobber in the meantime', async () => {
    const [first, second] = [await propose(newJob()), await propose(newInvoice())];
    job(2101).quote = quote(1042);
    expect((await approve(first)).message).toContain('already has a job: 2101');
    demo.jobber.invoices[0].job = job(2098);
    expect((await approve(second)).message).toContain('already has an invoice');
  });

  it('asks again when a clash appeared that the page did not show', async () => {
    const proposal = await propose(moveDrain());
    Object.assign(visit('Furnace tune-up'), { startAt: at(demoDay(2), '13:30'), endAt: at(demoDay(2), '14:00') });
    expect((await approve(proposal)).outcome).toBe('review_again');
    const updated = await stored(proposal);
    expect(updated.warnings).toHaveLength(1);
    expect((await approve(updated)).outcome).toBe('done');
  });

  it('does nothing while changes are switched off', async () => {
    demo = await demoEnvironment({ CHANGES_ENABLED: 'false' });
    expect((await approve(await propose(newJob()))).outcome).toBe('blocked');
    expect(demo.jobber.changes).toHaveLength(0);
  });

  it('warns before doing something this server already did', async () => {
    await approve(await propose(newJob()));
    demo.jobber.jobs.pop(); // deleted in Jobber
    quote(1042).quoteStatus = 'approved';
    const again = await propose(newJob());
    expect(again.warnings[0]).toMatch(/already done once through this server as JBP-.* \(Job 2104\)/);
  });
});

describe('one open proposal for each record', () => {
  it('returns the open one when asked for the same thing again', async () => {
    const first = await demo.services.proposals.propose(newJob(), JORDAN);
    const second = await demo.services.proposals.propose(newJob(), MORGAN);
    expect([second.existing, second.proposal.id]).toEqual([true, first.proposal.id]);
  });

  it('refuses another one about the same visit with a different time', async () => {
    const { id } = await propose(moveDrain());
    await expect(propose(moveDrain(demoDay(3)))).rejects.toThrow(`${id}, with other details`);
  });
});

describe('when Jobber does not answer clearly', () => {
  it.each(['saved_but_no_answer', 'server_error', 'saved_differently'] as const)('stops everything after "%s" until a person has looked', async (trouble) => {
    const [first, second] = [await propose(moveDrain()), await propose(newJob())];
    demo.jobber.trouble = trouble;
    expect((await approve(first)).outcome).toBe('uncertain');
    expect((await stored(first)).status).toBe('uncertain');
    expect((await approve(second)).message).toContain('needs checking first');

    expect(await demo.services.proposals.resolve(first.id, trouble !== 'server_error', MORGAN)).toBe(true);
    expect((await stored(first)).status).toBe(trouble === 'server_error' ? 'pending' : 'done');
    expect((await approve(second)).outcome).toBe('done');
  });

  it('notices when a moved visit lost the person assigned to it', async () => {
    const proposal = await propose(moveDrain());
    demo.jobber.onSaved = () => void (visit('Drain cleaning').users = []);
    expect(await approve(proposal)).toMatchObject({ outcome: 'uncertain', message: expect.stringContaining('who is assigned') });
  });

  it.each([['refused', 'failed', 'failed'], ['throttled', 'try_again', 'pending']] as const)('knows nothing was saved after "%s"', async (trouble, outcome, status) => {
    const proposal = await propose(newInvoice());
    demo.jobber.trouble = trouble;
    expect((await approve(proposal)).outcome).toBe(outcome);
    expect((await stored(proposal)).status).toBe(status);
    expect(demo.jobber.changes).toHaveLength(0);
  });

  it('does not call a saved change a failure when reading it back fails', async () => {
    const proposal = await propose(newJob());
    demo.jobber.onSaved = () => demo.jobber.hidden.add('job');
    const result = await approve(proposal);
    expect(demo.jobber.changes).toHaveLength(1);
    expect(result).toMatchObject({ outcome: 'uncertain', message: expect.stringContaining('saved the change, but it could not be checked') });
  });

  it('lets a person settle a change whose request died, but only after two minutes', async () => {
    let now = Date.now();
    demo = await demoEnvironment({}, { now: () => now });
    const { id } = await propose(newJob());
    expect(await demo.vault.claim(id, MORGAN, now)).toBe(true);
    expect(await demo.services.proposals.resolve(id, false, MORGAN)).toBe(false);
    now += 121_000;
    expect(await demo.services.proposals.resolve(id, false, MORGAN)).toBe(true);
    expect((await stored({ id } as Proposal)).status).toBe('pending');
  });
});
