import "server-only";

import type { CrmConnector, CrmContact, CrmAccount, CrmList, CrmListMembership } from "./contract";
import { getCrmDeps } from "./deps";

// The facade asks the host, through the connector's bound deps, which CRM
// provider the instance has chosen, and calls that provider. It names no
// provider itself; a missing, ambiguous or malformed choice raises an error
// that tells the administrator what to do (see resolveChosenCrmProvider in
// ./deps). `instanceId` is accepted for the callers' sake; the choice is per
// host instance, not per connector instance.

function resolveProvider(_instanceId?: string): CrmConnector {
  return getCrmDeps().resolveCrmProvider();
}

export const crmFacade = {
  contact: {
    search: (input: { query: string; limit?: number }, instanceId?: string): Promise<CrmContact[]> =>
      resolveProvider(instanceId).searchContacts(input),
    get: (input: { id: string }, instanceId?: string): Promise<CrmContact | null> =>
      resolveProvider(instanceId).getContact(input),
    create: (input: Omit<CrmContact, "id" | "cinatraObjectId">, instanceId?: string): Promise<CrmContact> =>
      resolveProvider(instanceId).createContact(input),
    update: (input: { id: string; patch: Partial<CrmContact> }, instanceId?: string): Promise<CrmContact> =>
      resolveProvider(instanceId).updateContact(input),
    findByEmail: (input: { email: string }, instanceId?: string): Promise<CrmContact | null> =>
      resolveProvider(instanceId).findContactByEmail(input),
  },
  account: {
    search: (input: { query: string; limit?: number }, instanceId?: string): Promise<CrmAccount[]> =>
      resolveProvider(instanceId).searchAccounts(input),
    get: (input: { id: string }, instanceId?: string): Promise<CrmAccount | null> =>
      resolveProvider(instanceId).getAccount(input),
    create: (input: Omit<CrmAccount, "id" | "cinatraObjectId">, instanceId?: string): Promise<CrmAccount> =>
      resolveProvider(instanceId).createAccount(input),
    update: (input: { id: string; patch: Partial<CrmAccount> }, instanceId?: string): Promise<CrmAccount> =>
      resolveProvider(instanceId).updateAccount(input),
  },
  list: {
    search: (input: { query: string; objectType?: "contact" | "account" }, instanceId?: string): Promise<CrmList[]> =>
      resolveProvider(instanceId).searchLists(input),
    get: (input: { id: string }, instanceId?: string): Promise<CrmList | null> =>
      resolveProvider(instanceId).getList(input),
    create: (input: Omit<CrmList, "id">, instanceId?: string): Promise<CrmList> =>
      resolveProvider(instanceId).createList(input),
    membersGet: (
      input: { listId: string; limit?: number },
      instanceId?: string,
    ): Promise<{ contactIds: string[]; accountIds: string[] }> =>
      resolveProvider(instanceId).getListMembers(input),
    memberAdd: (input: CrmListMembership, instanceId?: string): Promise<void> =>
      resolveProvider(instanceId).addListMember(input),
    memberRemove: (input: CrmListMembership, instanceId?: string): Promise<void> =>
      resolveProvider(instanceId).removeListMember(input),
  },
};
