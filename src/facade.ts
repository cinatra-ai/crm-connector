import "server-only";

import { domainToASCII } from "node:url";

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
 * Two or more labels of up to 63 letters, digits and hyphens, without a hyphen at an edge. The last one has letters only,
 * or is the ASCII form ("xn--") of another script. No IP address.
 */
const ASCII_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

/**
 * A web address as companies are compared by it: the ASCII form of its host name as the platform converts it, without
 * scheme, "www.", port, path, query and fragment. Two addresses with the same result name the same host.
 * Empty when it is no web address; the caller then refuses. What is not compared has to be valid too:
 * - the scheme is http or https, and the port is at most 65535. A ":" without a number is the end of another scheme;
 * - there is no white space or control sign inside;
 * - without a scheme there is no "@": the text may be an email address ("ada.example?x@example.com" is one).
 */
function companyHost(address: string | null | undefined): string {
  const text = (address ?? "").trim();
  const [, scheme, written = "", port] = /^(https?:\/\/)?([^/?#:]*)(?::(\d*))?(?:[/?#]|$)/i.exec(text) ?? [];
  if (/[\s\p{Cc}]/u.test(text) || Number(port ?? 0) > 65535) return "";
  // The two other signs are wide and small forms of "@".
  if (!scheme && (port === "" || /[@\uff20\ufe6b]/.test(text))) return "";
  // Of the ASCII signs, a host name has letters, digits, dots and hyphens only.
  if (/[^A-Za-z0-9.\-\u{80}-\u{10ffff}]/u.test(written)) return "";
  const whole = domainToASCII(written);
  const host = whole.replace(/^www\./, "");
  return whole.length <= 253 && ASCII_HOST.test(host) ? host : "";
}

/** The most companies one lookup reads. A longer answer may hide a second match, so it is refused. */
const COMPANY_LOOKUP_LIMIT = 200;

/**
 * The connected CRM and the ID of the ONE company in it with this web address (`companyHost`), which must have this name.
 * White space at the ends of a name does not count, as in every text the connector reads from an item.
 * It is a resolution, never a choice: names are not made alike, and any doubt is refused, before anything is written.
 * It sees the companies the CRM returns for the name; another one that the CRM's own search leaves out is not seen.
 */
async function theCompany(company: { name: string; domainName: string }) {
  // Fixed words only: a name or an address of the item or the CRM may hold a password or a signed query.
  const refuse = (reason: string): never => {
    throw new Error(`The company of this contact ${reason}, so nothing was written.`);
  };
  const host = companyHost(company.domainName) || refuse("has no valid web address");
  let call: Awaited<ReturnType<typeof connection>>;
  let createContact: typeof call.crm.createContact;
  let found: { id: string; name: string | undefined; host: string }[];
  try {
    call = await connection();
    ({ createContact } = call.crm);
    const answer = await call.crm.searchAccounts({ query: company.name.trim(), limit: COMPANY_LOOKUP_LIMIT });
    // Every value of the provider is read here, once.
    found = Array.from(answer, ({ id, name, domainName }) => ({ id, name: name?.trim(), host: companyHost(domainName) }));
  } catch {
    // To connect runs code of the provider as well. Its own text may hold connection details or another record's data, so it goes nowhere.
    return refuse("could not be looked up in the CRM");
  }
  if (found.length >= COMPANY_LOOKUP_LIMIT) refuse("has a name that too many companies in the CRM share");
  const same = found.filter((one) => one.host === host);
  if (same.length === 0) refuse("is not in the CRM");
  if (same.length > 1) refuse("has a web address that several companies in the CRM share");
  const { id, name } = same[0]!;
  if (name !== company.name.trim()) refuse("has another name in the CRM");
  return usableId(id) ? { ...call, createContact, accountId: id } : refuse("has no usable ID in the CRM");
}

/** Creates a contact whose company is named but not known by its CRM ID. The ID found serves this write only. */
export const createContactOfCompany = withCopiedInput(
  async (input: ContactFields, company: { name: string; domainName: string }) => {
    const { crm, origin, createContact, accountId } = await theCompany(company);
    return wrapRecord(origin, await createContact.call(crm, { ...withoutId(input), accountId }));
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
