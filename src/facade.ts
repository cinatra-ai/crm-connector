import "server-only";

import { domainToUnicode } from "node:url";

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
 * The host names taken: two or more labels with dots between them. A label has letters, digits and, inside only,
 * hyphens; the last one has two or more letters and no digit, or is the "xn--" form of such a label. Everything
 * else is no web address: an IP address, a dot at the end, an underscore, a placeholder. That includes the few real
 * names with another sign in them, such as a middle dot; a contact of such a company is refused, never misplaced.
 */
const WRITTEN_HOST = /^(?:[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?\.)+(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]*[a-z0-9])$/iu;
/** The same rule for the ASCII form, with the lengths of DNS: a label up to 63, the whole name up to 253 characters. */
const ASCII_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

/**
 * A web address as companies are compared by it: the ASCII form of its host name, in lower case, without scheme,
 * "www.", port, path, query and fragment. Empty when it is no web address. The text is checked as it is written,
 * before `URL` changes it (it reads "123" as an IP address), and the result once more: its ASCII form, and what an
 * "xn--" label stands for, so that a name follows the same rule in both spellings.
 */
function companyHost(address: string | null | undefined): string {
  const [, written = ""] = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#:]*)(?::\d*)?(?:[/?#]|$)/i.exec((address ?? "").trim()) ?? [];
  if (!WRITTEN_HOST.test(written)) return "";
  try {
    const host = new URL(`https://${written}`).hostname.replace(/^www\./, "");
    return ASCII_HOST.test(host) && WRITTEN_HOST.test(domainToUnicode(host)) ? host : "";
  } catch {
    return "";
  }
}

/**
 * A company name as companies are compared by it: Unicode form NFKC, without invisible characters, full case
 * folding (lower case, then upper case, so "ς" and "σ", "ß" and "SS" are the same), one space for each gap.
 * The match and the count of the matches both use it.
 */
const companyName = (name: string | null | undefined) =>
  (name ?? "").normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase().toUpperCase().normalize("NFKC").replace(/\s+/g, " ").trim();

/** The most companies one lookup reads. A longer answer may hide a second match, so it is refused. */
const COMPANY_LOOKUP_LIMIT = 200;

/**
 * The ID of the ONE company in the CRM with this name (`companyName`) and this web address (`companyHost`).
 * It is a resolution, never a choice: without exactly one such company, or with any
 * doubt about another one of this name, it throws, and the caller has written nothing.
 * It counts the companies the CRM returns for the name as written: a second one in a spelling that the CRM's own
 * search does not match is not seen.
 */
async function theCompany(crm: Awaited<ReturnType<typeof connectBoundCrm>>["crm"], company: { name: string; domainName: string }) {
  const refuse = (reason: string): never => {
    throw new Error(`The company "${company.name}" (${company.domainName}) of this contact ${reason}, so nothing was written.`);
  };
  const name = companyName(company.name) || refuse("has no readable name");
  const host = companyHost(company.domainName) || refuse("has no valid web address");
  let found: CrmAccount[];
  try {
    found = await crm.searchAccounts({ query: company.name.trim(), limit: COMPANY_LOOKUP_LIMIT });
  } catch {
    // The provider's own text may hold connection details or another record's data, so it goes nowhere.
    return refuse("could not be looked up in the CRM");
  }
  if (found.length >= COMPANY_LOOKUP_LIMIT) refuse("has a name that too many companies in the CRM share");
  const named = found.filter((one) => companyName(one.name) === name);
  const same = named.filter((one) => companyHost(one.domainName) === host);
  if (same.length === 0) refuse("is not in the CRM");
  if (same.length > 1) refuse(`is in the CRM ${same.length} times`);
  // An address that cannot be read may be this one in another form. A company without any address is another one.
  if (named.some((one) => one.domainName?.trim() && !companyHost(one.domainName))) {
    refuse("shares its name with a company in the CRM whose web address is not valid");
  }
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
