// Every stored contact and company records the CRM that accepted it: the
// provider the host had chosen and that provider's own workspace id. These
// tests go through register(ctx) and the registered tools with made-up providers,
// because the value must be fixed before the write and must survive a later repair.

import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetObjectsProviderForTests,
  setCrmRequestActorResolver,
  setObjectsProvider,
  type ExtensionHostContext,
} from "@cinatra-ai/sdk-extensions";

vi.mock("server-only", () => ({}));

import { _resetCrmDepsForTests, CRM_FACADE_MEMBERS } from "../deps";
import { crmFacade, type CrmConnector } from "../index";
import { registerCrmConnectorPrimitives } from "../mcp/module";
import { register } from "../register";

const ONE = "@example/crm-provider-one";
const TWO = "@example/crm-provider-two";

const saveObject = vi.fn();
const enqueueJob = vi.fn();
const resolveChosenProvider = vi.fn();
const order: string[] = [];

function provider(overrides: Record<string, unknown> = {}) {
  const write = (record: Record<string, unknown>) =>
    vi.fn(async () => {
      order.push("write");
      return record;
    });
  return {
    ...Object.fromEntries(CRM_FACADE_MEMBERS.map((member) => [member, vi.fn(async () => null)])),
    createContact: write({ id: "7", name: "Ada" }),
    updateContact: write({ id: "7", name: "Ada" }),
    createAccount: write({ id: "7", name: "Example Ltd" }),
    updateAccount: write({ id: "7", name: "Example Ltd" }),
    describeWorkspace: vi.fn(async () => {
      order.push("workspace");
      return { workspaceId: "ws-1" };
    }),
    ...overrides,
  } as Record<string, ReturnType<typeof vi.fn>>;
}

const tools = new Map<string, (raw: unknown) => Promise<{ structuredContent: unknown }>>();
registerCrmConnectorPrimitives({
  registerTool: (name: string, _config: unknown, handler: never) => tools.set(name, handler),
} as never);
const callTool = (name: string, input: unknown) => tools.get(name)!(input);

const WRITES: [string, unknown][] = [
  ["crm_contact_create", { name: "Ada" }],
  ["crm_contact_update", { id: "7", patch: { name: "Ada" } }],
  ["crm_account_create", { name: "Example Ltd" }],
  ["crm_account_update", { id: "7", patch: { name: "Example Ltd" } }],
];

const objects = {
  saveObject,
  registerObjectType: vi.fn(),
  registerSyncAdapter: vi.fn(),
  addGraphitiEpisodeForObject: vi.fn(),
};

type Entry = { packageName: string; impl: unknown };

/** Activates the connector as the host does, with `one` chosen and `two` installed beside it. */
function activate(one: unknown = provider(), two: unknown = provider()) {
  const registry = new Map<string, Entry[]>([
    ["crm-provider", [{ packageName: ONE, impl: one }, { packageName: TWO, impl: two }]],
    ["@cinatra-ai/host:objects-integration", [{ packageName: "host", impl: { getObjectsProvider: () => objects } }]],
  ]);
  register({
    capabilities: {
      registerProvider: (capability: string, entry: Entry) => registry.set(capability, [entry]),
      resolveProviders: (capability: string) => registry.get(capability) ?? [],
      resolveChosenProvider,
    },
    jobs: { enqueue: enqueueJob },
  } as unknown as ExtensionHostContext);
  return registry.get("crm-pointer-writer")![0]!.impl as { writePointer(payload: unknown): Promise<void> };
}

beforeEach(() => {
  vi.clearAllMocks();
  saveObject.mockReset();
  resolveChosenProvider.mockReset().mockReturnValue({ kind: "chosen", providerId: ONE });
  order.length = 0;
  _resetCrmDepsForTests();
  setCrmRequestActorResolver({ getActor: () => ({ orgId: "org-1", userId: "user-7" }) as never });
  _resetObjectsProviderForTests();
  setObjectsProvider(objects);
});

