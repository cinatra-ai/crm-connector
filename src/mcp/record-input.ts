import { z } from "zod";

// The host validates the item identifiers before filling the write arguments.
export const reviewFields = {
  artifactId: z.string().min(1).optional(),
  representationRevisionId: z.string().min(1).optional(),
  recordJson: z.string().optional(),
};

const argumentsSchema = z.looseObject(reviewFields);
type Kind = "contact" | "company";

function refuse(reason: string): never {
  throw new Error(`${reason}, so nothing was written.`);
}

function revisionFields(json: string, kind: Kind) {
  let item: unknown;
  try {
    item = JSON.parse(json);
  } catch {
    refuse("recordJson is invalid JSON");
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    refuse("recordJson must contain a CRM record");
  }
  const record = item as Record<string, unknown>;
  if (record.cinatraCrmRecord !== 1 || record.kind !== kind) {
    refuse(`recordJson must contain a version 1 ${kind} record`);
  }

  function text(key: string) {
    const value = record[key];
    return typeof value === "string" ? value.trim() : "";
  }

  if (kind === "company") {
    const domainName = text("domain");
    const name = text("name") || domainName;
    return { ...(name && { name }), ...(domainName && { domainName }) };
  }

  const email = text("email");
  const name = text("fullName") || [text("firstName"), text("lastName")].filter(Boolean).join(" ") || email;
  const title = text("jobTitle");
  const linkedinUrl = text("linkedinUrl");
  return {
    ...(name && { name }),
    ...(email && { email }),
    ...(title && { title }),
    ...(linkedinUrl && { linkedinUrl }),
  };
}

export function recordInput(raw: unknown, kind: Kind, action: "create" | "update") {
  const input = argumentsSchema.parse(raw);
  const update = action === "update";
  if (input.recordJson === undefined) {
    const required = update ? ["id", "patch"] : ["name"];
    const missing = required.filter((key) => input[key] == null || input[key] === "");
    if (missing.length) refuse(`Missing ${missing.join(", ")}`);
    return input;
  }

  const rowKey = update ? "id" : kind === "contact" ? "accountId" : undefined;
  if (Object.keys(input).some((key) => key !== rowKey && !Object.hasOwn(reviewFields, key))) {
    refuse("recordJson cannot be combined with other write fields");
  }
  const fields = revisionFields(input.recordJson, kind);
  if (update) {
    if (!input.id) refuse("Missing id");
    if (!Object.keys(fields).length) refuse("recordJson has no field to change");
    return { id: input.id, patch: fields };
  }
  if (!fields.name) refuse("Missing name in recordJson");
  const accountId = input.accountId;
  if (accountId == null || (typeof accountId === "string" && !accountId.trim())) return fields;
  return { ...fields, accountId };
}
