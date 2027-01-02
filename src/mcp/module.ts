import "server-only";

// crm-connector MCP module. Registers the 15 cinatra-facade
// `crm_*` primitives with the cinatra MCP server. The facade resolves the
// provider, and the actual provider impls are supplied by provider extensions.

import { createContactOfCompany, crmFacade } from "../facade";
import { registerCrmObjectTypes } from "../integration/register-object-types";

import type { ExtensionMcpToolServer } from "@cinatra-ai/sdk-extensions";
import { z } from "zod";
import { recordInput, reviewFields } from "./record-input";

const ID_GUIDANCE = "Pass each CRM id unchanged as returned by these tools.";
const RecordIdSchema = z.string().min(1).describe(ID_GUIDANCE);
const ContactIdSchema = z.object({ id: RecordIdSchema });
const ExternalIdsSchema = z
  .record(z.string().min(1), z.string().nullable())
  .describe(
    "The record's ids in other systems, by source name. null clears an id; a source that is not named stays as it is.",
  );
const ContactCreateSchema = z.object({
  name: z.string().min(1),
  email: z.string().email().optional().nullable(),
  title: z.string().optional().nullable(),
  accountId: z.string().optional().nullable().describe(ID_GUIDANCE),
  inLists: z.array(z.string()).optional(),
  externalIds: ExternalIdsSchema.optional(),
  enrichmentStatus: z.string().optional().nullable(),
  linkedinUrl: z.string().optional().nullable(),
  twitterHandle: z.string().optional().nullable(),
});
const ContactUpdateSchema = z.object({
  id: RecordIdSchema,
  patch: ContactCreateSchema.partial(),
});
const SearchSchema = z.object({
  query: z.string(),
  limit: z.number().int().positive().max(100).optional(),
});
const FindByEmailSchema = z.object({ email: z.string().email() });

const AccountIdSchema = z.object({ id: RecordIdSchema });
const AccountCreateSchema = z.object({
  name: z.string().min(1),
  domainName: z.string().optional().nullable(),
  inLists: z.array(z.string()).optional(),
  externalIds: ExternalIdsSchema.optional(),
});
const AccountUpdateSchema = z.object({
  id: RecordIdSchema,
  patch: AccountCreateSchema.partial(),
});

const ListIdSchema = z.object({ id: RecordIdSchema });
const ListCreateSchema = z.object({
  slug: z.string().min(1),
  name: z.string().min(1),
  objectType: z.enum(["contact", "account"]),
});
const ListSearchSchema = z.object({
  query: z.string(),
  objectType: z.enum(["contact", "account"]).optional(),
});
const ListMembersGetSchema = z.object({
  listId: RecordIdSchema,
  limit: z.number().int().positive().max(500).optional(),
});
const ListMembershipSchema = z.object({
  listId: RecordIdSchema,
  objectId: RecordIdSchema,
  objectType: z.enum(["contact", "account"]),
});

function jsonResult<T>(value: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as unknown as Record<string, unknown>,
  };
}

// cinatra#4515: a registration states whether its tool acts outward on a
// person's behalf. The eight tools that only read state `outward: "none"`:
// `crm_contact_search`, `crm_contact_get`, `crm_contact_find_by_email`,
// `crm_account_search`, `crm_account_get`, `crm_list_search`, `crm_list_get` and
// `crm_list_members_get` each call one search, get or find method of the chosen
// CRM provider through the facade and write nothing. The four writes of a contact or an account state the
// reviewed item they send (cinatra#7949, below). The three list writes state
// nothing here yet (cinatra#7950). The statement lets the host tell "does not act
// outward" from "nothing stated". It is a statement, not a permission: the host
// still decides the tool by its own rules. A host older than SDK ABI 2.9.0
// cannot read the value and holds the tool during an agent run. Spread from a
// constant so an SDK config type without the field still accepts it.
const NO_OUTWARD = { outward: "none" as const };
// The call names the item and its version; the host fills in that version's text. No value comes from a row of the card.
const RECORD_WRITE = {
  outward: {
    subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" },
    bind: { revisionText: "recordJson" },
  },
};
// The connector keeps no entry of a record in this instance (cinatra#6464). A caller from outside learns it here.
const CRM_ONLY = "Writes to the CRM only: no entry of the record is saved in Cinatra.";
/** What a record write accepts: its own fields, or a reviewed item. An unknown field is kept, so that `recordInput` can refuse it beside an item. */
const writeSchema = <S extends z.ZodRawShape>(schema: z.ZodObject<S>) => schema.partial().extend(reviewFields).loose();

