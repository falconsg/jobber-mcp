/** The tools, called by the official MCP client. */
import { beforeEach, describe, expect, it } from 'vitest';
import { type DemoEnvironment, demoEnvironment, MORGAN } from '../demo/environment';
import { DEMO_TIMEZONE, demoDay, TEAM } from '../demo/fake-jobber';
import { connectClient } from '../demo/mcp-client';
import type { ToolCallLog } from '../src/log';
import { warningsSeen } from '../src/proposals/service';
import { toInstant } from '../src/time';

let demo: DemoEnvironment;
let tools: Awaited<ReturnType<typeof connectClient>>;
let log: ToolCallLog[];
beforeEach(async () => {
  demo = await demoEnvironment();
  log = [];
  tools = await connectClient(demo, (entry) => log.push(entry));
});

describe('the tools', () => {
  it('are all read-only or proposals', async () => {
    const { tools: all } = await tools.client.listTools();
    const readOnly = all.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name);
    const others = all.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name);
    expect(readOnly).toEqual(['find_clients', 'find_quotes', 'find_jobs', 'find_visits', 'find_team_members', 'get_proposals']);
    expect(others).toEqual(['propose_job', 'propose_visit', 'propose_visit_move', 'propose_invoice']);
  });

  it('never change Jobber, whatever is proposed', async () => {
    const { jobs, quotes } = demo.jobber;
    const time = { start: `${demoDay(3)}T09:00`, end: `${demoDay(3)}T10:00` };
    const results = [
      await tools.call('propose_job', { quote_id: demo.jobber.find(quotes, 1042).id }),
      await tools.call('propose_visit', { job_id: demo.jobber.find(jobs, 2101).id, ...time, assign_to: [TEAM.robin.id] }),
      await tools.call('propose_visit_move', { visit_id: demo.jobber.visit('Drain cleaning').id, ...time }),
      await tools.call('propose_invoice', { job_id: demo.jobber.find(jobs, 2098).id }),
    ];
    expect(results.map(({ data }) => data.proposal.status)).toEqual(['pending', 'pending', 'pending', 'pending']);
    expect(demo.jobber.changes).toHaveLength(0);
  });

  it('find what a proposal needs', async () => {
    const { data: clients } = await tools.call('find_clients', { search: 'harriet' });
    const { data: quotes } = await tools.call('find_quotes', { client_id: clients.clients[0].id });
    expect(quotes.approved_quotes).toMatchObject([{ number: '1042', client: { name: 'Harriet Sample' }, link: 'https://secure.getjobber.com/quotes/1042' }]);
    const { data: jobs } = await tools.call('find_jobs', { status: 'requires_invoicing' });
    expect(jobs.jobs.map((j: any) => j.number)).toEqual([2098, 2099]);
    const { data: team } = await tools.call('find_team_members');
    expect(team.team_members.map((p: any) => p.name)).toEqual(['Casey Sample', 'Robin Example']);
  });

  it('find visits by day in local time, by person, and by job', async () => {
    const titles = async (args: object) => (await tools.call('find_visits', args as never)).data.visits.map((v: any) => v.title);
    demo.jobber.visit('Drain cleaning').startAt = new Date(toInstant(`${demoDay()}T23:30`, DEMO_TIMEZONE)).toISOString(); // the next day in UTC
    expect(await titles({ from: demoDay(), to: demoDay() })).toEqual(['Drain cleaning']);
    expect(await titles({ from: demoDay(), to: demoDay(1), assigned_to: TEAM.robin.id })).toEqual([]);
    expect(await titles({ job_id: demo.jobber.find(demo.jobber.jobs, 2102).id })).toEqual(['Furnace tune-up', 'Filter change']);
    expect((await tools.call('find_visits', { from: demoDay(1), to: demoDay() })).error).toContain('from first');
    expect((await tools.call('find_visits', { from: demoDay() })).error).toContain('Give from and to');
  });

  it('pass warnings and the approval link on to Claude', async () => {
    const visit_id = demo.jobber.visit('Drain cleaning').id;
    const { data } = await tools.call('propose_visit_move', { visit_id, start: `${demoDay(1)}T13:00`, end: `${demoDay(1)}T14:00` });
    expect(data.approve_at).toBe(`http://localhost:8788/approvals#${data.proposal.id}`);
    expect(data.proposal.warnings[0]).toContain('Casey Sample is already booked');
    expect(data.proposal.message_to_client).toContain('reminders');
    expect(data.message).toContain('a person has to approve');
  });

  it('report what became of a proposal', async () => {
    const { data } = await tools.call('propose_job', { quote_id: demo.jobber.find(demo.jobber.quotes, 1042).id });
    await demo.services.proposals.approve(data.proposal.id, MORGAN, await warningsSeen([]));
    const { data: after } = await tools.call('get_proposals');
    expect(after).toMatchObject({ total_open: 0, proposals: [{ status: 'done', in_jobber: 'Job 2104' }] });
  });

  it('refuse ids and times that are not real', async () => {
    const visit_id = demo.jobber.visit('Drain cleaning').id;
    await expect(tools.call('propose_job', { quote_id: 'quote 1042' })).resolves.toHaveProperty('error');
    await expect(tools.call('propose_visit_move', { visit_id, start: '2026-02-30T09:00', end: '2026-02-30T10:00' })).resolves.toHaveProperty('error');
  });

  it('log who did what, without the content', async () => {
    await tools.call('find_clients', { search: 'Harriet' });
    await tools.call('propose_job', { quote_id: demo.jobber.find(demo.jobber.quotes, 1044).id });
    expect(log).toMatchObject([
      { user: 'jordan@example.com', tool: 'find_clients', outcome: 'ok' },
      { tool: 'propose_job', outcome: 'rejected', reason: 'bad_input' },
    ]);
    expect(JSON.stringify(log)).not.toContain('Harriet');
  });
});
