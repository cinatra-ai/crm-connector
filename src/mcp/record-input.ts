import { z } from "zod";

// The host validates the item identifiers before filling the write arguments.
export const reviewFields = {
  artifactId: z.string().min(1).optional(),
  representationRevisionId: z.string().min(1).optional(),
  recordJson: z.string().optional(),
};

const argumentsSchema = z.looseObject(reviewFields);
type Kind = "contact" | "company";
/** The company a reviewed contact names without its CRM ID: the facade looks it up. */
export type NamedCompany = { name: string; domainName: string };

function refuse(reason: string): never {
  throw new Error(`${reason}, so nothing was written.`);
}

/**
 * The values of the item. `name` is the item's own name; `substitute` is the value that names a NEW record without one.
 * A change never takes the substitute: it would replace the name in the CRM.
 */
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
    return {
      crmId, companyCrmId: "", company: { name: "", domainName: "" }, name: text("name"), substitute: domainName,
      fields: { ...(domainName && { domainName }) },
    };
  }

  const email = text("email");
  const parts = [text("firstName"), text("lastName")].filter(Boolean);
  const title = text("jobTitle");
  const linkedinUrl = text("linkedinUrl");
  return {
    crmId,
    companyCrmId: id("companyCrmId"),
    company: { name: text("companyName"), domainName: text("companyDomain") },
    // One part of a name is no full name.
    name: text("fullName") || (parts.length === 2 ? parts.join(" ") : ""),
    substitute: parts.join(" ") || email,
    fields: {
      ...(email && { email }),
      ...(title && { title }),
      ...(linkedinUrl && { linkedinUrl }),
    },
  };
}

/**
 * The arguments of a write. A call for a reviewed item takes every value from the item's text and nothing else.
 * `company` is there only for a new contact whose item names a company but holds no CRM ID of it.
 */
export function recordInput(raw: unknown, kind: Kind, action: "create" | "update"): { input: unknown; company?: NamedCompany } {
  const input = argumentsSchema.parse(raw);
  if (input.recordJson === undefined) {
    // A call that names an item is never read as a direct call: the host did not fill in the item's text.
    if (input.artifactId !== undefined || input.representationRevisionId !== undefined) {
      refuse("The call names an item but holds no text (recordJson) of it");
    }
    return { input };
  }

  if (Object.keys(input).some((key) => !Object.hasOwn(reviewFields, key))) {
    refuse("recordJson cannot be combined with other write fields");
  }
  const { crmId, companyCrmId, company, name, substitute, fields } = readRecord(input.recordJson, kind);
  if (action === "update") {
    if (!crmId) refuse(`The item holds no CRM ID (crmId) of the ${kind} to update`);
    const patch = { ...(name && { name }), ...fields, ...(companyCrmId && { accountId: companyCrmId }) };
    if (!Object.keys(patch).length) refuse("The item has no field to change");
    return { input: { id: crmId, patch } };
  }
  if (crmId) refuse(`The item holds the CRM ID (crmId) of a ${kind} that is already in the CRM, so it cannot be created`);
  const newName = name || substitute;
  if (!newName) refuse(`The item has no name for the ${kind}`);
  const created = { name: newName, ...fields, ...(companyCrmId && { accountId: companyCrmId }) };
  if (companyCrmId || !(company.name || company.domainName)) return { input: created };
  if (!company.name || !company.domainName) {
    // The web address stays out of the sentence: it may hold a password or a signed query.
    const [named, missing] = company.name ? [`the company "${company.name}"`, "web address (companyDomain)"] : ["a company", "name (companyName)"];
    refuse(`The item names ${named} without its CRM ID (companyCrmId) and without its ${missing}`);
  }
  return { input: created, company };
}
