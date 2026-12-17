import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Only the registrations are read here, so the handlers' collaborators are
// replaced by empty stand-ins, as in pointer-write-repair.test.ts.
vi.mock("../facade", () => ({ crmFacade: {} }));
vi.mock("../integration/register-object-types", () => ({
  registerCrmObjectTypes: vi.fn(),
}));
vi.mock("../sync-adapters/twenty-to-graphiti-adapter", () => ({
  registerCrmObjectSyncAdapters: vi.fn(),
}));

import { registerCrmConnectorPrimitives } from "../mcp/module";

// cinatra#4515: a registration states whether its tool acts outward on a
// person's behalf. `outward: {}` states that it does, `outward: "none"` that it
// does not (it only reads, or changes only this instance's own records), and no
// field states nothing. This test pins what every tool of this connector
// registers, so a new tool, or a changed statement, shows up here.
describe("what each CRM tool states about acting outward (cinatra#4515)", () => {
  function registeredConfigs(): Map<string, Record<string, unknown>> {
    const configs = new Map<string, Record<string, unknown>>();
    const server = {
      registerTool: (name: string, config: Record<string, unknown>) => {
        configs.set(name, config);
      },
    } as unknown as Parameters<typeof registerCrmConnectorPrimitives>[0];
    registerCrmConnectorPrimitives(server);
    return configs;
  }

  const UNSTATED = "(nothing stated)";
  function statement(config: Record<string, unknown>): unknown {
    return "outward" in config ? config.outward : UNSTATED;
  }

  const READ_TOOLS = [
    "crm_contact_search",
    "crm_contact_get",
    "crm_contact_find_by_email",
    "crm_account_search",
    "crm_account_get",
    "crm_list_search",
    "crm_list_get",
    "crm_list_members_get",
  ];

  it("states exactly: none on the eight read tools, nothing on the seven that write", () => {
    const stated = Object.fromEntries(
      [...registeredConfigs()].map(([name, config]) => [name, statement(config)]),
    );
    expect(stated).toEqual({
      crm_contact_search: "none",
      crm_contact_get: "none",
      crm_contact_create: UNSTATED,
      crm_contact_update: UNSTATED,
      crm_contact_find_by_email: "none",
      crm_account_search: "none",
      crm_account_get: "none",
      crm_account_create: UNSTATED,
      crm_account_update: UNSTATED,
      crm_list_search: "none",
      crm_list_get: "none",
      crm_list_create: UNSTATED,
      crm_list_members_get: "none",
      crm_list_member_add: UNSTATED,
      crm_list_member_remove: UNSTATED,
    });
  });

  it("states the exact text \"none\" on the read tools, not another value", () => {
    const configs = registeredConfigs();
    for (const name of READ_TOOLS) {
      expect(configs.get(name)?.outward).toBe("none");
    }
  });
});
