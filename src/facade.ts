import "server-only";

import type { CrmContact, CrmAccount, CrmList, CrmListMembership } from "./contract";
import { connectBoundCrm, usableId } from "./deps";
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

/**
 * A web address as companies are compared by it: the host alone, in lower case, without scheme, "www.", port, path,
 * query and fragment. The search steps of the agents use the same words. Empty when the text holds no host with a dot: two texts like "n/a" are no
 * address, so they never make two companies the same.
 */
function companyHost(address: string | null | undefined): string {
  const text = (address ?? "").trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  try {
    const host = new URL(`https://${text}`).hostname.replace(/^www\./, "");
    return host.includes(".") ? host : "";
  } catch {
    return "";
  }
}
const companyName = (name: string | null | undefined) => (name ?? "").trim().toLowerCase();

/** The most companies one lookup reads. A longer answer may hide a second match, so it is refused. */
const COMPANY_LOOKUP_LIMIT = 200;

/**
 * The ID of the ONE company in the CRM with this name (letter case ignored) and this web address (`companyHost`).
 * It is a resolution, never a choice: without exactly one such company it throws, and the caller has written nothing.
 */
async function theCompany(crm: Awaited<ReturnType<typeof connectBoundCrm>>["crm"], company: { name: string; domainName: string }) {
  const refuse = (reason: string): never => {
    throw new Error(`The company "${company.name}" (${company.domainName}) of this contact ${reason}, so nothing was written.`);
  };
  const host = companyHost(company.domainName) || refuse("has no valid web address");
  let found: CrmAccount[];
  try {
    found = await crm.searchAccounts({ query: company.name.trim(), limit: COMPANY_LOOKUP_LIMIT });
  } catch (err) {
    return refuse(`could not be looked up in the CRM (${err instanceof Error ? err.message : String(err)})`);
  }
  if (found.length >= COMPANY_LOOKUP_LIMIT) refuse("has a name that too many companies in the CRM share");
  const same = found.filter((one) => companyName(one.name) === companyName(company.name) && companyHost(one.domainName) === host);
  if (same.length === 0) refuse("is not in the CRM");
  if (same.length > 1) refuse(`is in the CRM ${same.length} times`);
  const { id } = same[0]!;
  return usableId(id) ? id : refuse("has no usable ID in the CRM");
}

/** Creates a contact whose company is named but not known by its CRM ID. The ID found serves this write only. */
export const createContactOfCompany = withCopiedInput(
  async (input: ContactFields, company: { name: string; domainName: string }) => {
    const { crm, origin } = await connection();
    const accountId = await theCompany(crm, company);
    return wrapRecord(origin, await crm.createContact({ ...withoutId(input), accountId }));
  },
);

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
