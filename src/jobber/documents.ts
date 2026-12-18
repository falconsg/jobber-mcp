/**
 * Every GraphQL document this server sends to Jobber, and nothing else.
 *
 * Jobber shows its current schema only in GraphiQL, after signing in to the Developer
 * Center. Paste these there (npm run requests) before connecting a real account: it marks any
 * field that has changed. See SETUP.md, step 3.
 */
const PAGE = 'pageInfo { hasNextPage endCursor }';
const ADDRESS = 'address { street1 street2 city province postalCode }';
const LINE = 'id name description quantity unitPrice totalPrice taxable';
const AMOUNTS = 'amounts { subtotal discountAmount depositAmount taxAmount total }';
const VISIT = 'id title startAt endAt allDay isComplete';
const assigned = (first: number) => `assignedUsers(first: ${first}) { nodes { id name { full } } pageInfo { hasNextPage } }`;

export const READS = {
  account: `query Account { account { id name } }`,

  clients: `query Clients($search: String, $first: Int!, $after: String) {
  clients(searchTerm: $search, first: $first, after: $after) {
    nodes { id name companyName isArchived }
    ${PAGE}
  }
}`,

  quotes: `query Quotes($filter: QuoteFilterAttributes, $search: String, $first: Int!, $after: String) {
  quotes(filter: $filter, searchTerm: $search, first: $first, after: $after) {
    nodes { id quoteNumber title quoteStatus jobberWebUri client { id name } amounts { total } }
    ${PAGE}
  }
}`,

  quote: `query Quote($id: EncodedId!) {
  quote(id: $id) {
    id quoteNumber title quoteStatus jobberWebUri
    client { id name }
    property { id ${ADDRESS} }
    ${AMOUNTS}
    lineItems(first: 100) { nodes { ${LINE} optional recommended textOnly } pageInfo { hasNextPage } }
    jobs(first: 5) { nodes { id jobNumber } }
  }
}`,

  jobs: `query Jobs($filter: JobFilterAttributes, $search: String, $first: Int!, $after: String) {
  jobs(filter: $filter, searchTerm: $search, first: $first, after: $after) {
    nodes { id jobNumber title jobStatus jobType billingType completedAt total jobberWebUri client { id name } }
    ${PAGE}
  }
}`,

  job: `query Job($id: EncodedId!) {
  job(id: $id) {
    id jobNumber title jobStatus jobType billingType completedAt willClientBeAutomaticallyCharged jobberWebUri
    client { id name }
    property { id ${ADDRESS} taxRate { id label tax } }
    quote { id quoteNumber quoteStatus ${AMOUNTS} taxDetails { totalTaxRate { id label tax } } }
    invoices(first: 20) { nodes { id invoiceNumber invoiceStatus } pageInfo { hasNextPage } }
    visits(first: 1) { nodes { id } }
    visitsInfo { incompleteTotal }
    lineItems(first: 100) { nodes { ${LINE} } pageInfo { hasNextPage } }
  }
}`,

  jobVisits: `query JobVisits($id: EncodedId!, $filter: VisitFilterAttributes, $first: Int!, $after: String) {
  job(id: $id) {
    id jobNumber title
    client { id name }
    visits(filter: $filter, first: $first, after: $after) { nodes { ${VISIT} ${assigned(10)} } ${PAGE} }
  }
}`,

  visits: `query Visits($filter: VisitFilterAttributes, $first: Int!, $after: String) {
  visits(filter: $filter, first: $first, after: $after) {
    nodes { ${VISIT} ${assigned(10)} client { id name } job { id jobNumber } }
    ${PAGE}
  }
}`,

  visit: `query Visit($id: EncodedId!) {
  visit(id: $id) {
    ${VISIT}
    ${assigned(20)}
    client { id name }
    property { id ${ADDRESS} }
    job { id jobNumber title jobStatus completedAt jobberWebUri }
  }
}`,

  schedule: `query Schedule($filter: ScheduledItemsFilterAttributes!) {
  scheduledItems(filter: $filter, first: 30) {
    nodes { __typename id title startAt endAt allDay assignedUsers(first: 20) { nodes { id } } }
    pageInfo { hasNextPage }
  }
}`,

  users: `query Users($first: Int!, $after: String) {
  users(filter: { status: ACTIVATED }, first: $first, after: $after) {
    nodes { id name { full } }
    ${PAGE}
  }
}`,

  invoice: `query Invoice($id: EncodedId!) {
  invoice(id: $id) {
    id invoiceNumber invoiceStatus jobberWebUri
    client { id }
    jobs(first: 5) { nodes { id } }
    amounts { subtotal taxAmount total }
  }
}`,
} as const;

const ERRORS = 'userErrors { message path }';

export const WRITES = {
  jobCreate: `mutation JobCreate($input: JobCreateAttributes!) {
  jobCreate(input: $input) { job { id } ${ERRORS} }
}`,

  visitCreate: `mutation VisitCreate($jobId: EncodedId!, $input: VisitCreateInput!) {
  visitCreate(jobId: $jobId, input: $input) { createdVisits { id } ${ERRORS} }
}`,

  visitEditSchedule: `mutation VisitEditSchedule($id: EncodedId!, $input: VisitEditScheduleInput!) {
  visitEditSchedule(id: $id, input: $input) { visit { id } ${ERRORS} }
}`,

  invoiceCreate: `mutation InvoiceCreate($input: InvoiceCreateInput!) {
  invoiceCreate(input: $input) { invoice { id } ${ERRORS} }
}`,
} as const;

/** Sent only when an approver clicks Disconnect. */
export const DISCONNECT = `mutation AppDisconnect { appDisconnect { app { name } ${ERRORS} } }`;
