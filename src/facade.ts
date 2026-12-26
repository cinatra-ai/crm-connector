import "server-only";

import type { CrmContact, CrmAccount, CrmList, CrmListMembership } from "./contract";
import { CRM_PROVIDER_ERRORS, getCrmDeps } from "./deps";
import type { CrmOrigin } from "./integration/pointer-writer-core";
import { numberFor, readRecordId, recordId, searchLists, withCopiedInput, wrapRecord } from "./record-id";

async function connection(...ids: string[]) {
  const records = ids.map(readRecordId);
  const { connectChosenCrm } = getCrmDeps();
  if (!connectChosenCrm) throw new Error(CRM_PROVIDER_ERRORS.boundByOlderVersion);
  const { crm, origin } = await connectChosenCrm();
  return { crm, origin, numbers: records.map((record) => numberFor(origin, record)) };
}

function withoutId<T extends object>(fields: T & { id?: unknown }): T {
  delete fields.id;
  return fields;
}

type ContactFields = Omit<CrmContact, "id" | "cinatraObjectId">;
type AccountFields = Omit<CrmAccount, "id" | "cinatraObjectId">;
type PointerWriter<T> = (record: T, origin: CrmOrigin) => Promise<void>;

async function written<T extends CrmContact | CrmAccount>(returned: T, origin: CrmOrigin, store?: PointerWriter<T>) {
  const record = { ...returned };
  // A malformed related id must not prevent storing the record itself.
  const id = recordId(origin, record.id);
  if (store) await store(record, origin);
  return wrapRecord(origin, record, id);
}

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

export const crmWrites = {
  createContact: withCopiedInput(async (input: ContactFields, store?: PointerWriter<CrmContact>) => {
    const { crm, origin, fields } = await connectionForContact(input);
    return written(await crm.createContact(fields), origin, store);
  }),
  updateContact: withCopiedInput(async (input: { id: string; patch: Partial<ContactFields> }, store?: PointerWriter<CrmContact>) => {
    const { crm, origin, numbers: [id], fields: patch } = await connectionForContact(input.patch, input.id);
    return written(await crm.updateContact({ id, patch }), origin, store);
  }),
  createAccount: withCopiedInput(async (input: AccountFields, store?: PointerWriter<CrmAccount>) => {
    const { crm, origin } = await connection();
    return written(await crm.createAccount(withoutId(input)), origin, store);
  }),
  updateAccount: withCopiedInput(async (input: { id: string; patch: Partial<AccountFields> }, store?: PointerWriter<CrmAccount>) => {
    const { crm, origin, numbers: [id] } = await connection(input.id);
    return written(await crm.updateAccount({ id, patch: withoutId(input.patch) }), origin, store);
  }),
};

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
    create: (input: ContactFields, _instanceId?: string) =>
      crmWrites.createContact(input),
    update: (input: { id: string; patch: Partial<ContactFields> }, _instanceId?: string) =>
      crmWrites.updateContact(input),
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
    create: (input: AccountFields, _instanceId?: string) =>
      crmWrites.createAccount(input),
    update: (input: { id: string; patch: Partial<AccountFields> }, _instanceId?: string) =>
      crmWrites.updateAccount(input),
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
