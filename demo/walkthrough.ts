/** `npm run demo`: a quote becomes a job, a visit moves in spite of a clash, a finished job gets a draft invoice. */
import { warningsSeen } from '../src/proposals/service';
import { demoEnvironment, MORGAN } from './environment';
import { DEMO_ACCOUNT, demoDay } from './fake-jobber';
import { connectClient } from './mcp-client';

const heading = (text: string) => console.log(`\n${text}\n${'-'.repeat(text.length)}`);
const say = (text: string) => console.log(`  ${text}`);

export async function run(): Promise<void> {
  const demo = await demoEnvironment();
  const { client, call } = await connectClient(demo);
  const { proposals } = demo.services;
  const changes = () => `Changes made in Jobber so far: ${demo.jobber.changes.length}`;
  /** Click Approve on a page that shows these warnings. */
  const approve = async (id: string, warnings: string[] = []) => (await proposals.approve(id, MORGAN, await warningsSeen(warnings))).message;
  const show = (proposal: Record<string, any>, labels: string[]) => {
    say(`${proposal.id}: ${proposal.kind}, "${proposal.title}"`);
    for (const label of labels) say(`  ${label}: ${proposal[label]}`);
    for (const warning of proposal.warnings) say(`  Warning: ${warning}`);
    say(`  Message to client: ${proposal.message_to_client}`);
  };

  console.log(`Company: ${DEMO_ACCOUNT.name}. Everything here is made up and runs on this computer.`);
  console.log('Jordan asks Claude. Morgan approves.');

  heading('1. What Claude can use');
  for (const tool of (await client.listTools()).tools) say(tool.name);
  say('There is no tool to approve, create, move, send or delete.');

  heading('2. "Harriet said yes. Set up the job."');
  const [quote] = (await call('find_quotes', { search: 'Harriet' })).data.approved_quotes;
  const job = (await call('propose_job', { quote_id: quote.id })).data;
  show(job.proposal, ['Client', 'From', 'Total before tax', 'Not chosen, left out']);
  say(job.message);
  say(changes());
  const clicks = await Promise.all([approve(job.proposal.id), approve(job.proposal.id)]);
  say('Morgan approves and clicks twice by accident:');
  for (const message of clicks) say(`  ${message}`);
  say(changes());
  say(`Asked again: ${(await call('propose_job', { quote_id: quote.id })).error}`);

  heading('3. "Move the bakery\'s drain cleaning to the next day at 1 PM."');
  const { visits } = (await call('find_visits', { from: demoDay(), to: demoDay() })).data;
  const move = (await call('propose_visit_move', { visit_id: visits[0].id, start: `${demoDay(1)}T13:00`, end: `${demoDay(1)}T15:00` })).data;
  show(move.proposal, ['Now', 'New time', 'Assigned to']);
  say('Morgan sees the warning, knows the furnace visit will be moved, and approves anyway:');
  say(`  ${await approve(move.proposal.id, move.proposal.warnings)}`);

  heading('4. "Invoice the garbage disposal job."');
  const [finished] = (await call('find_jobs', { status: 'requires_invoicing', search: 'disposal' })).data.jobs;
  const invoice = (await call('propose_invoice', { job_id: finished.id })).data;
  show(invoice.proposal, ['Client', 'Subtotal', 'Tax', 'Total', 'Payment due']);
  say(`Morgan: ${await approve(invoice.proposal.id)}`);
  say(`Asked again: ${(await call('propose_invoice', { job_id: finished.id })).error}`);

  heading('5. Something changes in Jobber before the approval');
  const furnace = demo.jobber.visit('Furnace tune-up');
  const late = (await call('propose_visit_move', { visit_id: furnace.id, start: `${demoDay(2)}T09:00`, end: `${demoDay(2)}T11:00` })).data.proposal;
  say(`Claude proposes ${late.id}: move the furnace tune-up to ${late['New time']}`);
  Object.assign(furnace, { startAt: furnace.startAt.replace(/T.*/, 'T22:00:00Z'), endAt: furnace.endAt.replace(/T.*/, 'T23:30:00Z') });
  say('Meanwhile, someone moves that visit in Jobber.');
  say(`Morgan: ${await approve(late.id)}`);
  await proposals.reject(late.id, MORGAN);

  heading('6. The connection drops while a change is being saved');
  const again = (await call('propose_visit_move', { visit_id: furnace.id, start: `${demoDay(2)}T09:00`, end: `${demoDay(2)}T11:00` })).data.proposal;
  const filter = (await call('propose_visit_move', { visit_id: demo.jobber.visit('Filter change').id, start: `${demoDay(3)}T09:00`, end: `${demoDay(3)}T10:00` })).data.proposal;
  demo.jobber.trouble = 'saved_but_no_answer';
  say(`Morgan: ${await approve(again.id)}`);
  say(`Next approval: ${await approve(filter.id)}`);
  await proposals.resolve(again.id, true, MORGAN);
  say('Morgan looks in Jobber, sees the visit at its new time, and confirms it.');
  say(`Next approval again: ${await approve(filter.id)}`);

  heading('7. Result');
  say(`${changes()}. Morgan approved each one, and nothing was sent to a client from here.`);
  console.log('\nTo click through the approval page yourself: npm run demo:web');
  await client.close();
}
