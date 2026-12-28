import "server-only";

import { z } from "zod";

import type { CrmContact, CrmAccount, CrmList, CrmListMembership } from "./contract";
import { connectBoundCrm } from "./deps";
import { numberFor, readRecordId, recordId, searchLists, withCopiedInput, wrapRecord } from "./record-id";

async function connection(...ids: string[]) {
  const records = ids.map(readRecordId);
  const { crm, origin } = await connectBoundCrm();
  return { crm, origin, numbers: records.map((record) => numberFor(origin, record)) };
}

function withoutId<T extends object>(fields: T & { id?: unknown }): T {
  delete fields.id;
  return fields;
}

type ContactFields = Omit<CrmContact, "id" | "cinatraObjectId">;
type AccountFields = Omit<CrmAccount, "id" | "cinatraObjectId">;
async function connectionForContact<T extends { accountId?: string | null }>(
  input: T,
  ...ids: string[]
) {
  const fields = withoutId(input);
  const { accountId } = fields;
  const account = accountId == null || (typeof accountId === "string" && !accountId.trim())
    ? null
    : readRecordId(accountId);
  const call = await connection(...ids);
  if (account) fields.accountId = numberFor(call.origin, account);
  return { ...call, fields };
}

async function membership(method: "addListMember" | "removeListMember", input: CrmListMembership) {
  const { crm, numbers: [listId, objectId] } = await connection(input.listId, input.objectId);
  await crm[method]({ listId, objectId, objectType: input.objectType });
}

export const crmFacade = {
  contact: {
    search: withCopiedInput(async (input: { query: string; limit?: number }, _instanceId?: string) => {
      const { crm, origin } = await connection();
      const records = await crm.searchContacts({ query: input.query, limit: input.limit });
      return records.map((record) => wrapRecord(origin, record));
    }),
    get: withCopiedInput(async (input: { id: string }, _instanceId?: string) => {
      const { crm, origin, numbers: [id] } = await connection(input.id);
      const record = await crm.getContact({ id });
      return record === null ? null : wrapRecord(origin, record);
    }),
    create: withCopiedInput(async (input: ContactFields, _instanceId?: string) => {
      const { crm, origin, fields } = await connectionForContact(input);
      return wrapRecord(origin, await crm.createContact(fields));
    }),
    update: withCopiedInput(async (input: { id: string; patch: Partial<ContactFields> }, _instanceId?: string) => {
      const { crm, origin, numbers: [id], fields: patch } = await connectionForContact(input.patch, input.id);
      return wrapRecord(origin, await crm.updateContact({ id, patch }));
    }),
    findByEmail: withCopiedInput(async (input: { email: string }, _instanceId?: string) => {
      const { crm, origin } = await connection();
      const record = await crm.findContactByEmail({ email: input.email });
      return record === null ? null : wrapRecord(origin, record);
    }),
  },
  account: {
    search: withCopiedInput(async (input: { query: string; limit?: number }, _instanceId?: string) => {
      const { crm, origin } = await connection();
      const records = await crm.searchAccounts({ query: input.query, limit: input.limit });
      return records.map((record) => wrapRecord(origin, record));
    }),
    get: withCopiedInput(async (input: { id: string }, _instanceId?: string) => {
      const { crm, origin, numbers: [id] } = await connection(input.id);
      const record = await crm.getAccount({ id });
      return record === null ? null : wrapRecord(origin, record);
    }),
    create: withCopiedInput(async (input: AccountFields, _instanceId?: string) => {
      const { crm, origin } = await connection();
      return wrapRecord(origin, await crm.createAccount(withoutId(input)));
    }),
    update: withCopiedInput(async (input: { id: string; patch: Partial<AccountFields> }, _instanceId?: string) => {
      const { crm, origin, numbers: [id] } = await connection(input.id);
      return wrapRecord(origin, await crm.updateAccount({ id, patch: withoutId(input.patch) }));
    }),
  },
  list: {
    search: withCopiedInput(async (input: { query: string; objectType?: "contact" | "account" }, _instanceId?: string) => {
      return searchLists(await connection(), input);
    }),
    get: withCopiedInput(async (input: { id: string }, _instanceId?: string) => {
      const { crm, origin, numbers: [id] } = await connection(input.id);
      const record = await crm.getList({ id });
      return record === null ? null : wrapRecord(origin, record);
    }),
    create: withCopiedInput(async (input: Omit<CrmList, "id">, _instanceId?: string) => {
      const { crm, origin } = await connection();
      return wrapRecord(origin, await crm.createList(withoutId(input)));
    }),
    membersGet: withCopiedInput(async (input: { listId: string; limit?: number }, _instanceId?: string) => {
      const { crm, origin, numbers: [listId] } = await connection(input.listId);
      const members = await crm.getListMembers({ listId, limit: input.limit });
      return {
        contactIds: members.contactIds.map((id) => recordId(origin, id)),
        accountIds: members.accountIds.map((id) => recordId(origin, id)),
      };
    }),
    memberAdd: withCopiedInput((input: CrmListMembership, _instanceId?: string) => membership("addListMember", input)),
    memberRemove: withCopiedInput((input: CrmListMembership, _instanceId?: string) => membership("removeListMember", input)),
  },
};

