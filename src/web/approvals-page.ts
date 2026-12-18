/** The page where a person approves or rejects what Claude proposed. */
import { approvalMark, money } from '../proposals/prepare';
import { isOpen, type Proposal } from '../proposals/service';
import type { AuditRow, ConnectionStatus, ProposalStatus } from '../vault/store';
import { showMoment } from '../time';
import { escapeHtml, page } from './html';

type Shown = Proposal & { /** Sent back with the form: stands for the warnings on this page. */ seen: string };

export interface ApprovalsView {
  email: string;
  csrf: string;
  connection: ConnectionStatus;
  accountName: string | null;
  changesEnabled: boolean;
  timezone: string;
  proposals: Shown[];
  audit: AuditRow[];
  message?: string;
}

/** Escape, and keep "9:00 AM" on one line. */
const e = (value: string | number | null | undefined) => escapeHtml(String(value ?? '')).replace(/(\d) ([AP]M)\b/g, '$1&nbsp;$2');

const STATUS: Record<ProposalStatus, string> = {
  pending: 'Waiting',
  applying: 'Being sent',
  done: 'Done',
  rejected: 'Rejected',
  failed: 'Refused by Jobber',
  uncertain: 'Needs checking',
};
const KIND = {
  job: { name: 'New job', approve: 'Approve and create job', found: 'the new job' },
  visit: { name: 'New visit', approve: 'Approve and add visit', found: 'the new visit' },
  move: { name: 'Move a visit', approve: 'Approve and move visit', found: 'the visit at its new time' },
  invoice: { name: 'Draft invoice', approve: 'Approve and create draft', found: 'a new draft invoice' },
} as const;

function buttons(view: ApprovalsView, action: string, options: { value?: string; label: string; primary?: boolean }[], hidden: Record<string, string> = {}): string {
  const fields = Object.entries({ csrf: view.csrf, ...hidden }).map(([name, value]) => `<input type="hidden" name="${name}" value="${e(value)}">`);
  return `<form method="post" action="${action}" class="actions">${fields.join('')}
${options
    .map((o) => `<button${o.primary ? ' class="primary"' : ''}${o.value ? ` name="decision" value="${o.value}"` : ''}>${e(o.label)}</button>`)
    .join('')}</form>`;
}

const link = (url: string | null | undefined, label: string) => (url ? `<a href="${e(url)}">${e(label)}</a>` : e(label));

function lines({ summary }: Proposal): string {
  if (!summary.lines.length) return '';
  const rows = summary.lines
    .map(
      (l) => `<tr><td>${e(l.name)}${l.description ? `<br><span class="soft small">${e(l.description)}</span>` : ''}</td>
<td class="num">${e(l.quantity)} x ${money(l.unitPrice)}</td><td class="num">${money(l.total)}</td></tr>`,
    )
    .join('');
  return `<table class="lines"><tr><th>Line</th><th class="num">Quantity and price</th><th class="num">Amount</th></tr>${rows}</table>`;
}

function decision(view: ApprovalsView, proposal: Shown): string {
  const { id, status, summary, warnings, record } = proposal;
  const kind = KIND[summary.kind];
  if (status === 'pending') {
    const warning = warnings.length
      ? `<div class="note"><strong>Check this first:</strong><ul>${warnings.map((w) => `<li>${e(w)}</li>`).join('')}</ul></div>`
      : '';
    return `${warning}${proposal.note ? `<p class="soft">Last attempt: ${e(proposal.note)}.</p>` : ''}${buttons(
      view,
      '/approvals/decide',
      [
        { value: 'approve', label: warnings.length ? `${kind.approve} anyway` : kind.approve, primary: true },
        { value: 'reject', label: 'Reject' },
      ],
      { id, seen: proposal.seen },
    )}`;
  }
  const title = status === 'applying' ? 'This is being sent to Jobber.' : record ? 'This needs checking in Jobber.' : 'This may or may not be in Jobber.';
  const mark = summary.kind === 'job' || summary.kind === 'visit' ? ` Its instructions say <strong class="keep">${e(approvalMark(id))}</strong>` : '';
  return `<div class="note"><strong>${title}</strong>
${proposal.note ? `<p>${e(proposal.note)}</p>` : ''}<p>Nothing else can be changed until this is settled. Open ${link(record?.url ?? summary.source.url, summary.source.label)} in Jobber and look for ${kind.found}.${mark}</p></div>
${buttons(view, '/approvals/resolve', [
    { value: 'found', label: 'It is there and correct' },
    { value: 'missing', label: summary.kind === 'move' ? 'It has not moved' : 'It is not there' },
  ], { id })}`;
}

