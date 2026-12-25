import "server-only";

import type { CrmConnector, CrmContact, CrmAccount, CrmList, CrmListMembership } from "./contract";
import { CRM_PROVIDER_ERRORS, getCrmDeps, type ChosenCrmProvider } from "./deps";
import type { CrmOrigin } from "./integration/pointer-writer-core";

// The facade asks the host, through the connector's bound deps, which CRM
// provider the instance has chosen, and calls that provider. It names no
// provider itself; a missing, ambiguous or malformed choice raises an error
// that tells the administrator what to do (see resolveChosenCrmProvider in
// ./deps). `instanceId` is accepted for the callers' sake; the choice is per
// host instance, not per connector instance.

function resolveProvider(_instanceId?: string): CrmConnector {
  return getCrmDeps().resolveCrmProvider();
}

/** The optional contract member that names the workspace. Spelled out here so this
 *  package also compiles against a host whose contract does not have it yet. */
type MayDescribeWorkspace = { describeWorkspace?(): Promise<{ workspaceId: string }> };

/** The class and code of an error, for the log. Its text may hold connection
 *  details, so it is not written there. */
function errorKind(err: unknown): string {
  try {
    const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
    const parts = [name, code].map(String).filter((part) => /^-?\w{1,60}$/.test(part) && part !== "undefined");
    return parts.join(" ") || "unknown error";
  } catch {
    return "unknown error"; // an error whose own fields throw
  }
}

/** The CRM a write goes to. A provider without the member has no workspace to name;
 *  any other provider that cannot name one stops the call before anything is
 *  written. The caller gets a plain reason; the provider's own error stays the
 *  `cause`, because its text may hold connection details. */
async function originOf({ providerId, crm }: ChosenCrmProvider): Promise<CrmOrigin> {
  let hasMember = true;
  let isFunction = false;
  let workspaceId: unknown;
  try {
    // Read once: the member is the provider's code, and reading it can throw too.
    const describe: unknown = (crm as CrmConnector & MayDescribeWorkspace).describeWorkspace;
    hasMember = describe !== undefined;
    isFunction = typeof describe === "function";
    if (typeof describe === "function") {
      workspaceId = ((await describe.call(crm)) as { workspaceId?: unknown } | null | undefined)?.workspaceId;
    }
  } catch (err) {
    process.stderr.write(
      `[crm-connector] the CRM provider "${providerId}" failed to name its workspace: ${errorKind(err)}\n`,
    );
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "the question failed"), { cause: err });
  }
  if (!hasMember) return { providerId, workspaceId: null };
  if (!isFunction) {
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "its member describeWorkspace is not a function"));
  }
  if (typeof workspaceId !== "string" || workspaceId.trim() === "") {
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "its answer names none"));
  }
  return { providerId, workspaceId };
}

/** A written record together with the CRM that accepted it. */
export type CrmWritten<T> = { record: T; origin: CrmOrigin };

/** One write: the provider is found ONCE, names its workspace, then takes the write,
 *  so the recorded CRM is the one that holds the record. Refused while the slot is
 *  still bound by an older version, which cannot say which provider it chose. */
async function writeTo<T>(write: (crm: CrmConnector) => Promise<T>): Promise<CrmWritten<T>> {
  const { resolveCrmProviderWithId } = getCrmDeps();
  if (!resolveCrmProviderWithId) throw new Error(CRM_PROVIDER_ERRORS.boundByOlderVersion);
  const chosen = resolveCrmProviderWithId();
  const origin = await originOf(chosen);
  return { record: await write(chosen.crm), origin };
}

/** The four writes of this package's own tools. They store an entry after the write,
 *  so they need the CRM beside the record. Internal: `crmFacade` below is the public
 *  surface, and its writes answer the record alone. */
export const crmWrites = {
  createContact: (input: Omit<CrmContact, "id" | "cinatraObjectId">) => writeTo((crm) => crm.createContact(input)),
  updateContact: (input: { id: string; patch: Partial<CrmContact> }) => writeTo((crm) => crm.updateContact(input)),
  createAccount: (input: Omit<CrmAccount, "id" | "cinatraObjectId">) => writeTo((crm) => crm.createAccount(input)),
  updateAccount: (input: { id: string; patch: Partial<CrmAccount> }) => writeTo((crm) => crm.updateAccount(input)),
};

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