/**
 * The one form of a web address that is read, over the whole value: a host name of ASCII letters, digits, hyphens and dots whose last
 * part is two or more letters and nothing else, with or without http(s):// before it and one "/" after it. Any other value is not
 * read: no path, port, query or "@", and no encoded end ("xn--...").
 */
const WEB_ADDRESS = /^(?:https?:\/\/)?(?:www\.)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})\/?$/i;

/** The host name by which companies are compared, for the item and for the CRM alike. Empty when the value is not read. */
function hostOf(address: string | null): string {
  return WEB_ADDRESS.exec(address ?? "")?.[1]?.toLowerCase() ?? "";
}

/** The most companies one lookup reads. A longer answer may hide a second match, so it is refused. */
const COMPANY_LOOKUP_LIMIT = 200;

/**
 * The one form of an answer that a lookup reads. A company without the field for its web address makes the answer unreadable:
 * the address may have been lost on the way, and the company would be passed over as a second match.
 */
const FOUND_COMPANIES = z.array(z.object({ id: z.string(), name: z.string().nullish(), domainName: z.string().nullable() }));

/**
 * The ID of the ONE company in the CRM with this web address (`hostOf`), which must have this name.
 * White space at the ends of a name does not count, as in every text the connector reads from an item.
 * It is a resolution, never a choice: names are not made alike, and any doubt between the companies at this address is refused.
 * A company whose address is not read is passed over, unless it has the ID of the one that is chosen.
 * It sees the companies the CRM returns for the name; another one that the CRM's own search leaves out is not seen.
 */
async function findCompany(company: { name: string; domainName: string }): Promise<string> {
  // Fixed words only: a name or an address of the item or the CRM may hold a password or a signed query.
  const refuse = (reason: string): never => {
    throw new Error(`The company of this contact ${reason}, so nothing was written.`);
  };
  const host = hostOf(company.domainName) || refuse("has no valid web address");
  let found: z.infer<typeof FOUND_COMPANIES>;
  try {
    found = FOUND_COMPANIES.parse(await crmFacade.account.search({ query: company.name, limit: COMPANY_LOOKUP_LIMIT }));
  } catch {
    // The text of this error may hold connection details or another record's data, so it goes nowhere.
    return refuse("could not be looked up in the CRM");
  }
  if (found.length >= COMPANY_LOOKUP_LIMIT) refuse("has a name that too many companies in the CRM share");
  const same = found.filter((one) => hostOf(one.domainName) === host);
  if (same.length === 0) refuse("is not in the CRM");
  if (same.length > 1) refuse("has a web address that several companies in the CRM share");
  // Asked of the whole answer: a company that the filter left out may hold the same ID and contradict the one that is chosen.
  if (found.filter((one) => one.id === same[0]!.id).length > 1) refuse("could not be looked up in the CRM");
  if (same[0]!.name?.trim() !== company.name) refuse("has another name in the CRM");
  return same[0]!.id;
}

/** Creates a contact whose company is named but not known by its CRM ID. From the lookup on it is a contact with that ID. */
export async function createContactOfCompany(input: ContactFields, company: { name: string; domainName: string }) {
  return crmFacade.contact.create({ ...input, accountId: await findCompany(company) });
}
