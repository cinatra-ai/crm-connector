import type { CrmConnector, CrmList } from "./contract";
import { CRM_PROVIDER_ERRORS, type ChosenCrmProvider } from "./deps";
import { errorKind } from "./error-kind";
import { namesWorkspace, type CrmOrigin } from "./integration/pointer-writer-core";

/** The optional contract member that names the workspace. Spelled out here so this
 *  package also compiles against a host whose contract does not have it yet. */
type MayDescribeWorkspace = { describeWorkspace?(): Promise<{ workspaceId: string }> };

function canEncode(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

export async function originOf({ providerId, crm }: ChosenCrmProvider): Promise<CrmOrigin> {
  if (!canEncode(providerId)) {
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown("unknown", "the provider id cannot be encoded"));
  }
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
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "the question failed"));
  }
  if (!hasMember) return { providerId, workspaceId: null };
  if (!isFunction) {
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "its member describeWorkspace is not a function"));
  }
  if (!namesWorkspace(workspaceId)) {
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "its answer names none"));
  }
  if (!canEncode(workspaceId)) {
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "the workspace id cannot be encoded"));
  }
  return { providerId, workspaceId };
}

export function recordId({ providerId, workspaceId }: CrmOrigin, id: string): string {
  if (
    typeof id !== "string" || !id.trim() ||
    typeof providerId !== "string" || !providerId.trim() ||
    (workspaceId !== null && !namesWorkspace(workspaceId))
  ) {
    throw new Error("The CRM returned an unusable record id.");
  }
  return `crm:${encodeURIComponent(providerId)}:${encodeURIComponent(workspaceId ?? "")}:${encodeURIComponent(id)}`;
}

export function readRecordId(value: string) {
  try {
    const parts = value.split(":");
    if (parts.length === 4 && parts[0] === "crm") {
      const providerId = decodeURIComponent(parts[1]);
      const workspaceId = decodeURIComponent(parts[2]) || null;
      const id = decodeURIComponent(parts[3]);
      if (recordId({ providerId, workspaceId }, id) === value) {
        return { providerId, workspaceId, id };
      }
    }
  } catch {
    // Invalid escapes and unusable fields get the same message as other malformed ids.
  }
  throw new Error("This is not an id from the CRM tools. Search for the record first.");
}

export function numberFor(origin: CrmOrigin, record: ReturnType<typeof readRecordId>): string {
  if (record.providerId !== origin.providerId || record.workspaceId !== origin.workspaceId) {
    throw new Error("This record belongs to another CRM or workspace than the one connected now.");
  }
  return record.id;
}

export function wrapRecord<T extends { id: string; accountId?: string | null }>(origin: CrmOrigin, record: T): T {
  const result = { ...record, id: recordId(origin, record.id) };
  if (record.accountId != null && (typeof record.accountId !== "string" || record.accountId.trim())) {
    result.accountId = recordId(origin, record.accountId);
  }
  return result;
}

export async function searchLists(
  chosen: ChosenCrmProvider,
  input: { query: string; objectType?: "contact" | "account" },
): Promise<CrmList[]> {
  const origin = await originOf(chosen);
  return (await chosen.crm.searchLists(input)).map((list) => wrapRecord(origin, list));
}
