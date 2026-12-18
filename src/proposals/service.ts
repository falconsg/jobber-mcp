/**
 * Propose, approve, reject.
 *
 * Claude can only reach `propose` and `list`. `approve` is called by the approvals
 * page after a person on the approver list clicks the button.
 */
import { sha256 } from '../crypto';
import { currentAccount } from '../jobber/connection';
import { type JobberClient, peopleOn, safeLink } from '../jobber/client';
import { badInput, JobberError } from '../jobber/errors';
import { showSchedule, toInstant } from '../time';
import type { ProposalRow, ProposalStatus, Vault } from '../vault/store';
import { type Draft, isSameAmount, jobName, prepare, type Prepared, subjectOf, type Summary } from './prepare';

/** The record in Jobber that came out of an approval. */
export interface SavedRecord {
  id: string;
  label: string;
  url: string | null;
}

export interface Proposal {
  id: string;
  status: ProposalStatus;
  summary: Summary;
  warnings: string[];
  created: number;
  createdBy: string;
  decided: number | null;
  decidedBy: string | null;
  record: SavedRecord | null;
  note: string | null;
}

interface Plan {
  draft: Draft;
  summary: Summary;
  variables: Prepared['variables'];
}

export interface ApprovalResult {
  outcome: 'done' | 'review_again' | 'blocked' | 'not_pending' | 'failed' | 'try_again' | 'uncertain';
  message: string;
}

export interface ServiceOptions {
  changesEnabled: boolean;
  timezone: string;
  now?: () => number;
}

const newId = () =>
  `JBP-${[...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}`;

export function toProposal({ account: _account, plan, warnings, record, ...rest }: ProposalRow): Proposal {
  return {
    ...rest,
    summary: (JSON.parse(plan) as Plan).summary,
    warnings: JSON.parse(warnings) as string[],
    record: record ? (JSON.parse(record) as SavedRecord) : null,
  };
}

export const isOpen = ({ status }: Proposal) => ['pending', 'applying', 'uncertain'].includes(status);

/** Stands for the warnings a page showed, so a click can only approve what the person saw. */
export const warningsSeen = (warnings: string[]) => sha256(JSON.stringify(warnings));

export class ProposalService {
  private readonly now: () => number;