export function registerCrmConnectorPrimitives(server: ExtensionMcpToolServer): void {
  // --------- Contacts (5 primitives) ---------
  server.registerTool(
    "crm_contact_search",
    {
      title: "crm_contact_search",
      description: "Search CRM contacts by free-text query. Provider-agnostic facade.",
      inputSchema: SearchSchema,
      ...NO_OUTWARD,
    },
    async (raw) => jsonResult(await crmFacade.contact.search(SearchSchema.parse(raw))),
  );
  server.registerTool(
    "crm_contact_get",
    {
      title: "crm_contact_get",
      description: "Get a CRM contact by id.",
      inputSchema: ContactIdSchema,
      ...NO_OUTWARD,
    },
    async (raw) => jsonResult(await crmFacade.contact.get(ContactIdSchema.parse(raw))),
  );
  server.registerTool(
    "crm_contact_create",
    {
      title: "crm_contact_create",
      description: `Create a CRM contact. ${CRM_ONLY}`,
      inputSchema: writeSchema(ContactCreateSchema),
      ...RECORD_WRITE,
    },
    async (raw) => {
      const { input, company } = recordInput(raw, "contact", "create");
      const fields = ContactCreateSchema.parse(input);
      return jsonResult(await (company ? createContactOfCompany(fields, company) : crmFacade.contact.create(fields)));
    },
  );
  server.registerTool(
    "crm_contact_update",
    {
      title: "crm_contact_update",
      description: `Update a CRM contact by id. ${CRM_ONLY}`,
      inputSchema: writeSchema(ContactUpdateSchema),
      ...RECORD_WRITE,
    },
    async (raw) => jsonResult(await crmFacade.contact.update(ContactUpdateSchema.parse(recordInput(raw, "contact", "update").input))),
  );
  server.registerTool(
    "crm_contact_find_by_email",
    {
      title: "crm_contact_find_by_email",
      description: "Find a CRM contact by email address.",
      inputSchema: FindByEmailSchema,
      ...NO_OUTWARD,
    },
    async (raw) => jsonResult(await crmFacade.contact.findByEmail(FindByEmailSchema.parse(raw))),
  );

  // --------- Accounts (4 primitives) ---------
  server.registerTool(
    "crm_account_search",
    {
      title: "crm_account_search",
      description: "Search CRM accounts by free-text query.",
      inputSchema: SearchSchema,
      ...NO_OUTWARD,
    },
    async (raw) => jsonResult(await crmFacade.account.search(SearchSchema.parse(raw))),
  );
  server.registerTool(
    "crm_account_get",
    {
      title: "crm_account_get",
      description: "Get a CRM account by id.",
      inputSchema: AccountIdSchema,
      ...NO_OUTWARD,
    },
    async (raw) => jsonResult(await crmFacade.account.get(AccountIdSchema.parse(raw))),
  );
  server.registerTool(
    "crm_account_create",
    {
      title: "crm_account_create",
      description: `Create a CRM account. ${CRM_ONLY}`,
      inputSchema: writeSchema(AccountCreateSchema),
      ...RECORD_WRITE,
    },
    async (raw) => jsonResult(await crmFacade.account.create(AccountCreateSchema.parse(recordInput(raw, "company", "create").input))),
  );
  server.registerTool(
    "crm_account_update",
    {
      title: "crm_account_update",
      description: `Update a CRM account by id. ${CRM_ONLY}`,
      inputSchema: writeSchema(AccountUpdateSchema),
      ...RECORD_WRITE,
    },
    async (raw) => jsonResult(await crmFacade.account.update(AccountUpdateSchema.parse(recordInput(raw, "company", "update").input))),
  );

  // --------- Lists (6 primitives) ---------
  server.registerTool(
    "crm_list_search",
    {
      title: "crm_list_search",
      description: "Search CRM lists (Twenty Views, HubSpot Lists, etc.). Provider-agnostic.",
      inputSchema: ListSearchSchema,
      ...NO_OUTWARD,
    },
    async (raw) => jsonResult(await crmFacade.list.search(ListSearchSchema.parse(raw))),
  );
  server.registerTool(
    "crm_list_get",
    {
      title: "crm_list_get",
      description: "Get a CRM list by id.",
      inputSchema: ListIdSchema,
      ...NO_OUTWARD,
    },
    async (raw) => jsonResult(await crmFacade.list.get(ListIdSchema.parse(raw))),
  );
  server.registerTool(
    "crm_list_create",
    {
      title: "crm_list_create",
      description: "Create a CRM list (Twenty View filtered on the inLists slug).",
      inputSchema: ListCreateSchema,
    },
    async (raw) => jsonResult(await crmFacade.list.create(ListCreateSchema.parse(raw))),
  );
  server.registerTool(
    "crm_list_members_get",
    {
      title: "crm_list_members_get",
      description: "List the contact + account ids belonging to a CRM list.",
      inputSchema: ListMembersGetSchema,
      ...NO_OUTWARD,
    },
    async (raw) => jsonResult(await crmFacade.list.membersGet(ListMembersGetSchema.parse(raw))),
  );
  server.registerTool(
    "crm_list_member_add",
    {
      title: "crm_list_member_add",
      description: "Add a contact or account to a CRM list (patches the member's inLists array).",
      inputSchema: ListMembershipSchema,
    },
    async (raw) => {
      await crmFacade.list.memberAdd(ListMembershipSchema.parse(raw));
      return jsonResult({ ok: true });
    },
  );
  server.registerTool(
    "crm_list_member_remove",
    {
      title: "crm_list_member_remove",
      description: "Remove a contact or account from a CRM list.",
      inputSchema: ListMembershipSchema,
    },
    async (raw) => {
      await crmFacade.list.memberRemove(ListMembershipSchema.parse(raw));
      return jsonResult({ ok: true });
    },
  );
}

// Factory matching the connector convention used by src/lib/mcp-server.ts.
// Registers the CRM object types (account / contact / list) at construction.
// The MCP-server boot path runs this when building the modules list. The
// registration is idempotent (replace-by-id).
export function createCrmModule() {
  registerCrmObjectTypes();
  return {
    registerCapabilities: registerCrmConnectorPrimitives,
  };
}
