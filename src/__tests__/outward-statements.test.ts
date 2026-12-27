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

describe("CRM tool registrations", () => {
  it("states outward for all fifteen tools", () => {
    const subject = { artifactId: "artifactId", representationRevisionId: "representationRevisionId" };
    const revisionText = "recordJson";
    const update = { subject, bind: { revisionText, fromRow: { id: { input: "records", field: "recordId", key: "artifactId" } } } };
    expect(Object.fromEntries([...configs].map(([name, config]) => [name, config.outward]))).toStrictEqual({
      crm_contact_search: "none",
      crm_contact_get: "none",
      crm_contact_create: { subject, bind: { revisionText, fromRow: { accountId: { input: "accountId" } } } },
      crm_contact_update: update,
      crm_contact_find_by_email: "none",
      crm_account_search: "none",
      crm_account_get: "none",
      crm_account_create: { subject, bind: { revisionText } },
      crm_account_update: update,
      crm_list_search: "none",
      crm_list_get: "none",
      crm_list_create: {},
      crm_list_members_get: "none",
      crm_list_member_add: {},
      crm_list_member_remove: {},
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