function card(view: ApprovalsView, proposal: Shown): string {
  const { summary: s, id } = proposal;
  const row = ([label, value]: [string, string]) => `<dt>${e(label)}</dt><dd>${e(value)}</dd>`;
  return `<section class="card" id="${e(id)}">
<p class="soft small">${KIND[s.kind].name}</p><h3>${e(s.title)}</h3>
<dl>${s.details.map(row).join('')}</dl>
${lines(proposal)}
${s.instructions ? `<div class="text">${e(s.instructions)}</div>` : ''}
<dl><dt>Message to client</dt><dd><strong>${e(s.clientMessages.slice(0, s.clientMessages.indexOf('.') + 1))}</strong>${e(s.clientMessages.slice(s.clientMessages.indexOf('.') + 1))}</dd>
<dt>Proposed</dt><dd>through Claude by ${e(proposal.createdBy)}, ${e(showMoment(proposal.created, view.timezone))}</dd>
<dt>Number</dt><dd>${e(id)}</dd><dt>In Jobber</dt><dd>${link(s.source.url, s.source.label)}</dd></dl>
${decision(view, proposal)}</section>`;
}

function history(proposals: Proposal[]): string {
  if (!proposals.length) return '';
  const rows = proposals
    .map(({ status, summary, record, note, decidedBy }) => {
      const client = summary.details.find(([label]) => label === 'Client')?.[1];
      const result = status === 'done' ? `<span class="done-text">${link(record?.url, record ? `Done: ${record.label}` : STATUS.done)}</span>` : `<span class="${status}">${STATUS[status]}</span>`;
      return `<tr><td>${KIND[summary.kind].name}: ${e(summary.title)}<br><span class="soft small">${e(client)}</span></td>
<td>${result}${note ? `<br><span class="soft small">${e(note)}.</span>` : ''}</td><td class="soft small">${e(decidedBy)}</td></tr>`;
    })
    .join('');
  return `<h2>Decided</h2><div class="card"><table><tr><th class="wide">What</th><th>Result</th><th>By</th></tr>${rows}</table></div>`;
}

function connection(view: ApprovalsView): string {
  if (view.connection === 'connected') {
    return `<details><summary>Jobber connection</summary><div class="card"><p>Connected to <strong>${e(view.accountName)}</strong>. Claude reads Jobber through this connection, and approved changes are made with it.</p>
${buttons(view, '/jobber/disconnect', [{ label: 'Disconnect Jobber' }])}</div></details>`;
  }
  const text = view.connection === 'needs_reconnect' ? 'The connection to Jobber has ended. Connect it again to carry on.' : 'Connect the Jobber account that Claude should work with.';
  return `<div class="note"><p>${text} You need to be an admin in Jobber.</p>${buttons(view, '/jobber/connect', [{ label: 'Connect Jobber', primary: true }])}</div>`;
}

export function approvalsPage(view: ApprovalsView): string {
  const open = view.proposals.filter(isOpen);
  const isConnected = view.connection === 'connected';
  const audit = view.audit
    .map((a) => `<tr><td>${e(showMoment(a.at, view.timezone))}</td><td>${e(a.who)}</td><td>${e(a.action)}</td><td>${e(a.detail)}</td></tr>`)
    .join('');
  return page(
    'Approvals',
    `<div class="top"><div><h1>Approvals</h1><p class="soft">${view.accountName ? `${e(view.accountName)} in Jobber, signed` : 'Signed'} in as ${e(view.email)}</p></div>
${buttons(view, '/logout', [{ label: 'Sign out' }])}</div>
${view.message ? `<div class="done" role="status"><p>${e(view.message)}</p></div>` : ''}
${isConnected ? '' : connection(view)}
${view.changesEnabled ? '' : '<div class="note"><p>Changes are switched off on this server, so nothing can be approved right now.</p></div>'}
<h2>Waiting for you</h2>
${open.length ? open.map((p) => card(view, p)).join('') : '<div class="card"><p>Nothing is waiting. Proposals from Claude appear here.</p></div>'}
${history(view.proposals.filter((p) => !isOpen(p)))}
${audit ? `<details><summary>Activity</summary><div class="card small"><table><tr><th>Time</th><th>Who</th><th>Action</th><th>Detail</th></tr>${audit}</table></div></details>` : ''}
${isConnected ? connection(view) : ''}`,
    false,
  );
}
