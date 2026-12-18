# Jobber MCP

This Jobber MCP server lets Claude prepare jobs, visits and draft invoices in Jobber, and a person approves each one on a web page before anything changes.

Say "Harriet approved her quote, set up the job" or "move the bakery's visit to Tuesday at 1", and Claude prepares the change for you to check.

Made by Falcon Software Group ([falconsg.com](https://falconsg.com)).
Not affiliated with Jobber.
All names and records in this repository are made up.

## Start with Jobber's own connector

Jobber has an [official connector for Claude](https://claude.com/connectors/jobber).
It is free to connect, Jobber runs it, and it needs no setup like the one below.
**Start there.**

[Jobber's help page](https://help.getjobber.com/en/articles/connect-jobber-to-claude-and-chatgpt/) says it can look up your records, create and edit clients, properties and requests, and create quotes.
The same page says it can't create or edit jobs or invoices, and can't add, move or remove anything on the schedule.
We checked this on 17 December 2026.
Jobber may add these later, so look at that page first.

This project is for you when you want Claude to help with the steps after the quote:

- Turn an approved quote into a job.
- Schedule a visit, or move one, with a warning when the person is already booked.
- Prepare a draft invoice for a finished job.

You can use both at the same time.

## Try it in one minute

You don't need a Jobber account, keys or a cloud account.
The demo runs the real server code on your computer against a simulated Jobber, with a made-up home service company.
It needs Git and Node 22.19 or newer.

```bash
git clone https://github.com/falconsg/jobber-mcp.git
cd jobber-mcp
npm install
npm run demo        # a walkthrough in the terminal
npm run demo:web    # the approval page, at http://localhost:8788/approvals
```

![The approval page with a new job and a visit move waiting, and a warning that the technician is already booked](docs/approvals.png)

## What Claude can do

| Tool | What it does |
| --- | --- |
| `find_clients` | Finds clients by name |
| `find_quotes` | Finds approved quotes |
| `find_jobs` | Finds jobs by status, client or search |
| `find_visits` | Shows the visits in a date range, for one person or for one job |
| `find_team_members` | Lists the people who can be assigned to a visit |
| `propose_job` | Puts a job from an approved quote in front of a person |
| `propose_visit` | Puts a new visit on an existing job in front of a person |
| `propose_visit_move` | Puts a new time for a visit in front of a person |
| `propose_invoice` | Puts a draft invoice for a finished job in front of a person |
| `get_proposals` | Shows what happened to the proposals |

There is **no tool to approve, create, move, send or delete** anything.
Claude can misread a request, or be misled by text that someone typed into Jobber.
The worst it can do here is write a proposal that a person rejects.

Some cases are refused, because getting them slightly wrong costs money.
Do these in Jobber:

- Quotes with a discount or a deposit, and quotes that already have a job.
- Invoices for recurring jobs, for jobs billed per visit, and for clients who are charged automatically.
- Invoices where the quote has a discount, a deposit, or prices that already include tax.
- Quotes and jobs with more than 100 lines.

## What happens to a proposal

```mermaid
flowchart LR
  A[Claude proposes] --> B[Person reviews]
  B -->|rejects| C[Nothing changed]
  B -->|approves| D[Check Jobber again]
  D -->|something changed| C
  D -->|still the same| E[Make the change once]
  E --> F[Read back and compare]
  F -->|matches| G[Done]
  F -->|unclear| H[Everything stops until a person checks]
```

1. Claude proposes a change. The server reads the quote, job or visit from Jobber and works out the details itself. Claude doesn't supply prices or client names.
2. The proposal waits on the approval page, with the lines, totals, times, warnings, and whether the client would hear about it.
3. An approver approves or rejects it.
4. The server reads the record again. If anything on the proposal is different now, it stops and says what changed.
5. It makes the change once, reads it back, and compares it with what was approved.

A new job is set up without visits, with one fixed price, and so that Jobber neither invoices it nor reminds you to.
An invoice is always saved as a draft.

### Does the client get a message?

This server never sends anything to a client, and has no code that could.
The approval page also says what Jobber itself may do:

| Change | What Jobber's help pages say |
| --- | --- |
| New job | Nothing goes out. [Booking confirmations](https://help.getjobber.com/en/articles/booking-confirmation/) are sent by hand. |
| New visit | Nothing about the visit itself. But if [automatic visit reminders](https://help.getjobber.com/en/articles/assessment-and-visit-reminders/) are on, which is how Jobber starts out, they go out for it. If the visit is near, one can go out right away. |
| Moved visit | In Jobber's own app, [you are asked](https://help.getjobber.com/en/articles/visits/) whether to tell the client. This server has no way to do that, so tell them yourself. Automatic reminders go out for the new time, as above. |
| Draft invoice | Nothing goes out. A person [sends it](https://help.getjobber.com/en/articles/invoice-basics/) from Jobber. |

These pages describe changes made in Jobber's own app.
Jobber doesn't say whether changes made by a connected app are treated differently.

### How it avoids doing something twice

- **Claude repeats itself.** The same proposal again returns the one that is already waiting. One with other details for the same quote, visit or invoice is refused until the first is decided.
- **Someone double-clicks.** Only one approval can claim a proposal.
- **It is already in Jobber.** The server looks for a job from the same quote, or an invoice for the same job, when it is proposed and again when it is approved.
- **The connection drops.** Jobber has no documented way to mark a repeated request as the same one, so the server never sends a change twice by itself. It stops making changes until a person has looked in Jobber and said whether it is there.

## Security

- One list says who may connect Claude, and another says who may approve. Both are checked on every request, and people sign in with Google.
- Claude connects through OAuth 2.1 with PKCE, after a page that asks you to confirm.
- The Jobber connection is encrypted (AES-256-GCM) before it is stored, and Claude never receives it. An approver can disconnect it on the approval page.
- Changes are off until you turn them on (`CHANGES_ENABLED`).
- The approval page runs no scripts, can't be shown inside another site, and checks that every click came from the page itself.
- The server records who proposed, approved and rejected what. Its log has the name of each tool used, never what was typed or read.

**Things to know:**

- Jobber lets only an admin connect an app, and there is one connection for the whole company. Everyone on your lists sees what this server can read, whatever their own role in Jobber is.
- Changes are made through that one connection, so Jobber's own history won't name the approver. This server's activity list does, and new jobs and new visits carry the proposal number, such as `JBP-054F71F764`.
- If you let an AI assistant control a browser where an approver is signed in, it could click the button itself. Approve from a browser your assistant doesn't control.

## Limits

**This has only run against the simulated Jobber in this repository.**
It has not been tested with a real Jobber account, or with one of Jobber's free test accounts.
Follow [SETUP.md](SETUP.md) with a test account before you use it for real work.

What was tested:

- Automated tests of every tool, the proposal steps, sign-in and the approval page, including lost connections, double clicks, records that change in between, expired sign-ins and Jobber's request limits.
- One full run of the built server in Cloudflare's own runtime on a computer: connect Jobber and Claude, read, propose, approve, read back.

What we could not confirm:

- **The exact current fields.** Jobber shows its full current API only after signing in. The simulation is modeled on Jobber's documentation and on [the copy Jobber published in its app template](https://github.com/GetJobber/Jobber-AppTemplate-RailsAPI) in 2023. A few newer fields, mostly on invoices, come from public code by others. SETUP.md has a step that checks every request against the real thing.
- **The names of the permissions.** Jobber shows its list only when you create an app.
- **Whether the quote is marked as converted** when a connected app creates its job. The server says so if it isn't. Either way it finds the job and won't create a second one.
- **Whether the assigned person is notified** when a visit is moved. For new jobs and visits the server asks Jobber not to notify the team. Moving a visit has no such option.
- **Who Jobber lets build a private connection.** [One page](https://developer.getjobber.com/docs/custom_integrations/) says it is for approved customers and developers. [Another](https://developer.getjobber.com/docs/publishing_your_app/app_review_process/) says an unpublished app can connect up to five paying accounts without a review. Ask Jobber if you are unsure.

Other limits:

- Between the last check and the change there is a moment, usually under a second, in which someone could still edit the record in Jobber. Jobber has no way to say "only if unchanged". The read-back after it catches differences in the result.
- Jobs created here may not show up in Jobber as needing an invoice, because they are set up without an invoice reminder. Ask Claude for them by client or job number.
- The booking warning looks at visits and other items on Jobber's schedule. It doesn't know about travel time, or calendars outside Jobber.
- It can't change who is assigned to an existing visit, create all-day or repeating visits, or edit a job or invoice.
- Amounts are shown without a currency sign.
- All times are in one time zone, the one you set.

## How it's built

TypeScript on Cloudflare Workers.
A Durable Object with SQLite holds the encrypted connection, proposals and activity log.

| Path | Purpose |
| --- | --- |
| `src/mcp/server.ts` | The tools Claude sees |
| `src/proposals/` | What can be proposed, and the steps from proposal to change |
| `src/jobber/documents.ts` | Every request this server can send to Jobber |
| `src/jobber/api.ts`, `client.ts` | Request limits, errors, and what is read and changed |
| `src/jobber/connection.ts` | The Jobber connection and its one-time refresh tokens |
| `src/vault/store.ts` | Storage, with the steps that must happen at once |
| `src/auth/`, `src/web/` | Connecting Claude, signing in, and the approval page |
| `demo/` | The simulated Jobber, the walkthrough and the local page |

```bash
npm run check   # types, tests, and one full run in Cloudflare's runtime
```

Jobber pages this is based on:

- Connecting: [getting started](https://developer.getjobber.com/docs/getting_started/), [authorization](https://developer.getjobber.com/docs/building_your_app/app_authorization/), [refresh tokens](https://developer.getjobber.com/docs/building_your_app/refresh_token_rotation/), [disconnecting](https://developer.getjobber.com/docs/building_your_app/app_lifecycle/)
- Requests: [queries and changes](https://developer.getjobber.com/docs/using_jobbers_api/api_queries_and_mutations/), [request limits](https://developer.getjobber.com/docs/using_jobbers_api/api_rate_limits/), [versions](https://developer.getjobber.com/docs/using_jobbers_api/api_versioning/), [errors](https://developer.getjobber.com/docs/using_jobbers_api/handling_api_errors/), [change log](https://developer.getjobber.com/docs/changelog/)
- How Jobber behaves: [quotes to jobs](https://help.getjobber.com/en/articles/converting-a-quote-to-a-job/), [visits](https://help.getjobber.com/en/articles/visits/), [automatic payments](https://help.getjobber.com/en/articles/automatic-payments/)

## Use it with your Jobber

[SETUP.md](SETUP.md) has the steps, starting with a free Jobber test account.

Licensed under [Apache 2.0](LICENSE).
