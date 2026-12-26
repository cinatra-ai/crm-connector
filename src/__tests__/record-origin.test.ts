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

import { _resetCrmDepsForTests, CRM_FACADE_MEMBERS, CRM_PROVIDER_ERRORS } from "../deps";
import { crmFacade } from "../index";
import { CRM_OBJECT_TYPE_DEFINITIONS } from "../integration/object-type-definitions";
import { registerCrmConnectorPrimitives } from "../mcp/module";
import { findContactByEmailAction } from "../chat-widgets/find-contact-action";
import { recordId } from "../record-id";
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

const SEVEN = "crm:%40example%2Fcrm-provider-one:ws-1:7";
const WRITES: [string, unknown][] = [
  ["crm_contact_create", { name: "Ada" }],
  ["crm_contact_update", { id: SEVEN, patch: { name: "Ada" } }],
  ["crm_account_create", { name: "Example Ltd" }],
  ["crm_account_update", { id: SEVEN, patch: { name: "Example Ltd" } }],
];

const objects = {
  saveObject,
  registerObjectType: vi.fn(),
  registerSyncAdapter: vi.fn(),
  addGraphitiEpisodeForObject: vi.fn(),
};

type Entry = { packageName: string; impl: unknown };

/** Activates the connector as the host does, with `one` chosen and `two` installed beside it. */
function activate(one: unknown = provider(), two: unknown = provider(), providerId = ONE) {
  const registry = new Map<string, Entry[]>([
    ["crm-provider", [{ packageName: providerId, impl: one }, { packageName: TWO, impl: two }]],
    ["@cinatra-ai/host:objects-integration", [{ packageName: "host", impl: { getObjectsProvider: () => objects } }]],
  ]);
  register({
    capabilities: {
      registerProvider: (capability: string, entry: Entry) => registry.set(capability, [entry]),
      resolveProviders: (capability: string) => registry.get(capability) ?? [],
      resolveChosenProvider,
    },
    authSession: { getActor: async () => ({ userId: "user-7", organizationId: "org-1", orgRole: "member" }) },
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
  for (const type of ["contact", "account"]) {
    it.each([true, false])(`saves every required ${type} field (has workspace: %s)`, async (hasWorkspace) => {
      activate(hasWorkspace ? provider() : provider({ describeWorkspace: undefined }));
      await callTool(`crm_${type}_create`, { name: "Example" });
      const { typeHint, rawData } = saveObject.mock.calls[0]![0];
      const definition = CRM_OBJECT_TYPE_DEFINITIONS.find((entry) => entry.type === typeHint);
      const required = definition?.crudPolicy?.requiredFields;
      expect(required).toEqual(["name", "external_id", "external_source"]);
      for (const field of required!) expect(rawData).toHaveProperty(field);
      expect(Object.hasOwn(rawData, "external_workspace")).toBe(hasWorkspace);
    });
  }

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
    expect(structuredContent).toEqual({ id: SEVEN, name: "Ada" });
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

  it.each<[string, unknown]>([
    ...WRITES,
    ["crm_contact_search", { query: "" }],
  ])("%s stops at describeWorkspace when the workspace id cannot be encoded", async (tool, input) => {
    const crm = provider({ describeWorkspace: vi.fn(async () => ({ workspaceId: "ws-\ud800" })) });
    activate(crm);
    await expect(callTool(tool, input)).rejects.toThrow(
      new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(ONE, "the workspace id cannot be encoded")),
    );
    expect(crm.describeWorkspace).toHaveBeenCalledOnce();
    for (const member of CRM_FACADE_MEMBERS) expect(crm[member]).not.toHaveBeenCalled();
    expect(saveObject).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it("rejects an unencodable provider id even without describeWorkspace", async () => {
    const providerId = "provider-\ud800";
    const crm = provider({ describeWorkspace: undefined });
    resolveChosenProvider.mockReturnValue({ kind: "chosen", providerId });
    activate(crm, undefined, providerId);
    await expect(callTool("crm_contact_create", { name: "Ada" })).rejects.toThrow(
      new Error(CRM_PROVIDER_ERRORS.workspaceUnknown("unknown", "the provider id cannot be encoded")),
    );
    expect(crm.createContact).not.toHaveBeenCalled();
  });

  // red-first-pin: accepts a surrogate pair
  it("accepts a surrogate pair in the workspace id", async () => {
    const workspaceId = "ws-\ud83d\ude00";
    activate(provider({ describeWorkspace: vi.fn(async () => ({ workspaceId })) }));
    const { structuredContent } = await callTool("crm_contact_create", { name: "Ada" });
    expect(structuredContent).toEqual({ id: "crm:%40example%2Fcrm-provider-one:ws-%F0%9F%98%80:7", name: "Ada" });
    expect(saveObject.mock.calls[0]![0].rawData.external_workspace).toBe(workspaceId);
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
    expect(await crmFacade.contact.create({ name: "Ada" }, "instance-1")).toEqual({ id: SEVEN, name: "Ada" });
    expect(await crmFacade.contact.update({ id: SEVEN, patch: {} }, "instance-1")).toEqual({ id: SEVEN, name: "Ada" });
    expect(await crmFacade.account.create({ name: "Example Ltd" }, "instance-1")).toEqual({ id: SEVEN, name: "Example Ltd" });
    expect(await crmFacade.account.update({ id: SEVEN, patch: {} }, "instance-1")).toEqual({ id: SEVEN, name: "Example Ltd" });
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
    expect(queued).toMatchObject({ externalId: "7", providerId: ONE, workspaceId: "ws-1" });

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

  function oldBinding(implementation: unknown) {
    const crm = implementation as Record<string, (input?: unknown) => Promise<unknown>>;
    return {
      getActor: async () => null,
      enqueueJob,
      resolveCrmProvider: () => crm,
      resolveCrmProviderWithId: () => ({ providerId: ONE, crm }),
    };
  }
  const holder = globalThis as unknown as Record<symbol, ReturnType<typeof oldBinding>>;

  it("replaces the old binding and refuses an older caller's bare id write and read", async () => {
    const previous = provider();
    holder[slot] = oldBinding(previous);
    const current = provider();
    activate(current);

    async function writeTo() {
      const { resolveCrmProviderWithId } = holder[slot]!;
      if (!resolveCrmProviderWithId) throw new Error(CRM_PROVIDER_ERRORS.boundByOlderVersion);
      const { crm } = resolveCrmProviderWithId();
      await crm.describeWorkspace();
      return crm.updateContact({ id: "7", patch: { name: "Ada" } });
    }
    function resolveProvider() {
      return holder[slot]!.resolveCrmProvider();
    }

    await expect(writeTo()).rejects.toThrow(/restart/);
    expect(() => resolveProvider().getContact({ id: "7" })).toThrow(TypeError);
    expect(Reflect.ownKeys(holder[slot]!).sort()).toEqual(["enqueueJob", "getActor", "resolveCrmProviderForRecordIds"]);
    for (const crm of [previous, current]) {
      for (const member of Object.values(crm)) expect(member).not.toHaveBeenCalled();
    }
  });

  it("refuses reads and writes with the older binding", async () => {
    const crm = provider();
    holder[slot] = oldBinding(crm);
    for (const [tool, input] of WRITES) {
      await expect(callTool(tool, input)).rejects.toThrow(/nothing was written.*restart/);
    }
    await expect(callTool("crm_contact_search", { query: "" })).rejects.toThrow(/restart/);
    await expect(crmFacade.contact.create({ name: "Test" })).rejects.toThrow(/restart/);
    for (const member of Object.values(crm)) expect(member).not.toHaveBeenCalled();
    expect(saveObject).not.toHaveBeenCalled();
  });
});

describe("record ids through the registered tools", () => {
  const contact = { id: "7", accountId: "8", name: "Test", cinatraObjectId: "local", inLists: ["group"] };
  const account = { id: "8", name: "Group" };
  const list = { id: "9", name: "Group", slug: "group", objectType: "contact" };
  const members = { contactIds: ["7"], accountIds: ["8"] };
  const ids = (source: { providerId: string; workspaceId: string }) => ({
    contact: recordId(source, "7"),
    account: recordId(source, "8"),
    list: recordId(source, "9"),
  });
  const original = ids({ providerId: ONE, workspaceId: "ws-1" });
  const bare = { contact: "7", account: "8", list: "9" };
  const wrappedContact = { ...contact, id: original.contact, accountId: original.account };
  const wrappedAccount = { ...account, id: original.account };
  const wrappedList = { ...list, id: original.list };
  const email = "fixture@example.invalid";
  const cases: {
    tool: string;
    method: string;
    input: (values: typeof bare) => unknown;
    fields: (keyof typeof bare)[];
    result: unknown;
    answer: unknown;
  }[] = [
    { tool: "crm_contact_search", method: "searchContacts", input: () => ({ query: "" }),
      fields: [], result: [contact], answer: [wrappedContact] },
    { tool: "crm_contact_find_by_email", method: "findContactByEmail", input: () => ({ email }),
      fields: [], result: contact, answer: wrappedContact },
    { tool: "crm_contact_get", method: "getContact", input: (v) => ({ id: v.contact }),
      fields: ["contact"], result: contact, answer: wrappedContact },
    { tool: "crm_contact_create", method: "createContact", input: (v) => ({ name: "Test", accountId: v.account }),
      fields: ["account"], result: contact, answer: wrappedContact },
    { tool: "crm_contact_update", method: "updateContact", input: (v) => ({ id: v.contact, patch: { accountId: v.account } }),
      fields: ["contact", "account"], result: contact, answer: wrappedContact },
    { tool: "crm_account_search", method: "searchAccounts", input: () => ({ query: "" }),
      fields: [], result: [account], answer: [wrappedAccount] },
    { tool: "crm_account_get", method: "getAccount", input: (v) => ({ id: v.account }),
      fields: ["account"], result: account, answer: wrappedAccount },
    { tool: "crm_account_create", method: "createAccount", input: () => ({ name: "Group" }),
      fields: [], result: account, answer: wrappedAccount },
    { tool: "crm_account_update", method: "updateAccount", input: (v) => ({ id: v.account, patch: {} }),
      fields: ["account"], result: account, answer: wrappedAccount },
    { tool: "crm_list_search", method: "searchLists", input: () => ({ query: "" }),
      fields: [], result: [list], answer: [wrappedList] },
    { tool: "crm_list_create", method: "createList", input: () => ({ name: "Group", slug: "group", objectType: "contact" }),
      fields: [], result: list, answer: wrappedList },
    { tool: "crm_list_get", method: "getList", input: (v) => ({ id: v.list }),
      fields: ["list"], result: list, answer: wrappedList },
    { tool: "crm_list_members_get", method: "getListMembers", input: (v) => ({ listId: v.list, limit: 2 }),
      fields: ["list"], result: members, answer: { contactIds: [original.contact], accountIds: [original.account] } },
    { tool: "crm_list_member_add", method: "addListMember",
      input: (v) => ({ listId: v.list, objectId: v.contact, objectType: "contact" }),
      fields: ["list", "contact"], result: undefined, answer: { ok: true } },
    { tool: "crm_list_member_remove", method: "removeListMember",
      input: (v) => ({ listId: v.list, objectId: v.account, objectType: "account" }),
      fields: ["list", "account"], result: undefined, answer: { ok: true } },
  ];

  for (const { tool, method, input, fields, result, answer } of cases) {
    it(`${tool} uses provider numbers internally and returns tool ids`, async () => {
      const crm = provider({ [method]: vi.fn(async () => result) });
      activate(crm);
      expect((await callTool(tool, input(original))).structuredContent).toEqual(answer);
      expect(crm[method]).toHaveBeenCalledWith(input(bare));
      expect(resolveChosenProvider).toHaveBeenCalledOnce();
      expect(crm.describeWorkspace).toHaveBeenCalledOnce();
    });

    for (const field of fields) {
      it(`${tool} rejects a bare ${field} id before resolution`, async () => {
        const crm = provider();
        activate(crm);
        await expect(callTool(tool, input({ ...original, [field]: bare[field] }))).rejects.toThrow(
          "This is not an id from the CRM tools. Search for the record first.",
        );
        expect(resolveChosenProvider).not.toHaveBeenCalled();
        for (const member of Object.values(crm)) expect(member).not.toHaveBeenCalled();
      });

      it.each([
        { providerId: ONE, workspaceId: "ws-2" },
        { providerId: TWO, workspaceId: "ws-1" },
      ])(`${tool} rejects an old ${field} id after switching to $providerId $workspaceId`, async (source) => {
        const crm = provider({ describeWorkspace: vi.fn(async () => ({ workspaceId: source.workspaceId })) });
        activate(crm, crm);
        resolveChosenProvider.mockReturnValue({ kind: "chosen", providerId: source.providerId });
        const values = { ...ids(source), [field]: original[field] };
        await expect(callTool(tool, input(values))).rejects.toThrow(
          new Error("This record belongs to another CRM or workspace than the one connected now."),
        );
        expect(crm.describeWorkspace).toHaveBeenCalledOnce();
        for (const member of CRM_FACADE_MEMBERS) expect(crm[member]).not.toHaveBeenCalled();
        expect(saveObject).not.toHaveBeenCalled();
        expect(enqueueJob).not.toHaveBeenCalled();
      });
    }
  }

  for (const { tool, method, input } of cases.filter(({ method }) =>
    ["createContact", "updateContact", "createAccount", "updateAccount"].includes(method))) {
    it(`${tool} neither saves nor queues a record with an unusable id`, async () => {
      activate(provider({ [method]: vi.fn(async () => ({ id: " ", name: "Test" })) }));
      await expect(callTool(tool, input(original))).rejects.toThrow("The CRM returned an unusable record id.");
      expect(saveObject).not.toHaveBeenCalled();
      expect(enqueueJob).not.toHaveBeenCalled();
    });

    if (method === "createContact" || method === "updateContact") {
      it.each([false, true])(`${tool} stores the contact before rejecting a malformed accountId (save fails: %s)`, async (fails) => {
        activate(provider({ [method]: vi.fn(async () => ({ ...contact, id: "42", accountId: 8 })) }));
        if (fails) saveObject.mockRejectedValueOnce(new Error("database not reachable"));

        await expect(callTool(tool, input(original))).rejects.toThrow("The CRM returned an unusable record id.");
        expect(saveObject).toHaveBeenCalledOnce();
        expect(saveObject.mock.calls[0]![0].rawData).toMatchObject({
          external_id: "42", external_source: ONE, external_workspace: "ws-1",
        });
        expect(enqueueJob).toHaveBeenCalledTimes(fails ? 1 : 0);
        if (fails) {
          expect(enqueueJob.mock.calls[0]![1]).toMatchObject({
            externalId: "42", providerId: ONE, workspaceId: "ws-1",
          });
        }
      });
    }
  }

  it("does not assume the connected workspace for an id without one", async () => {
    const crm = provider();
    activate(crm);
    const id = recordId({ providerId: ONE, workspaceId: null }, "7");
    await expect(callTool("crm_contact_get", { id })).rejects.toThrow(
      new Error("This record belongs to another CRM or workspace than the one connected now."),
    );
    expect(crm.describeWorkspace).toHaveBeenCalledOnce();
    for (const member of CRM_FACADE_MEMBERS) expect(crm[member]).not.toHaveBeenCalled();
  });

  it.each([null, undefined, "", "  "])("preserves an empty account reference %j", async (accountId) => {
    const crm = provider({ createContact: vi.fn(async () => ({ ...contact, accountId })) });
    activate(crm);
    const input = { name: "Test", accountId };
    expect((await callTool("crm_contact_create", input)).structuredContent).toStrictEqual({ ...wrappedContact, accountId });
    expect(crm.createContact).toHaveBeenCalledWith(input);
  });

  it("preserves missing records", async () => {
    activate();
    for (const { tool, input } of cases.filter(({ method }) =>
      ["getContact", "getAccount", "getList", "findContactByEmail"].includes(method))) {
      expect((await callTool(tool, input(original))).structuredContent).toBeNull();
    }
  });

  it("returns both ids through the contact finder", async () => {
    activate(provider({ findContactByEmail: vi.fn(async () => contact) }));
    const data = new FormData();
    data.set("email", email);
    expect(await findContactByEmailAction(data)).toMatchObject({
      status: "found", contactId: original.contact, accountId: original.account,
    });
  });
});
