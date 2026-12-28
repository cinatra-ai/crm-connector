// serverEntry `register(ctx)` — capability registration tests.
//
// The lazy/guarded host-access cutover: the host resolves
// `object-type-registrar` / `crm-pointer-writer`
// capability providers instead of value-importing this package. register(ctx)
// must be REGISTRATION-ONLY (no I/O — required-extension-activation arms a
// prod-boot throw on activation failure), take every host value through the
// `@cinatra-ai/host:objects-integration` service (host-peer-value-import ban:
// no SDK value import in this graph), and degrade to no-ops while the host
// surface is unwired.
//
// cinatra#6463: the CRM is the source of truth. The connector registers no
// `crm-sync-bootstrap` capability and no object-sync adapter, so nothing
// fetches full CRM records to copy them into the knowledge graph.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { _resetCrmDepsForTests, getCrmDeps } from "../deps";
import { register } from "../register";
import { CRM_OBJECT_TYPE_DEFINITIONS } from "../integration/object-type-definitions";
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

type Registered = Map<string, { packageName: string; impl: unknown }[]>;

const CRM_PROVIDER_PACKAGE = "@example/some-crm-provider";

type CrmSetup = {
  /** The answer of `resolveChosenProvider`; omitted = an older host without the method. */
  chosen?: { kind: "chosen"; providerId: string } | { kind: "none" } | { kind: "ambiguous" };
  /** The `crm-provider` entries `resolveProviders` returns. */
  providers?: { packageName: string; impl: unknown }[];
};

/** A host that chose the made-up provider and resolves it to `impl`. */
function chosenCrm(impl: unknown): CrmSetup {
  return {
    chosen: { kind: "chosen", providerId: CRM_PROVIDER_PACKAGE },
    providers: [{ packageName: CRM_PROVIDER_PACKAGE, impl }],
  };
}

function makeCtx(hostServiceImpl: unknown | null, crm: CrmSetup = { chosen: { kind: "none" } }) {
  const registered: Registered = new Map();
  const ctx = {
    capabilities: {
      registerProvider: (capability: string, provider: { packageName: string; impl: unknown }) => {
        const list = registered.get(capability) ?? [];
        list.push(provider);
        registered.set(capability, list);
      },
      resolveProviders: (capability: string) => {
        if (capability === "@cinatra-ai/host:objects-integration" && hostServiceImpl) {
          return [{ packageName: "@cinatra-ai/host", impl: hostServiceImpl }];
        }
        if (capability === "crm-provider") return crm.providers ?? [];
        return registered.get(capability) ?? [];
      },
      ...(crm.chosen
        ? {
            resolveChosenProvider: (capability: string) =>
              capability === "crm-provider" ? crm.chosen : { kind: "none" },
          }
        : {}),
    },
  } as unknown as ExtensionHostContext;
  return { ctx, registered };
}

function fullCrmImpl() {
  const members = [
    "searchContacts","getContact","createContact","updateContact","findContactByEmail",
    "searchAccounts","getAccount","createAccount","updateAccount",
    "searchLists","getList","createList","getListMembers","addListMember","removeListMember",
  ];
  return Object.fromEntries(members.map((m) => [m, vi.fn()])) as Record<string, ReturnType<typeof vi.fn>>;
}

