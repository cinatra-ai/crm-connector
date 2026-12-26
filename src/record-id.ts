import type { CrmList } from "./contract";
import { usableId, type CrmConnection } from "./deps";
import type { CrmOrigin } from "./integration/pointer-writer-core";

export function withCopiedInput<Input, Args extends unknown[], Result>(
  method: (input: Input, ...args: Args) => Promise<Result>,
) {
  return async (input: Input, ...args: Args) => method(structuredClone(input), ...args);
}

export function recordId({ providerId, workspaceId }: CrmOrigin, id: string): string {
  if (!usableId(id)) {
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
      if (
        usableId(providerId) &&
        (workspaceId === null || usableId(workspaceId)) &&
        recordId({ providerId, workspaceId }, id) === value
      ) {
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

export function copyRecord<T extends { id: string; inLists?: unknown }>(record: T): T {
  const copy = { ...record };
  if (Array.isArray(copy.inLists)) copy.inLists = [...copy.inLists];
  return copy;
}

export function wrapRecord<T extends { id: string; accountId?: string | null }>(
  origin: CrmOrigin,
  record: T,
  id = recordId(origin, record.id),
): T {
  const result = copyRecord(record);
  result.id = id;
  const { accountId } = result;
  if (accountId != null && (typeof accountId !== "string" || accountId.trim())) {
    result.accountId = recordId(origin, accountId);
  }
  return result;
}

export async function searchLists(
  { crm, origin }: CrmConnection,
  input: { query: string; objectType?: "contact" | "account" },
): Promise<CrmList[]> {
  const lists = await crm.searchLists({ query: input.query, objectType: input.objectType });
  return lists.map((list) => wrapRecord(origin, list));
}