  constructor(
    private readonly jobber: JobberClient,
    private readonly vault: Vault,
    private readonly options: ServiceOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  get changesEnabled(): boolean {
    return this.options.changesEnabled;
  }

  async propose(draft: Draft, who: string): Promise<{ proposal: Proposal; existing: boolean }> {
    const account = await currentAccount(this.vault);
    const id = newId();
    const prepared = await this.prepare(draft, id, account.id);
    const saved = await this.vault.propose({
      id,
      account: account.id,
      fingerprint: subjectOf(draft),
      plan: JSON.stringify({ draft, summary: prepared.summary, variables: prepared.variables } satisfies Plan),
      warnings: JSON.stringify(prepared.warnings),
      createdBy: who,
      now: this.now(),
    });
    if ('full' in saved) throw badInput('Too many proposals are waiting. Someone has to approve or reject some first');
    const proposal = toProposal(saved.proposal);
    if (!saved.existing) await this.log(who, 'proposed', id);
    else if (JSON.stringify((JSON.parse(saved.proposal.plan) as Plan).draft) !== JSON.stringify(draft)) {
      throw badInput(`There is already an open proposal about this, ${proposal.id}, with other details. An approver has to decide on that one first`);
    }
    return { proposal, existing: saved.existing };
  }

  /** Every open proposal and the newest decided ones, for the Jobber account that was connected last. */
  async list(decided = 50): Promise<Proposal[]> {
    const { accountId } = await this.vault.connection();
    return accountId ? (await this.vault.proposals(accountId, decided)).map(toProposal) : [];
  }

  async reject(id: string, who: string): Promise<boolean> {
    if (!(await this.load(id))) return false;
    const done = await this.vault.reject(id, who, this.now());
    if (done) await this.log(who, 'rejected', id);
    return done;
  }

  async resolve(id: string, isInJobber: boolean, who: string): Promise<boolean> {
    if (!(await this.load(id))) return false;
    const done = await this.vault.resolve(id, isInJobber, who, this.now());
    if (done) await this.log(who, isInJobber ? 'confirmed in Jobber' : 'confirmed not in Jobber', id);
    return done;
  }

  /**
   * Carry out an approved proposal once.
   *
   * 1. Prepare it again from what Jobber says now. If the request or anything the
   *    person saw would be different, stop.
   * 2. If there is a warning that was not on the page they clicked (`seen`), show it and ask again.
   * 3. Claim the proposal in the vault, so a double click cannot send it twice.
   * 4. Send it once, read it back, and compare.
   */
  async approve(id: string, who: string, seen: string): Promise<ApprovalResult> {
    if (!this.options.changesEnabled) {
      return { outcome: 'blocked', message: 'Changes are switched off on this server (CHANGES_ENABLED).' };
    }
    const row = await this.load(id);
    if (row?.status !== 'pending') return { outcome: 'not_pending', message: 'This proposal is no longer waiting for approval.' };
    const { draft, summary, variables } = JSON.parse(row.plan) as Plan;

    try {
      const current = await this.prepare(draft, id, row.account);
      const changed = whatChanged({ summary, variables }, current);
      if (changed) {
        return await this.stopped(id, `Nothing was changed. ${changed} since this was proposed. Reject it and ask for a new proposal.`);
      }
      if ((await warningsSeen(current.warnings)) !== seen) {
        await this.vault.setWarnings(id, JSON.stringify(current.warnings));
        return await this.stopped(id, 'Nothing was changed. The warnings are different from the ones your page showed. Check them below, then approve again if this is still right.', 'review_again');
      }
    } catch (error) {
      if (error instanceof JobberError) return this.stopped(id, `Nothing was changed. ${error.message}.`);
      throw error;
    }

    if (!(await this.vault.claim(id, who, this.now()))) {
      return this.stopped(id, 'Nothing was changed. Another change is being made or needs checking first.');
    }
    await this.log(who, 'approved', id);
    const result = await this.carryOut(id, { draft, summary, variables });
    await this.log(who, result.outcome === 'done' ? 'done in Jobber' : `result: ${result.outcome.replace('_', ' ')}`, id);
    return result;
  }

  /** Why nothing was sent. With a double click, the reason is often that the other click has just done it. */
  private async stopped(id: string, message: string, outcome: 'blocked' | 'review_again' = 'blocked'): Promise<ApprovalResult> {
    if ((await this.vault.proposal(id))?.status === 'pending') return { outcome, message };
    return { outcome: 'not_pending', message: 'This proposal was already approved or decided. Reload the page to see the result.' };
  }

  private async carryOut(id: string, plan: Plan): Promise<ApprovalResult> {
    let recordId: string | null = null;
    let record: SavedRecord | null = null;
    try {
      recordId = await this.send(plan);
      if (!recordId) return await this.unclear(id, null, 'Jobber answered without saying which record it saved.');
      record = { id: recordId, label: 'the record', url: plan.summary.source.url };

      const check = await this.readBack(plan, recordId);
      record = check.record;
      if (check.differs) {
        return await this.unclear(id, record, `Jobber saved ${record.label}, but ${check.differs} does not match what was approved.`);
      }
      await this.vault.finish(id, 'done', JSON.stringify(record), check.note);
      return { outcome: 'done', message: `Done in Jobber: ${record.label}.${check.note ? ` ${check.note}.` : ''}` };
    } catch (error) {
      // Once Jobber has saved something, no later error can mean "nothing was changed".
      if (!recordId && error instanceof JobberError && error.definite) {
        const refused = error.code === 'refused';
        await this.vault.finish(id, refused ? 'failed' : 'pending', null, error.message);
        return { outcome: refused ? 'failed' : 'try_again', message: `Nothing was changed. ${error.message}.` };
      }
      const reason = error instanceof JobberError ? error.message : "Jobber's answer could not be read";
      return this.unclear(id, record, recordId ? `Jobber saved the change, but it could not be checked. ${reason}.` : `${reason}. The change may have been saved.`);
    }
  }

  private send({ draft, variables }: Plan): Promise<string | null> {
    switch (draft.kind) {
      case 'job':
        return this.jobber.createJob(variables);
      case 'visit':
        return this.jobber.createVisit(variables);
      case 'move':
        return this.jobber.moveVisit(variables);
      case 'invoice':
        return this.jobber.createInvoice(variables);
    }
  }

  /** Read the saved record and name the first thing that is not what was approved. */
  private async readBack(plan: Plan, recordId: string): Promise<{ record: SavedRecord; differs: string | null; note: string | null }> {
    const { draft, summary, variables } = plan;
    const { timezone } = this.options;

    if (draft.kind === 'job') {
      const job = await this.jobber.job(recordId);
      const total = job.lineItems.nodes.reduce((all: number, line: { totalPrice: number }) => all + line.totalPrice, 0);
      const differs =
        job.quote?.id !== draft.quote_id ? 'the quote it belongs to'
        : job.property?.id !== variables.input.propertyId ? 'the property'
        : !isSameAmount(total, summary.total ?? 0) ? 'the total'
        : null;
      const note = job.quote?.quoteStatus === 'converted' ? null : 'Jobber still shows the quote as not converted';
      return { record: { id: recordId, label: jobName(job), url: safeLink(job.jobberWebUri) }, differs, note };
    }

    if (draft.kind === 'invoice') {
      const invoice = await this.jobber.invoice(recordId);
      const differs =
        invoice.invoiceStatus !== 'draft' ? `its status (${invoice.invoiceStatus.replaceAll('_', ' ')})`
        : !invoice.jobs.nodes.some((job: { id: string }) => job.id === draft.job_id) ? 'the job it belongs to'
        : invoice.client?.id !== variables.input.clientId ? 'the client'
        : !isSameAmount(invoice.amounts.total, summary.total ?? 0, 5) ? 'the total' // Jobber may round the tax of each line
        : null;
      const label = `draft invoice ${invoice.invoiceNumber}`;
      return { record: { id: recordId, label, url: safeLink(invoice.jobberWebUri) }, differs, note: 'It is a draft. Check it in Jobber and send it from there' };
    }

    const visit = await this.jobber.visit(recordId);
    const isAt = (value: string | null, local: string) => value !== null && Date.parse(value) === toInstant(local, timezone);
    const assigned = peopleOn(visit).map(({ id }) => id).sort();
    const wanted = [...(summary.assigned ?? [])].sort();
    const differs =
      !isAt(visit.startAt, draft.start) || !isAt(visit.endAt, draft.end) ? 'the time'
      : assigned.join() !== wanted.join() ? 'who is assigned'
      : null;
    const label = `visit on ${jobName(visit.job).toLowerCase()}, ${showSchedule(visit as never, timezone)}`;
    return { record: { id: recordId, label, url: safeLink(visit.job.jobberWebUri) }, differs, note: null };
  }

  private async unclear(id: string, record: SavedRecord | null, message: string): Promise<ApprovalResult> {
    await this.vault.finish(id, 'uncertain', record && JSON.stringify(record), message);
    return { outcome: 'uncertain', message: `${message} Someone has to check in Jobber.` };
  }

  /** The request and warnings, including anything only this server remembers. */
  private async prepare(draft: Draft, id: string, account: string): Promise<Prepared> {
    const prepared = await prepare(draft, id, { jobber: this.jobber, timezone: this.options.timezone, now: this.now() });
    if (draft.kind === 'move') return prepared; // moving the same visit again is normal
    const twin = await this.vault.doneTwin(account, subjectOf(draft));
    if (!twin) return prepared;
    const record = twin.record ? ` (${(JSON.parse(twin.record) as SavedRecord).label})` : '';
    return { ...prepared, warnings: [`This was already done once through this server as ${twin.id}${record}. Approve only if that one was deleted`, ...prepared.warnings] };
  }

  /** A proposal, if it belongs to the Jobber account that is connected now. */
  private async load(id: string): Promise<ProposalRow | null> {
    const [row, { accountId }] = await Promise.all([this.vault.proposal(id), this.vault.connection()]);
    return row && row.account === accountId ? row : null;
  }

  private log(who: string, action: string, detail: string): Promise<void> {
    return this.vault.addAudit(this.now(), who, action, detail);
  }
}

/** Null when the person would see, and Jobber would get, exactly the same. */
function whatChanged(before: Pick<Prepared, 'summary' | 'variables'>, after: Prepared): string | null {
  if (JSON.stringify(before.summary) === JSON.stringify(after.summary) && JSON.stringify(before.variables) === JSON.stringify(after.variables)) return null;
  const now = new Map(after.summary.details);
  const labels = before.summary.details.filter(([label, value]) => now.get(label) !== value).map(([label]) => `"${label}"`);
  if (JSON.stringify(before.summary.lines) !== JSON.stringify(after.summary.lines)) labels.push('"Lines"');
  return labels.length ? `${labels.join(', ')} changed in Jobber` : 'The record changed in Jobber';
}