function makeObjectsProvider() {
  return {
    registerObjectType: vi.fn(),
    registerSyncAdapter: vi.fn(),
    addGraphitiEpisodeForObject: vi.fn(async () => ({ episodeUuid: "ep-1" })),
    saveObject: vi.fn(async (_req: unknown) => ({
      objectId: "obj-1",
      type: "@cinatra-ai/entity-accounts:account",
      isNew: true,
      wasMerged: false,
      confidence: 1,
      changeSetId: "cs-1",
    })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetCrmDepsForTests();
});

describe("register(ctx)", () => {
  it("registers the two capabilities and is REGISTRATION-ONLY (no registry mutation, no I/O at activation — probe-safe)", () => {
    const provider = makeObjectsProvider();
    const { ctx, registered } = makeCtx({
      getObjectsProvider: () => provider,
    });
    register(ctx);

    expect([...registered.keys()].sort()).toEqual([
      "crm-pointer-writer",
      "object-type-registrar",
    ]);
    // Probe-safety contract: the hot-update probe runs register(ctx) with
    // inert registration sinks but REAL capability reads — register(ctx) must
    // therefore NOT touch the live objects surface at activation.
    expect(provider.registerObjectType).not.toHaveBeenCalled();
    expect(provider.registerSyncAdapter).not.toHaveBeenCalled();
    expect(provider.saveObject).not.toHaveBeenCalled();
    expect(provider.addGraphitiEpisodeForObject).not.toHaveBeenCalled();
  });

  it("the object-type-registrar impl registers all definitions when invoked by the host loop", () => {
    const provider = makeObjectsProvider();
    const { ctx, registered } = makeCtx({
      getObjectsProvider: () => provider,
    });
    register(ctx);
    const registrar = registered.get("object-type-registrar")?.[0]?.impl as {
      registerObjectTypes(): void;
    };
    registrar.registerObjectTypes();
    expect(provider.registerObjectType).toHaveBeenCalledTimes(CRM_OBJECT_TYPE_DEFINITIONS.length);
  });

  it("registers no CRM-to-graph copy: no crm-sync-bootstrap capability, and no impl registers a sync adapter or reads a CRM record into the graph (cinatra#6463)", async () => {
    const provider = makeObjectsProvider();
    const crm = fullCrmImpl();
    const { ctx, registered } = makeCtx({ getObjectsProvider: () => provider }, chosenCrm(crm));
    register(ctx);
    expect(registered.has("crm-sync-bootstrap")).toBe(false);

    // Invoke every member of every registered impl the way the host does.
    (registered.get("object-type-registrar")?.[0]?.impl as { registerObjectTypes(): void }).registerObjectTypes();
    await (registered.get("crm-pointer-writer")?.[0]?.impl as {
      writePointer(p: unknown): Promise<void>;
    }).writePointer({ type: "contact", externalId: "tw-1", name: "Ada", providerId: "@example/crm-provider-one", workspaceId: "ws-1", orgId: "org-1", userId: "user-1" });

    expect(provider.registerSyncAdapter).not.toHaveBeenCalled();
    expect(provider.addGraphitiEpisodeForObject).not.toHaveBeenCalled();
    expect(crm.getContact).not.toHaveBeenCalled();
    expect(crm.getAccount).not.toHaveBeenCalled();
  });

  it("degrades to no-op registration while the host objects surface is unwired (never throws at activation)", () => {
    const { ctx, registered } = makeCtx(null);
    expect(() => register(ctx)).not.toThrow();
    // Capabilities still registered (they degrade per call); eager calls no-op.
    expect([...registered.keys()].sort()).toEqual([
      "crm-pointer-writer",
      "object-type-registrar",
    ]);
  });

  it("binds only on real activation when the pointer writer becomes visible", () => {
    const { ctx, registered } = makeCtx(null);
    registered.set("crm-pointer-writer", [{ packageName: "@cinatra-ai/crm-connector", impl: {} }]);
    const resolve = vi.spyOn(ctx.capabilities, "resolveProviders");
    const sink = vi.spyOn(ctx.capabilities, "registerProvider").mockImplementation(() => {});
    register(ctx);
    expect(resolve).toHaveBeenCalledWith("crm-pointer-writer");
    expect(() => getCrmDeps()).toThrow(/host runtime deps not registered/);

    sink.mockRestore();
    register(ctx);
    expect(registered.get("crm-pointer-writer")).toHaveLength(2);
    expect(registered.has("crm-list-reader")).toBe(false);
    expect(getCrmDeps().connectChosenCrm).toBeTypeOf("function");
  });

  it("the pointer-writer impl registers types before saving and mints the synthetic member actor", async () => {
    const provider = makeObjectsProvider();
    const calls: string[] = [];
    provider.registerObjectType.mockImplementation(() => calls.push("registerType"));
    provider.saveObject.mockImplementation(async (req: unknown) => {
      calls.push("save");
      const r = req as { typeHint: string; actor: Record<string, unknown>; rawData: unknown };
      expect(r.typeHint).toBe("@cinatra-ai/entity-contacts:contact");
      expect(r.rawData).toEqual({
        type: "contact",
        external_id: "tw-9",
        external_source: "@example/crm-provider-one",
        external_workspace: "ws-1",
        name: "Ada",
      });
      expect(r.actor.orgId).toBe("org-1");
      expect(r.actor.organizationId).toBe("org-1");
      expect(r.actor.userId).toBe("user-1");
      expect(r.actor.roles).toEqual(["member"]);
      return {
        objectId: "obj-2",
        type: r.typeHint,
        isNew: true,
        wasMerged: false,
        confidence: 1,
        changeSetId: "cs-2",
      };
    });
    const { ctx, registered } = makeCtx({
      getObjectsProvider: () => provider,
    });
    register(ctx);
    const writer = registered.get("crm-pointer-writer")?.[0]?.impl as {
      writePointer(p: unknown): Promise<void>;
    };
    await writer.writePointer({
      type: "contact",
      externalId: "tw-9",
      name: "Ada",
      providerId: "@example/crm-provider-one",
      workspaceId: "ws-1",
      orgId: "org-1",
      userId: "user-1",
    });
    expect(calls.filter((c) => c === "registerType").length).toBe(
      CRM_OBJECT_TYPE_DEFINITIONS.length, // register-types-before-write, owned by the impl
    );
    expect(calls[calls.length - 1]).toBe("save");
  });
});