describe("a written contact or company records its CRM", () => {
  it.each(WRITES)("%s stores provider and workspace beside the number", async (tool, input) => {
    activate();
    await callTool(tool, input);
    expect(saveObject.mock.calls[0]![0].rawData).toMatchObject({
      external_id: "7",
      external_source: ONE,
      external_workspace: "ws-1",
    });
  });

  it.each(WRITES)("%s finds the provider once and learns the workspace before it writes", async (tool, input) => {
    // A second look would find another choice: the entry would name a CRM that does not hold the record.
    resolveChosenProvider
      .mockReturnValueOnce({ kind: "chosen", providerId: ONE })
      .mockReturnValue({ kind: "chosen", providerId: TWO });
    activate();
    await callTool(tool, input);
    expect(resolveChosenProvider).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["workspace", "write"]);
    expect(saveObject.mock.calls[0]![0].rawData.external_source).toBe(ONE);
  });

  it.each(WRITES)("%s does not write while the workspace is not known", async (tool, input) => {
    let answer!: (value: { workspaceId: string }) => void;
    const describeWorkspace = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    activate(provider({ describeWorkspace }));
    const call = callTool(tool, input);
    await vi.waitFor(() => expect(describeWorkspace).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual([]);
    answer({ workspaceId: "ws-1" });
    await call;
    expect(order).toEqual(["write"]);
  });

  it("answers the caller with the record only", async () => {
    activate();
    const { structuredContent } = await callTool("crm_contact_create", { name: "Ada" });
    expect(structuredContent).toEqual({ id: "7", name: "Ada" });
  });

  it("stores the provider alone when the provider has no member that names a workspace", async () => {
    activate(provider({ describeWorkspace: undefined }));
    await callTool("crm_contact_create", { name: "Ada" });
    const { rawData } = saveObject.mock.calls[0]![0];
    expect(rawData.external_source).toBe(ONE);
    expect(rawData).not.toHaveProperty("external_workspace");
  });

  it.each([
    ["fails", vi.fn(async () => Promise.reject(new Error("upstream HTTP 503"))), /the question failed/],
    ["has an answer that is empty", vi.fn(async () => null), /names none/],
    ["names none", vi.fn(async () => ({ workspaceId: " " })), /names none/],
  ])("writes nothing and says why when the question for the workspace %s", async (_case, describeWorkspace, why) => {
    const crm = provider({ describeWorkspace });
    activate(crm);
    const failure = await callTool("crm_contact_create", { name: "Ada" }).catch((err: Error) => err.message);
    expect(failure).toMatch(/nothing was written/);
    expect(failure).toMatch(/Try again/);
    expect(failure).toMatch(why);
    expect(crm.createContact).not.toHaveBeenCalled();
    expect(saveObject).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it("keeps the text of the provider's error out of the answer and the log", async () => {
    const original = Object.assign(new Error("GET https://crm.example/?key=not-for-callers"), { code: "ECONNREFUSED" });
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    activate(provider({ describeWorkspace: vi.fn(async () => Promise.reject(original)) }));
    const failure = await callTool("crm_contact_create", { name: "Ada" }).catch((err: Error) => err);
    const logged = log.mock.calls.map(([line]) => String(line)).join("");
    log.mockRestore();
    expect((failure as Error).message).not.toMatch(/not-for-callers|crm\.example/);
    // The host may print the whole error, so the original must not hang on it.
    expect(inspect(failure)).not.toMatch(/not-for-callers|crm\.example/);
    expect(logged).toContain("Error ECONNREFUSED");
    expect(logged).not.toMatch(/not-for-callers|crm\.example/);
  });

  it("keeps an error out that comes from reading the member itself", async () => {
    const crm = provider();
    const broken = Object.create(null, { name: { get: () => { throw new Error("not-for-callers"); } } });
    Object.defineProperty(crm, "describeWorkspace", { get: () => { throw broken; } });
    activate(crm);
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const failure = await callTool("crm_contact_create", { name: "Ada" }).catch((err: Error) => err.message);
    log.mockRestore();
    expect(failure).toMatch(/nothing was written.*the question failed/);
    expect(crm.createContact).not.toHaveBeenCalled();
  });

  it("asks the provider as its own object", async () => {
    const crm = Object.assign(provider(), {
      id: "ws-own",
      async describeWorkspace(this: { id: string }) { return { workspaceId: this.id }; },
    });
    activate(crm);
    await callTool("crm_contact_create", { name: "Ada" });
    expect(saveObject.mock.calls[0]![0].rawData.external_workspace).toBe("ws-own");
  });

  it("leaves the public facade as it was: the record alone, with an instance argument", async () => {
    activate();
    expect(await crmFacade.contact.create({ name: "Ada" }, "instance-1")).toEqual({ id: "7", name: "Ada" });
    expect(await crmFacade.contact.update({ id: "7", patch: {} }, "instance-1")).toEqual({ id: "7", name: "Ada" });
    expect(await crmFacade.account.create({ name: "Example Ltd" }, "instance-1")).toEqual({ id: "7", name: "Example Ltd" });
    expect(await crmFacade.account.update({ id: "7", patch: {} }, "instance-1")).toEqual({ id: "7", name: "Example Ltd" });
  });

  it.each([null, "ws-1", {}])("writes nothing when the member is there but is no function (%j)", async (describeWorkspace) => {
    const crm = provider({ describeWorkspace });
    activate(crm);
    await expect(callTool("crm_contact_create", { name: "Ada" })).rejects.toThrow(/nothing was written.*describeWorkspace/);
    expect(crm.createContact).not.toHaveBeenCalled();
    expect(saveObject).not.toHaveBeenCalled();
  });
});

describe("the repair job keeps the CRM of the first write", () => {
  it.each(WRITES)("%s: stores exactly what the first write would have stored, after the choice has changed", async (tool, input) => {
    const writer = activate();
    saveObject.mockRejectedValueOnce(new Error("database not reachable"));
    await callTool(tool, input);
    const firstWrite = saveObject.mock.calls[0]![0];
    // The queue keeps the payload as JSON.
    const queued = JSON.parse(JSON.stringify(enqueueJob.mock.calls[0]![1]));

    resolveChosenProvider.mockClear().mockReturnValue({ kind: "chosen", providerId: TWO });
    await writer.writePointer(queued);

    const repair = saveObject.mock.calls[1]![0];
    expect(repair.typeHint).toBe(firstWrite.typeHint);
    expect(repair.rawData).toEqual(firstWrite.rawData);
    expect(repair.actor).toEqual(firstWrite.actor);
    expect(repair.actor).toMatchObject({ orgId: "org-1", userId: "user-7" });
    expect(repair.rawData).toMatchObject({ external_source: ONE, external_workspace: "ws-1" });
    expect(resolveChosenProvider).not.toHaveBeenCalled();
  });

  it("fails so that the queue tries again, and writes the same entry on the next try", async () => {
    const writer = activate();
    const queued = {
      type: "contact", externalId: "7", name: "Ada",
      providerId: ONE, workspaceId: "ws-1", orgId: "org-1", userId: null,
    };
    saveObject.mockRejectedValueOnce(new Error("database not reachable"));
    await expect(writer.writePointer(queued)).rejects.toThrow("database not reachable");
    await writer.writePointer(queued);
    expect(saveObject.mock.calls[1]![0]).toEqual(saveObject.mock.calls[0]![0]);
  });

  it("refuses an entry that names no CRM, because the save would remove a recorded one", async () => {
    const writer = activate();
    const entry = { type: "contact", externalId: "7", name: "Ada", orgId: "org-1" };
    await expect(writer.writePointer(entry)).rejects.toThrow(/without the CRM/);
    // Not stated is not the same as null, which says that the CRM has no workspaces.
    await expect(writer.writePointer({ ...entry, providerId: ONE })).rejects.toThrow(/without the CRM/);
    for (const [providerId, workspaceId] of [[ONE, ""], [ONE, " "], [" ", "ws-1"], [" ", null]]) {
      await expect(writer.writePointer({ ...entry, providerId, workspaceId })).rejects.toThrow(/without the CRM/);
    }
    expect(saveObject).not.toHaveBeenCalled();
  });
});

describe("a slot shared with another version of this package", () => {
  const slot = Symbol.for("@cinatra-ai/crm-connector:host-deps/v1");

  it("new code refuses to write through a slot an older version bound, and still reads", async () => {
    const crm = provider({ searchContacts: vi.fn(async () => [{ id: "7", name: "Ada" }]) });
    // What the older version puts there: no resolver that names the provider.
    (globalThis as Record<symbol, unknown>)[slot] = {
      getActor: async () => null,
      enqueueJob,
      resolveCrmProvider: () => crm,
    };
    for (const [tool, input] of WRITES) {
      await expect(callTool(tool, input)).rejects.toThrow(/nothing was written.*restart/);
    }
    expect(order).toEqual([]);
    expect(saveObject).not.toHaveBeenCalled();
    const { structuredContent } = await callTool("crm_contact_search", { query: "ada" });
    expect(structuredContent).toEqual([{ id: "7", name: "Ada" }]);
    expect(await crmFacade.contact.create({ name: "Ada" })).toEqual({ id: "7", name: "Ada" });
  });

  it("an older caller gets the provider itself from the slot this version binds", async () => {
    const crm = provider();
    activate(crm);
    const bound = (globalThis as unknown as Record<symbol, { resolveCrmProvider(): CrmConnector }>)[slot]!;
    expect(bound.resolveCrmProvider()).toBe(crm);
    expect(await bound.resolveCrmProvider().createContact({ name: "Ada" })).toEqual({ id: "7", name: "Ada" });
  });
});
