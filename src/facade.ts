import "server-only";

import type { CrmContact, CrmAccount, CrmList, CrmListMembership } from "./contract";
import { CRM_PROVIDER_ERRORS, getCrmDeps } from "./deps";
import type { CrmOrigin } from "./integration/pointer-writer-core";
import { numberFor, originOf, readRecordId, recordId, searchLists, wrapRecord } from "./record-id";

function chosenProvider() {
  const { resolveCrmProviderForRecordIds } = getCrmDeps();
  // Separately compiled bundles share the host slot across hot updates.
  if (!resolveCrmProviderForRecordIds) throw new Error(CRM_PROVIDER_ERRORS.boundByOlderVersion);
  return resolveCrmProviderForRecordIds();
}

async function connection(...ids: string[]) {
  const records = ids.map(readRecordId);
  const chosen = chosenProvider();
  const origin = await originOf(chosen);
  return { crm: chosen.crm, origin, numbers: records.map((record) => numberFor(origin, record)) };
}

type PointerWriter<T> = (record: T, origin: CrmOrigin) => Promise<void>;

async function written<T extends CrmContact | CrmAccount>(record: T, origin: CrmOrigin, store?: PointerWriter<T>) {
  if (store) {
    // A malformed related id must not prevent storing the record itself.
    recordId(origin, record.id);
    await store(record, origin);
  }
  return wrapRecord(origin, record);
}

async function connectionForContact<T extends { accountId?: string | null }>(
  input: T,
  ...ids: string[]
) {
  const fields = { ...input };
  const { accountId } = fields;
  const account = accountId == null || (typeof accountId === "string" && !accountId.trim())
    ? null
    : readRecordId(accountId);
  const call = await connection(...ids);
  if (account) fields.accountId = numberFor(call.origin, account);
  return { ...call, fields };
}

export const crmWrites = {
  async createContact(input: Omit<CrmContact, "id" | "cinatraObjectId">, store?: PointerWriter<CrmContact>) {
    const { crm, origin, fields } = await connectionForContact(input);
    return written(await crm.createContact(fields), origin, store);
  },
  async updateContact(input: { id: string; patch: Partial<CrmContact> }, store?: PointerWriter<CrmContact>) {
    const { crm, origin, numbers: [id], fields: patch } = await connectionForContact(input.patch, input.id);
    return written(await crm.updateContact({ id, patch }), origin, store);
  },
  async createAccount(input: Omit<CrmAccount, "id" | "cinatraObjectId">, store?: PointerWriter<CrmAccount>) {
    const { crm, origin } = await connection();
    return written(await crm.createAccount(input), origin, store);
  },
  async updateAccount(input: { id: string; patch: Partial<CrmAccount> }, store?: PointerWriter<CrmAccount>) {
    const { crm, origin, numbers: [id] } = await connection(input.id);
    return written(await crm.updateAccount({ id, patch: input.patch }), origin, store);
  },
};

async function membership(method: "addListMember" | "removeListMember", input: CrmListMembership) {
  const { crm, numbers: [listId, objectId] } = await connection(input.listId, input.objectId);
  await crm[method]({ ...input, listId, objectId });
}

export const crmFacade = {
  contact: {
    async search(input: { query: string; limit?: number }, _instanceId?: string) {
      const { crm, origin } = await connection();
      return (await crm.searchContacts(input)).map((record) => wrapRecord(origin, record));
    },
    async get(input: { id: string }, _instanceId?: string) {
      const { crm, origin, numbers: [id] } = await connection(input.id);
      const record = await crm.getContact({ id });
      return record === null ? null : wrapRecord(origin, record);
    },
    create: (input: Omit<CrmContact, "id" | "cinatraObjectId">, _instanceId?: string) =>
      crmWrites.createContact(input),
    update: (input: { id: string; patch: Partial<CrmContact> }, _instanceId?: string) =>
      crmWrites.updateContact(input),
    async findByEmail(input: { email: string }, _instanceId?: string) {
      const { crm, origin } = await connection();
      const record = await crm.findContactByEmail(input);
      return record === null ? null : wrapRecord(origin, record);
    },
  },
  account: {
    async search(input: { query: string; limit?: number }, _instanceId?: string) {
      const { crm, origin } = await connection();
      return (await crm.searchAccounts(input)).map((record) => wrapRecord(origin, record));
    },
    async get(input: { id: string }, _instanceId?: string) {
      const { crm, origin, numbers: [id] } = await connection(input.id);
      const record = await crm.getAccount({ id });
      return record === null ? null : wrapRecord(origin, record);
    },
    create: (input: Omit<CrmAccount, "id" | "cinatraObjectId">, _instanceId?: string) =>
      crmWrites.createAccount(input),
    update: (input: { id: string; patch: Partial<CrmAccount> }, _instanceId?: string) =>
      crmWrites.updateAccount(input),
  },
  list: {
    async search(input: { query: string; objectType?: "contact" | "account" }, _instanceId?: string) {
      return searchLists(chosenProvider(), input);
    },
    async get(input: { id: string }, _instanceId?: string) {
      const { crm, origin, numbers: [id] } = await connection(input.id);
      const record = await crm.getList({ id });
      return record === null ? null : wrapRecord(origin, record);
    },
    async create(input: Omit<CrmList, "id">, _instanceId?: string) {
      const { crm, origin } = await connection();
      return wrapRecord(origin, await crm.createList(input));
    },
    async membersGet(input: { listId: string; limit?: number }, _instanceId?: string) {
      const { crm, origin, numbers: [listId] } = await connection(input.listId);
      const members = await crm.getListMembers({ ...input, listId });
      return {
        contactIds: members.contactIds.map((id) => recordId(origin, id)),
        accountIds: members.accountIds.map((id) => recordId(origin, id)),
      };
    },
    memberAdd: (input: CrmListMembership, _instanceId?: string) => membership("addListMember", input),
    memberRemove: (input: CrmListMembership, _instanceId?: string) => membership("removeListMember", input),
  },
};
