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

function readRecord(json: string, kind: Kind) {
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
  // An ID the item holds in another form is refused, never read as "no ID".
  function id(key: string) {
    const value = record[key];
    if (value != null && typeof value !== "string") refuse(`The item's ${key} is not text`);
    return text(key);
  }

  const crmId = id("crmId");
  if (kind === "company") {
    const domainName = text("domain");
    const name = text("name") || domainName;
    return { crmId, companyCrmId: "", company: "", fields: { ...(name && { name }), ...(domainName && { domainName }) } };
  }

  const email = text("email");
  const name = text("fullName") || [text("firstName"), text("lastName")].filter(Boolean).join(" ") || email;
  const title = text("jobTitle");
  const linkedinUrl = text("linkedinUrl");
  return {
    crmId,
    companyCrmId: id("companyCrmId"),
    company: text("companyName") || text("companyDomain"),
    fields: {
      ...(name && { name }),
      ...(email && { email }),
      ...(title && { title }),
      ...(linkedinUrl && { linkedinUrl }),
    },
  };
}

/** The arguments of a write. A call for a reviewed item takes every value from the item's text and nothing else. */
export function recordInput(raw: unknown, kind: Kind, action: "create" | "update") {
  const input = argumentsSchema.parse(raw);
  if (input.recordJson === undefined) {
    const required = action === "update" ? ["id", "patch"] : ["name"];
    const missing = required.filter((key) => input[key] == null || input[key] === "");
    if (missing.length) refuse(`Missing ${missing.join(", ")}`);
    return input;
  }

  if (Object.keys(input).some((key) => !Object.hasOwn(reviewFields, key))) {
    refuse("recordJson cannot be combined with other write fields");
  }
  const { crmId, companyCrmId, company, fields } = readRecord(input.recordJson, kind);
  if (action === "update") {
    if (!crmId) refuse(`The item holds no CRM ID (crmId) of the ${kind} to update`);
    if (!Object.keys(fields).length) refuse("The item has no field to change");
    return { id: crmId, patch: fields };
  }
  if (crmId) refuse(`The item holds the CRM ID (crmId) of a ${kind} that is already in the CRM, so it cannot be created`);
  if (!fields.name) refuse(`The item has no name for the ${kind}`);
  if (company && !companyCrmId) refuse("The item names a company but holds no CRM ID (companyCrmId) of it");
  return { ...fields, ...(companyCrmId && { accountId: companyCrmId }) };
}
