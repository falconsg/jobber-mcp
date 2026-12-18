/**
 * The part of Jobber's GraphQL schema this server uses, with Jobber's own names and types.
 *
 * Taken from the schema file in Jobber's app template (January 2023), then updated where
 * public records of later versions differ: new "voided" invoices, and invoiceCreate's `jobIds`,
 * `markSent` and `unitPrice`. Jobber shows its current schema only after signing in, so SETUP.md
 * has a step to check it.
 */
export const JOBBER_SCHEMA = /* GraphQL */ `
scalar EncodedId
scalar ISO8601DateTime
scalar ISO8601Date
scalar ISO8601Time
scalar Timezone

type PageInfo { hasNextPage: Boolean! endCursor: String }

enum QuoteStatusTypeEnum { draft awaiting_response archived approved converted changes_requested }
enum JobStatusTypeEnum { requires_invoicing archived late today upcoming action_required on_hold unscheduled active }
enum JobTypeTypeEnum { ONE_OFF RECURRING }
enum InvoiceStatusTypeEnum { draft awaiting_payment paid past_due bad_debt voided }
enum BillingStrategy { FIXED_PRICE VISIT_BASED }
enum BillingFrequencyEnum { ON_COMPLETION PERIODIC PER_VISIT NEVER }
enum TaxCalculationMethodType { EXCLUSIVE INCLUSIVE }
enum UsersStatusFilterEnum { ACTIVATED DEACTIVATED }

type Account { id: EncodedId! name: String! }
type Name { full: String! }
type User { id: EncodedId! name: Name! }
type UserConnection { nodes: [User!]! pageInfo: PageInfo! }
type TaxRate { id: EncodedId! name: String! label: String! tax: Float! }
type TaxDetails { totalTaxAmount: Float! totalTaxRate: TaxRate! }
type PropertyAddress { street1: String street2: String city: String province: String postalCode: String }
type Property { id: EncodedId! address: PropertyAddress! taxRate: TaxRate }

type Client { id: EncodedId! name: String! companyName: String isArchived: Boolean! }
type ClientConnection { nodes: [Client!]! pageInfo: PageInfo! }

type QuoteAmounts { subtotal: Float! discountAmount: Float! depositAmount: Float! taxAmount: Float! total: Float! }
type QuoteLineItem {
  id: EncodedId! name: String! description: String! quantity: Float! unitPrice: Float! totalPrice: Float!
  taxable: Boolean! optional: Boolean! recommended: Boolean textOnly: Boolean!
}
type QuoteLineItemConnection { nodes: [QuoteLineItem!]! pageInfo: PageInfo! }
type Quote {
  id: EncodedId! quoteNumber: String! title: String quoteStatus: QuoteStatusTypeEnum! jobberWebUri: String!
  client: Client property: Property amounts: QuoteAmounts! taxDetails: TaxDetails
  lineItems(first: Int, after: String): QuoteLineItemConnection!
  jobs(first: Int, after: String): JobConnection
}
type QuoteConnection { nodes: [Quote!]! pageInfo: PageInfo! }

type JobLineItem {
  id: EncodedId! name: String! description: String! quantity: Float! unitPrice: Float! totalPrice: Float! taxable: Boolean!
}
type JobLineItemConnection { nodes: [JobLineItem!]! pageInfo: PageInfo! }
type VisitsInfo { incompleteTotal: Int! }
type Job {
  id: EncodedId! jobNumber: Int! title: String jobStatus: JobStatusTypeEnum! jobType: JobTypeTypeEnum!
  billingType: BillingStrategy! completedAt: ISO8601DateTime total: Float! willClientBeAutomaticallyCharged: Boolean
  instructions: String jobberWebUri: String! client: Client! property: Property! quote: Quote visitsInfo: VisitsInfo!
  invoices(first: Int, after: String): InvoiceConnection!
  visits(filter: VisitFilterAttributes, first: Int, after: String): VisitConnection!
  lineItems(first: Int, after: String): JobLineItemConnection!
}
type JobConnection { nodes: [Job!]! pageInfo: PageInfo! }

interface ScheduledItemInterface {
  id: EncodedId! title: String startAt: ISO8601DateTime endAt: ISO8601DateTime allDay: Boolean!
  assignedUsers(first: Int, after: String): UserConnection
}
type Visit implements ScheduledItemInterface {
  id: EncodedId! title: String startAt: ISO8601DateTime endAt: ISO8601DateTime allDay: Boolean!
  assignedUsers(first: Int, after: String): UserConnection
  instructions: String isComplete: Boolean! client: Client! property: Property! job: Job!
}
type Event implements ScheduledItemInterface {
  id: EncodedId! title: String startAt: ISO8601DateTime endAt: ISO8601DateTime allDay: Boolean!
  assignedUsers(first: Int, after: String): UserConnection
}
type VisitConnection { nodes: [Visit!]! pageInfo: PageInfo! }
type ScheduledItemInterfaceConnection { nodes: [ScheduledItemInterface!]! pageInfo: PageInfo! }

type InvoiceAmounts { subtotal: Float! taxAmount: Float! total: Float! }
type Invoice {
  id: EncodedId! invoiceNumber: String! subject: String! invoiceStatus: InvoiceStatusTypeEnum! jobberWebUri: String!
  client: Client amounts: InvoiceAmounts jobs(first: Int, after: String): JobConnection!
}
type InvoiceConnection { nodes: [Invoice!]! pageInfo: PageInfo! }

input Iso8601DateTimeRangeInput { before: ISO8601DateTime after: ISO8601DateTime }
input DateRange { startAt: ISO8601DateTime! endAt: ISO8601DateTime! }
input QuoteFilterAttributes { clientId: EncodedId status: QuoteStatusTypeEnum }
input JobFilterAttributes { status: JobStatusTypeEnum }
input VisitFilterAttributes { startAt: Iso8601DateTimeRangeInput assignedTo: EncodedId }
input UsersFilterAttributes { status: UsersStatusFilterEnum! }
input ScheduledItemsFilterAttributes { assignedTo: [EncodedId!] occursWithin: DateRange! }

type Query {
  account: Account
  clients(searchTerm: String, first: Int, after: String): ClientConnection!
  quotes(filter: QuoteFilterAttributes, searchTerm: String, first: Int, after: String): QuoteConnection!
  quote(id: EncodedId!): Quote
  jobs(filter: JobFilterAttributes, searchTerm: String, first: Int, after: String): JobConnection!
  job(id: EncodedId!): Job
  visits(filter: VisitFilterAttributes, first: Int, after: String): VisitConnection!
  visit(id: EncodedId!): Visit
  invoice(id: EncodedId!): Invoice
  users(filter: UsersFilterAttributes, first: Int, after: String): UserConnection!
  scheduledItems(filter: ScheduledItemsFilterAttributes!, first: Int, after: String): ScheduledItemInterfaceConnection!
}

input JobInvoicingAttributes { invoicingType: BillingStrategy! invoicingSchedule: BillingFrequencyEnum! }
input JobSchedulingAttributes { createVisits: Boolean! notifyTeam: Boolean! assignedTo: [EncodedId!] }
input JobCreateLineItemAttributes {
  name: String! description: String quantity: Float! unitPrice: Float! taxable: Boolean
  saveToProductsAndServices: Boolean! quoteLineItemId: EncodedId
}
input JobCreateAttributes {
  propertyId: EncodedId! quoteId: EncodedId title: String instructions: String
  invoicing: JobInvoicingAttributes! scheduling: JobSchedulingAttributes lineItems: [JobCreateLineItemAttributes!]
}
input LocalDateTimeAttributes { date: ISO8601Date! time: ISO8601Time timezone: Timezone! }
input ScheduledItemAttributes {
  startAt: LocalDateTimeAttributes endAt: LocalDateTimeAttributes teamMemberIdsToAssign: [EncodedId!] notifyTeam: Boolean
}
input VisitCreateAttributes { title: String instructions: String schedule: ScheduledItemAttributes }
input VisitCreateInput { visits: [VisitCreateAttributes!]! }
input VisitEditScheduleInput { startAt: LocalDateTimeAttributes endAt: LocalDateTimeAttributes }
input InvoiceDueDetails { dueDate: ISO8601DateTime invoiceNet: Int }
input TaxInputType { taxRateId: EncodedId taxCalculationMethod: TaxCalculationMethodType! }
input InvoiceCreationLineItemInput {
  name: String! description: String quantity: Float unitPrice: Float taxable: Boolean
}
input InvoiceCreateInput {
  clientId: EncodedId! propertyId: EncodedId jobIds: [EncodedId!] subject: String message: String
  issuedDate: ISO8601DateTime markSent: Boolean dueDetails: InvoiceDueDetails! tax: TaxInputType!
  lineItems: [InvoiceCreationLineItemInput!]!
}

type MutationErrors { message: String! path: [String!]! }
type JobCreatePayload { job: Job userErrors: [MutationErrors!]! }
type VisitCreatePayload { createdVisits: [Visit!]! userErrors: [MutationErrors!]! }
type VisitEditSchedulePayload { visit: Visit userErrors: [MutationErrors!]! }
type InvoiceCreatePayload { invoice: Invoice userErrors: [MutationErrors!]! }
type Application { name: String! }
type AppDisconnectPayload { app: Application userErrors: [MutationErrors!]! }

type Mutation {
  jobCreate(input: JobCreateAttributes!): JobCreatePayload!
  visitCreate(jobId: EncodedId!, input: VisitCreateInput!): VisitCreatePayload!
  visitEditSchedule(id: EncodedId!, input: VisitEditScheduleInput!): VisitEditSchedulePayload!
  invoiceCreate(input: InvoiceCreateInput!): InvoiceCreatePayload!
  appDisconnect: AppDisconnectPayload!
}
`;
