# Setup

Start with a free Jobber **test account**.
Move to your real company only after you have approved and rejected a few test proposals there.

You need:

- A Cloudflare account with a domain on it. The server gets its own address on that domain. The Workers Paid plan is recommended, because the Free plan allows only 10 ms of computing time per request.
- A Google Cloud project, for "Sign in with Google".
- A [Jobber Developer Center account](https://developer.getjobber.com/signup/) and a [Jobber test account](https://www.getjobber.com/developer-sign-up/), which lasts 90 days. Both are free.
- Node 22.19 or newer, and Claude with custom connectors.

These steps were written from the documentation of each service and have not been carried out with a real account yet.

## 1. Choose the address

Pick an address on your domain, for example `jobber.example.com`.

Then download the code, sign in to Cloudflare, and create the storage for Claude's sign-in:

```bash
git clone https://github.com/falconsg/jobber-mcp.git && cd jobber-mcp && npm install
```

```bash
npx wrangler login
```

```bash
npx wrangler kv namespace create OAUTH_KV
```

Now open `wrangler.jsonc`:

- Uncomment the `routes` line and put your address in it. The file switches off Cloudflare's shared test addresses, so this is the only way to reach the server.
- Paste the ID from the last command into `kv_namespaces`, in place of `REPLACE_WITH_YOUR_KV_ID`.

## 2. Set up Google sign-in

In [Google Cloud](https://console.cloud.google.com), open **Google Auth Platform**:

1. Set up the consent screen. Choose **Internal** if everyone has an account in your Google Workspace. Otherwise choose **External** and add each person as a test user.
2. Create a client of type **Web application** with both of these redirect addresses, then copy its client ID and secret:
   - `https://jobber.example.com/callback` (connecting Claude)
   - `https://jobber.example.com/login/callback` (the approval page)

The server asks Google only who is signing in.

## 3. Create the Jobber app

In the [Developer Center](https://developer.getjobber.com/docs/getting_started/), go to **Apps** and choose **New**:

1. Give it a name and description. Whoever connects it will see them.
2. Set the OAuth callback URL to `https://jobber.example.com/jobber/callback`.
3. Choose these permissions, and no others:

   | Permission | Level | Why |
   | --- | --- | --- |
   | Clients | Read | To find clients and show names and addresses |
   | Quotes | Read | To find approved quotes and copy their lines |
   | Jobs | Read and write | To find jobs and create one |
   | Scheduled items (visits) | Read and write | To show visits, warn about clashes, and add or move a visit |
   | Invoices | Read and write | To see whether a job was invoiced, and create a draft |
   | Users | Read | To show who is assigned |

   Jobber shows the exact names only on this screen, so they may differ a little from this table.
   We couldn't confirm whether visits belong to Jobs or Scheduled items, or whether tax rates need a permission of their own.
   If one is missing, the server names the field that Jobber hid. Add that permission and connect again.
4. Save, and copy the client ID and secret.

**Check the requests.**
Do this before step 6:

1. Find the app under **Manage Apps**, open its menu and choose **Test in GraphiQL**. Sign in with the test account.
2. Choose the version that is in `JOBBER_API_VERSION` in `wrangler.jsonc`.
3. Run this in your copy of the code. It prints every request this server can send:

   ```bash
   npm run --silent requests
   ```

4. Paste them all into GraphiQL. Don't run them. GraphiQL underlines any field that Jobber no longer has.

If something is underlined, it has to be fixed in `src/jobber/documents.ts` first.
GraphiQL doesn't check what the server puts into a request, so the test changes in step 6 still matter.

Opening GraphiQL for this app later **ends the server's connection**, because Jobber then replaces it.
If you do that, connect again on the approval page.

## 4. Settings

In `wrangler.jsonc`:

| Setting | Value |
| --- | --- |
| `ALLOWED_EMAILS` | Google accounts of the people who may connect Claude, separated by commas |
| `APPROVER_EMAILS` | Google accounts of the people who may approve. Someone who does both goes on both lists. |
| `TIMEZONE` | The time zone your Jobber account uses, such as `America/Denver` ([list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones)) |
| `JOBBER_API_VERSION` | Leave it as it is |
| `CHANGES_ENABLED` | Leave it `false` for now. Step 6 turns it on. |

Deploy once, so there is a server to give the secrets to:

```bash
npx wrangler deploy
```

Make an encryption key and copy what it prints:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Then set the five secrets.
Each command asks for its value:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
```

```bash
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

```bash
npx wrangler secret put JOBBER_CLIENT_ID
```

```bash
npx wrangler secret put JOBBER_CLIENT_SECRET
```

```bash
npx wrangler secret put TOKEN_ENCRYPTION_KEY
```

After you change `wrangler.jsonc` later, run `npx wrangler deploy` again.

## 5. Prepare the test account

In the Jobber test account:

1. Turn off automatic messages to clients, or use only your own email address and phone number on test clients.
2. Create a client with a property, and a quote with two or three lines. Mark the quote as approved.
3. Create a one-off job with a fixed price and one visit tomorrow, assigned to yourself.

## 6. Connect

1. Open `https://jobber.example.com/approvals` and sign in as an approver.
2. Choose **Connect Jobber** and agree. You must be an admin in the Jobber account. Check that the page then shows the right company.
3. In Claude, add a custom connector with the address `https://jobber.example.com/mcp`, and sign in with Google.
4. Ask Claude: "Which approved quotes do I have in Jobber?"
5. Ask Claude: "Propose a job from that quote."
6. Set `CHANGES_ENABLED` to `true` in `wrangler.jsonc` and run `npx wrangler deploy`. Until then, nothing can be approved.
7. On the approval page, approve the job, then open the link and compare it with the quote in Jobber.

## Done when

- [ ] A test job has the same lines and total as its quote, and the quote shows as converted in Jobber.
- [ ] A visit you added and a visit you moved show the right time and person in Jobber's schedule.
- [ ] Moving a visit on top of another one for the same person shows a warning.
- [ ] A test invoice for a finished job is a draft, with the right tax and total.
- [ ] You know what the client and the assigned person received, if anything.
- [ ] Changing a quote after it was proposed stops the approval.
- [ ] A person who isn't on the lists is refused, both in Claude and on the approval page.

## Moving to your real company

1. Check with Jobber that your company may use a private app. [One page](https://developer.getjobber.com/docs/custom_integrations/) says these are for approved customers and developers, while [another](https://developer.getjobber.com/docs/publishing_your_app/app_review_process/) says an unpublished app can connect up to five paying accounts without a review.
2. On the approval page, choose **Disconnect Jobber**. Proposals from the test account stay separate from real ones.
3. Check `TIMEZONE`, and look at your [automatic visit reminders](https://help.getjobber.com/en/articles/assessment-and-visit-reminders/) in Jobber, because they also go out for visits added or moved here.
4. Sign in to Jobber as an admin of the real company, then choose **Connect Jobber**.

## Keeping it running

- **Connect again** when the approval page asks for it. Jobber ends the connection when the app is disconnected in Jobber, when the admin who connected it is deactivated, when the plan is downgraded, or when you make a new client secret. After changing the app's permissions, connect again too.
- **Update the API version** about once a year. Jobber supports each version [for at least 12 months](https://developer.getjobber.com/docs/using_jobbers_api/api_versioning/), and the server's log shows a warning from Jobber when yours is getting old. Read the [change log](https://developer.getjobber.com/docs/changelog/), repeat the check in step 3 with the new version, change `JOBBER_API_VERSION`, and deploy.
