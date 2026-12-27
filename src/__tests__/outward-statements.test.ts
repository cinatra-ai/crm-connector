import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Only the registrations are read here, so the handlers' collaborators are
// replaced by empty stand-ins, as in pointer-write-repair.test.ts.
vi.mock("../facade", () => ({ crmFacade: {} }));
vi.mock("../integration/register-object-types", () => ({
  registerCrmObjectTypes: vi.fn(),
}));

import { registerCrmConnectorPrimitives } from "../mcp/module";

type Config = {
  outward?: unknown;
  inputSchema: { parse(input: unknown): unknown };
};

const configs = new Map<string, Config>();
registerCrmConnectorPrimitives({
  registerTool: (name: string, config: Config) => configs.set(name, config),
} as never);

const UNSTATED = "(nothing stated)";

describe("CRM tool registrations", () => {
  it("states the outward effect: none for eight reads, the item alone for four writes, nothing yet for three list writes", () => {
    // The item and its version, and the argument that receives its text: no value from a row of the card.
    const recordWrite = {
      subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" },
      bind: { revisionText: "recordJson" },
    };
    const stated = [...configs].map(([name, config]) => [name, "outward" in config ? config.outward : UNSTATED]);
    expect(Object.fromEntries(stated)).toStrictEqual({
      crm_contact_search: "none",
      crm_contact_get: "none",
      crm_contact_create: recordWrite,
      crm_contact_update: recordWrite,
      crm_contact_find_by_email: "none",
      crm_account_search: "none",
      crm_account_get: "none",
      crm_account_create: recordWrite,
      crm_account_update: recordWrite,
      crm_list_search: "none",
      crm_list_get: "none",
      crm_list_create: UNSTATED,
      crm_list_members_get: "none",
      crm_list_member_add: UNSTATED,
      crm_list_member_remove: UNSTATED,
    });
  });

  it.each(["crm_contact_create", "crm_contact_update", "crm_account_create", "crm_account_update"])(
    "%s accepts the item identifiers before binding and retains the revision text",
    (tool) => {
      const schema = configs.get(tool)!.inputSchema;
      const item = { artifactId: "item", representationRevisionId: "revision" };
      expect(schema.parse(item)).toStrictEqual(item);
      const filled = { ...item, recordJson: "{}" };
      expect(schema.parse(filled)).toStrictEqual(filled);
    },
  );
});
