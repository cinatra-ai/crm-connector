// A new contact whose reviewed item names its company without the CRM ID of it (cinatra#7949).
// The tests go through register(ctx) and the registered tool with made-up providers.
// Every expected text and ID is written out here and not taken from the connector.

import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _resetObjectsProviderForTests, setCrmRequestActorResolver, setObjectsProvider, type ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

vi.mock("server-only", () => ({}));

import { _resetCrmDepsForTests, CRM_FACADE_MEMBERS } from "../deps";
import { registerCrmConnectorPrimitives } from "../mcp/module";
import { register } from "../register";

const ONE = "@example/crm-provider-one";
const TWO = "@example/crm-provider-two";
/** The ID of a record of the first provider as the tools give it. */
const tool = (number: string, workspace = "ws-1") => `crm:%40example%2Fcrm-provider-one:${workspace}:${number}`;

/** Every member that changes the CRM. */
const WRITING = ["createContact", "updateContact", "createAccount", "updateAccount", "createList", "addListMember", "removeListMember"];
type Provider = Record<string, ReturnType<typeof vi.fn>>;

/** The company of the item, as the CRM holds it. */
const one = { id: "8", name: "Example", domainName: "example.org" as string | null };
/** A CRM that gives these companies for any search. The contact it creates has the ID 7 and a name of its own. */
const holding = (...found: unknown[]) => answering(async () => found);
function answering(searchAccounts: () => Promise<unknown>, more: object = {}): Provider {
  return {
    ...Object.fromEntries(CRM_FACADE_MEMBERS.map((member) => [member, vi.fn(async () => null)])),
    createContact: vi.fn(async () => ({ id: "7", name: "Created" })),
    describeWorkspace: vi.fn(async () => ({ workspaceId: "ws-1" })),
    searchAccounts: vi.fn(searchAccounts),
    ...more,
  } as Provider;
}

const resolveChosenProvider = vi.fn();
const objects = { saveObject: vi.fn(), registerObjectType: vi.fn(), registerSyncAdapter: vi.fn(), addGraphitiEpisodeForObject: vi.fn() };
function activate(chosen: unknown, other: unknown = holding(one)) {
  const providers: Record<string, { packageName: string; impl: unknown }[]> = {
    "crm-provider": [{ packageName: ONE, impl: chosen }, { packageName: TWO, impl: other }],
    "@cinatra-ai/host:objects-integration": [{ packageName: "host", impl: { getObjectsProvider: () => objects } }],
  };
  register({
    capabilities: {
      registerProvider: (capability: string, entry: { packageName: string; impl: unknown }) => { providers[capability] = [entry]; },
      resolveProviders: (capability: string) => providers[capability] ?? [],
      resolveChosenProvider,
    },
    authSession: { getActor: async () => ({ userId: "user-7", organizationId: "org-1", orgRole: "member" }) },
    jobs: { enqueue: vi.fn() },
  } as unknown as ExtensionHostContext);
}

type Tool = { schema: { parse(input: unknown): unknown }; handler: (raw: unknown) => Promise<{ structuredContent: unknown }> };
const tools = new Map<string, Tool>();
registerCrmConnectorPrimitives({
  registerTool: (name: string, config: { inputSchema: Tool["schema"] }, handler: Tool["handler"]) =>
    tools.set(name, { schema: config.inputSchema, handler }),
} as never);
async function callTool(name: string, input: unknown) {
  const { schema, handler } = tools.get(name)!;
  return handler(schema.parse(input));
}
const recordJson = (fields: object) => JSON.stringify({ cinatraCrmRecord: 1, kind: "contact", fullName: "Ada", ...fields });
/** The write of a reviewed contact whose item names this company. */
const create = (companyName: string, companyDomain: string, more: object = {}) =>
  callTool("crm_contact_create", { artifactId: "item", representationRevisionId: "revision", recordJson: recordJson({ companyName, companyDomain, ...more }) });

/** Exactly these writes reached the CRM: each member that changes it, with the inputs of its calls. */
function expectWrites(crm: Provider, writes: Record<string, unknown[]>) {
  for (const member of WRITING) expect(crm[member]!.mock.calls, member).toStrictEqual((writes[member] ?? []).map((input) => [input]));
}
/** The contact is written once, into company 8, and the tool gives the contact of the CRM back. */
async function expectWritten(crm: Provider, made: ReturnType<typeof create>) {
  expect((await made).structuredContent).toStrictEqual({ id: "crm:%40example%2Fcrm-provider-one:ws-1:7", name: "Created" });
  expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }] });
}

const NO_ADDRESS = "The company of this contact has no valid web address, so nothing was written.";
const NO_LOOKUP = "The company of this contact could not be looked up in the CRM, so nothing was written.";
const TOO_MANY = "The company of this contact has a name that too many companies in the CRM share, so nothing was written.";
const ABSENT = "The company of this contact is not in the CRM, so nothing was written.";
const SEVERAL = "The company of this contact has a web address that several companies in the CRM share, so nothing was written.";
const OTHER_NAME = "The company of this contact has another name in the CRM, so nothing was written.";
const HALF = "The item names a company but holds no CRM ID (companyCrmId) of it, so nothing was written.";
const OTHER_CRM = "This record belongs to another CRM or workspace than the one connected now.";

/**
 * The call ends in a plain error with exactly this text, which holds nothing besides: no cause and no other own field, shown or not.
 * Nothing is printed. Gives everything the error holds, its stack included.
 */
async function refusal(call: () => Promise<unknown>, message: string) {
  const logs = [
    vi.spyOn(process.stderr, "write"), vi.spyOn(process.stdout, "write"), vi.spyOn(process, "emitWarning"),
    ...(["error", "warn", "log", "info", "debug", "dir", "trace"] as const).map((level) => vi.spyOn(console, level)),
  ];
  const ended = await call().then((answer) => ({ answer }), (error: unknown) => ({ error }));
  const printed = logs.flatMap((log) => log.mock.calls);
  logs.forEach((log) => log.mockRestore());
  expect(ended).not.toHaveProperty("answer");
  const { error } = ended as { error: Error };
  expect(error.message).toBe(message);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(new Set(Reflect.ownKeys(error))).toStrictEqual(new Set(["stack", "message"]));
  expect(printed).toStrictEqual([]);
  return inspect(error, { showHidden: true, depth: Infinity, maxStringLength: null }).toLowerCase();
}

beforeEach(() => {
  resolveChosenProvider.mockReset().mockReturnValue({ kind: "chosen", providerId: ONE });
  _resetCrmDepsForTests();
  setCrmRequestActorResolver({ getActor: () => ({ orgId: "org-1", userId: "user-7" }) as never });
  _resetObjectsProviderForTests();
  setObjectsProvider(objects);
});

describe("the company of a new contact", () => {
  it("is the one company with this name and this web address", async () => {
    const crm = holding(
      { id: "1", name: "Example", domainName: "example.com" },
      { id: "2", name: "Example Labs", domainName: "labs.example.org" },
      { id: "3", name: "Example", domainName: null },
      one,
      { id: "4", name: "Example", domainName: "example.net" },
    );
    activate(crm);
    await expectWritten(crm, create("Example", "example.org"));
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Example", limit: 200 }]]);
  });

  it("gets the contact with every reviewed field and no other one", async () => {
    // The company holds every field of the contract, as a real provider gives them.
    const crm = holding({ ...one, name: "Example Labs", cinatraObjectId: undefined, inLists: [], apolloOrganizationId: null });
    activate(crm);
    await create("Example Labs", "example.org", {
      fullName: " Ada ", email: "Ada@People.example", jobTitle: "Engineer", linkedinUrl: "https://social.example/ada",
      accountId: tool("5"), twitterHandle: "x", inLists: ["x"],
    });
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Example Labs", limit: 200 }]]);
    expectWrites(crm, { createContact: [{ name: "Ada", email: "Ada@People.example", title: "Engineer", linkedinUrl: "https://social.example/ada", accountId: "8" }] });
  });

  it("is looked up again for the next contact", async () => {
    const crm = answering(vi.fn().mockResolvedValueOnce([one]).mockResolvedValueOnce([{ ...one, id: "9" }]));
    activate(crm);
    await create("Example", "example.org");
    await create("Example", "example.org");
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }, { name: "Ada", accountId: "9" }] });
  });

  it.each([null, "", " "])("is looked up when the item holds the blank CRM ID %j of it", async (companyCrmId) => {
    const crm = holding(one);
    activate(crm);
    await expectWritten(crm, create("Example", "example.org", { companyCrmId }));
  });

  it("is found in a CRM that names no workspace", async () => {
    const crm = answering(async () => [one], { describeWorkspace: undefined });
    activate(crm);
    expect((await create("Example", "example.org")).structuredContent).toStrictEqual({ id: "crm:%40example%2Fcrm-provider-one::7", name: "Created" });
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }] });
  });

  it("is searched with a method of the provider", async () => {
    const crm = answering(async () => []);
    crm.searchAccounts = vi.fn(async function (this: unknown) { return this === crm ? [one] : []; });
    activate(crm);
    await expectWritten(crm, create("Example", "example.org"));
  });
});

describe("the web address of a company", () => {
  const LABEL = "a".repeat(63);
  it.each([
    ["example.org", "https://example.org"], ["example.org", "https://example.org/"], ["example.org", "http://example.org"], ["example.org/", "example.org"],
    ["example.org", "www.example.org"], ["https://www.example.org/", "example.org"], ["example.org", "HTTPS://WWW.EXAMPLE.ORG"], ["Example.Org", "example.org"],
    ["3m.example", "3M.example"], ["a-b.example", "a-b.example"], ["a--b.example", "a--b.example"], ["1.2.example", "1.2.example"], ["www.org", "https://www.org"],
    ["a.shop.info.example.co.uk", "https://A.SHOP.INFO.EXAMPLE.CO.UK/"],
    ["xn--mnchen-3ya.example", "XN--MNCHEN-3YA.example"], [`${LABEL}.${LABEL}`, `https://${LABEL}.${LABEL}`],
  ])("is read alike: %s and %s", async (first, second) => {
    // The item and the CRM may hold either form.
    for (const [reviewed, held] of [[first, second], [second, first]]) {
      const crm = holding({ ...one, domainName: held });
      activate(crm);
      await expectWritten(crm, create("Example", reviewed!));
    }
  });

  it.each([
    ["example.org", "example.com"], ["shop.example.org", "example.org"], ["www.www.example.org", "example.org"], ["www2.example.org", "example.org"], ["example.org", "example.org.example"],
    ["example.org", "myexample.org"], ["example.org", "my-example.org"], ["example.org", "example-org.example"],
  ])("is another one: %s and %s", async (first, second) => {
    for (const [reviewed, held] of [[first, second], [second, first]]) {
      const crm = holding({ ...one, domainName: held });
      activate(crm);
      await refusal(() => create("Example", reviewed!), ABSENT);
      expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
      expectWrites(crm, {});
    }
  });

  // An address with a password is put together here, so that none is in the file.
  const WITH_PASSWORD = ["https://ada", "word@example.org"].join(":");
  // Behind an address stand the readable ones, besides example.org, that a wrong reading of it could give.
  const NOT_READ: [string, string, string[]?][] = [
    ["a path", "example.org/about"], ["a path behind a scheme", "https://example.org/about"], ["a path with a colon", "example.org/path:word"],
    ["a path with a colon behind a scheme", "https://example.org/path:word"], ["two slashes at the end", "example.org//"],
    ["a port", "example.org:443"], ["a port behind a scheme", "https://example.org:443/"], ["a port that is too high", "example.org:65536"],
    ["a colon without a port", "example.org:"], ["a query", "example.org?a=b"], ["a query behind the slash", "https://example.org/?a=b"], ["a fragment", "example.org#a"],
    ["a user name", "https://ada@example.org"], ["a user name and a password", WITH_PASSWORD], ["an email address", "ada@example.org"],
    ["an email address with a host before it", "example.org?ada@people.example", ["people.example"]], ["a wide @", "ada＠example.org"],
    ["the scheme twice", "https://https://example.org"], ["another scheme", "ftp://example.org"], ["a script", "javascript://example.org"], ["a scheme without slashes", "https:example.org"],
    ["a scheme with one slash", "https:/example.org"], ["a scheme with three slashes", "https:///example.org"], ["no scheme before the slashes", "//example.org"], ["a scheme alone", "https://"],
    ["a tab inside", "exam\tple.org", ["ple.org"]], ["a tab in the scheme", "ht\ttps://example.org"], ["a line break inside", "example.org\nother.org", ["other.org", "example.orgother.org"]], ["a space inside", "exam ple.org", ["ple.org"]],
    ["two addresses", "https://example.org/ https://other.example/", ["other.example"]], ["a comma", "example.org,other.example", ["other.example", "example.orgother.example"]], ["a control sign", "example.org\u0000"], ["a space without width", "example\u200b.org"],
    ["a backslash", "https:\\\\example.org"], ["a percent sign", "example%2eorg"], ["an underscore", "exam_ple.org", ["ple.org", "exam-ple.org"]],
    ["a dot at the end", "example.org."], ["a dot at the start", ".example.org"], ["two dots", "example..org"], ["a hyphen at the start", "-example.org"], ["a hyphen at the end of a part", "example-.org"],
    ["one word", "example"], ["a placeholder", "n/a"], ["a placeholder with a dot", "n.a"], ["a number", "123"], ["a version", "1.2.3"], ["an IP address in brackets", "[::1]"], ["an end with a digit", "example.o1"],
    ["an end with one letter", "example.o"], ["another script", "münchen.example", ["munchen.example", "muenchen.example", "mnchen.example", "nchen.example", "xn--mnchen-3ya.example"]], ["an end in another script", "example.рф"], ["an encoded end", "example.xn--p1ai", ["example.xn"]], ["a wide dot", "example。org"],
    ["a letter that only looks like k", "\u212aelvin.example", ["kelvin.example", "elvin.example"]], ["a letter that is an s in capitals", "\u017fhop.example", ["shop.example", "hop.example"]], ["a wide letter", "\uff45xample.org", ["xample.org"]],
    ["a part that is too long", `${"a".repeat(64)}.org`, [`${LABEL}.org`]], ["an end that is too long", `example.${"a".repeat(64)}`, [`example.${LABEL}`]],
  ];
  it.each(NOT_READ)("is not read with %s: the contact is refused before the CRM is asked", async (_what, address) => {
    const crm = holding({ ...one, domainName: address });
    activate(crm);
    await refusal(() => create("Example", address), NO_ADDRESS);
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectWrites(crm, {});
  });

  it.each([...NOT_READ, ["nothing in it", ""], ["null", null], ["a space before it", " example.org"], ["a tab after it", "example.org\t"]] as [string, string | null, string[]?][])(
    "is not read with %s: such a company of the CRM is passed over", async (_what, address, others = []) => {
      for (const reviewed of ["example.org", ...others]) {
        const alone = holding({ ...one, domainName: address });
        activate(alone);
        await refusal(() => create("Example", reviewed), ABSENT);
        expect(alone.searchAccounts).toHaveBeenCalledTimes(1);
        expectWrites(alone, {});
        const beside = holding({ ...one, id: "9", domainName: address }, { ...one, domainName: reviewed }, { ...one, id: "10", domainName: address });
        activate(beside);
        await expectWritten(beside, create("Example", reviewed));
      }
    });

  it("is read without the white space around it in the item, as every text of an item", async () => {
    const crm = holding(one);
    activate(crm);
    await expectWritten(crm, create("Example", " example.org\t"));
  });
});

describe("the name of a company", () => {
  // Between their ends names are compared as they are written, so no rule about letters can make two companies one.
  it.each([
    ["I", "ı"], ["Example", "EXAMPLE"], ["Straße", "Strasse"], ["Café", "Cafe\u0301"], ["Example Labs", "Example  Labs"], ["Example", "Exam\u00adple"],
    ["Example", "Example Labs"], ["Example Ltd", "Example."],
  ])("is another one: %s and %s", async (first, second) => {
    for (const [reviewed, held] of [[first, second], [second, first]]) {
      const crm = holding({ ...one, name: held }, { ...one, id: "9", name: reviewed, domainName: "other.example" });
      activate(crm);
      await refusal(() => create(reviewed!, "example.org"), OTHER_NAME);
      expectWrites(crm, {});
    }
  });

  it.each([null, undefined, "", " "])("is another one when the CRM holds the name %j", async (name) => {
    const crm = holding({ ...one, name });
    activate(crm);
    await refusal(() => create("Example", "example.org"), OTHER_NAME);
    expectWrites(crm, {});
  });

  it.each([["Example", "Example\t"], ["Example\n", "Example"], ["\tExample ", " \r\nExample\u00a0"]])("is the same without the white space around it: %j and %j", async (reviewed, held) => {
    const crm = holding({ ...one, name: held });
    activate(crm);
    await expectWritten(crm, create(reviewed, "example.org"));
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Example", limit: 200 }]]);
  });
});

describe("a lookup in doubt", () => {
  const others = (length: number) => Array.from({ length }, (_, i) => ({ id: `x${i}`, name: "Example", domainName: `x${i}.example` }));
  it.each<[string, object[], string]>([
    ["finds no company", [], ABSENT],
    ["finds two companies at the address", [one, { ...one, id: "9" }], SEVERAL],
    ["finds three companies at the address", [one, { ...one, id: "9" }, { ...one, id: "10" }], SEVERAL],
    ["finds the company twice under one ID", [one, one], SEVERAL],
    ["finds two companies at the address in two forms", [one, { ...one, id: "9", domainName: "https://www.example.org/" }], SEVERAL],
    ["finds a second company with another name at the address", [{ ...one, id: "9", name: "Example Labs" }, one], SEVERAL],
    ["finds a second company without a name at the address", [one, { ...one, id: "9", name: undefined }], SEVERAL],
    ["gets as many companies as it asked for", [one, ...others(199)], TOO_MANY],
    ["gets more companies than it asked for", [one, ...others(200)], TOO_MANY],
  ])("writes nothing when it %s", async (_what, found, message) => {
    const crm = holding(...found);
    activate(crm);
    await refusal(() => create("Example", "example.org"), message);
    // One question only: a second one with other words would be a choice.
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expectWrites(crm, {});
  });

  it.each<[string, object, string]>([
    ["another name", { name: "Other" }, SEVERAL],
    ["no name", { name: undefined }, SEVERAL],
    ["another web address", { domainName: "other.example" }, NO_LOOKUP],
    ["a web address that is not read", { domainName: "example.org/about" }, NO_LOOKUP],
    ["no web address", { domainName: null }, NO_LOOKUP],
    ["another name and another web address", { name: "Other", domainName: "other.example" }, NO_LOOKUP],
    ["no name and no web address", { name: null, domainName: null }, NO_LOOKUP],
  ])("writes nothing when the ID of the company also stands at a company with %s", async (_what, other, message) => {
    const [far, second] = [{ id: "9", name: "Example", domainName: "far.example" }, { ...one, ...other }];
    for (const found of [[one, second], [second, one], [one, far, second], [second, far, one], [far, second, one, far]]) {
      const crm = holding(...found);
      activate(crm);
      await refusal(() => create("Example", "example.org"), message);
      expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
      expectWrites(crm, {});
    }
  });

  it("writes nothing when the reviewed name and address stand at two companies of one ID", async () => {
    for (const found of [[{ ...one, name: "Other" }, { ...one, domainName: "other.example" }], [{ ...one, domainName: "other.example" }, { ...one, name: "Other" }]]) {
      const crm = holding(...found);
      activate(crm);
      await refusal(() => create("Example", "example.org"), NO_LOOKUP);
      expectWrites(crm, {});
    }
  });

  it("goes to the company although two others share an ID", async () => {
    const crm = holding({ id: "9", name: "Example", domainName: "far.example" }, one, { id: "9", name: "Other", domainName: "other.example" });
    activate(crm);
    await expectWritten(crm, create("Example", "example.org"));
  });

  it("goes to the one company in the longest answer that is not cut off", async () => {
    const crm = holding(...others(198), one);
    activate(crm);
    await expectWritten(crm, create("Example", "example.org"));
  });

  /** The company with one field that its class computes: the field is not on the object itself. */
  const computed = (field: "id" | "domainName") => {
    const { [field]: value, ...fields } = { ...one, id: "9" };
    return Object.assign(Object.create({ get [field]() { return value; } }) as object, fields);
  };
  const broken = (field: string) => Object.defineProperty({ ...one }, field, { enumerable: true, get: () => { throw new Error("secret"); } });
  const { domainName: _none, ...withoutAddress } = one;
  const sparse = [one, one];
  delete sparse[0];
  it.each<[string, unknown]>([
    ["nothing", undefined], ["null", null], ["a number", 1], ["a text", "Example"], ["one company alone", one],
    ["a list in an object", { items: [one] }], ["an object with a length", { length: 1, 0: one }], ["a set", new Set([one])], ["a list with a gap", sparse], ["a list in a list", [[one]]],
    ...[null, undefined, "Example", 7].map((row): [string, unknown] => [`a list with ${JSON.stringify(row)} in it`, [one, row]]),
    ...["", " ", 9, null, undefined, "\ud800"].map((id): [string, unknown] => [`a list with a company of the ID ${JSON.stringify(id)}`, [one, { ...one, id, domainName: "other.example" }]]),
    ...["name", "domainName"].flatMap((field) => [7, true, {}, ["Example"]].map((value): [string, unknown] =>
      [`a list with a company of the ${field} ${JSON.stringify(value)}`, [one, { ...one, id: "9", domainName: "other.example", [field]: value }]])),
    ["a list with a company without a web address field", [one, { ...withoutAddress, id: "9" }]], ["a list with a company of an undefined web address", [one, { ...one, id: "9", domainName: undefined }]],
    ["a list with a second company whose class computes the address", [one, computed("domainName")]], ["a list with one company whose class computes the address", [computed("domainName")]],
    ...["id", "name", "domainName"].map((field): [string, unknown] => [`a list with a company whose ${field} cannot be read`, [broken(field)]]),
  ])("writes nothing when the CRM answers with %s", async (_what, answer) => {
    const crm = answering(async () => answer);
    activate(crm);
    expect(await refusal(() => create("Example", "example.org"), NO_LOOKUP)).not.toContain("secret");
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expectWrites(crm, {});
  });

  const secret = () => Object.assign(new Error("secret"), { code: "SECRET" });
  it("writes nothing when the search fails, and does not repeat it", async () => {
    const crm = answering(async () => { throw secret(); });
    activate(crm);
    expect(await refusal(() => create("Example", "example.org"), NO_LOOKUP)).not.toContain("secret");
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expectWrites(crm, {});
  });

  it("writes nothing when no CRM is chosen", async () => {
    resolveChosenProvider.mockReturnValue({ kind: "none" });
    const crm = holding(one);
    activate(crm);
    await refusal(() => create("Example", "example.org"), NO_LOOKUP);
    expect(resolveChosenProvider).toHaveBeenCalledTimes(1);
    expectWrites(crm, {});
  });
});

describe("between the lookup and the write", () => {
  // The write connects again. It takes the company from no other CRM than the one that was asked.
  it("nothing is written when another CRM is chosen", async () => {
    resolveChosenProvider.mockReturnValueOnce({ kind: "chosen", providerId: ONE }).mockReturnValue({ kind: "chosen", providerId: TWO });
    const [asked, other] = [holding(one), holding(one)];
    activate(asked, other);
    await refusal(() => create("Example", "example.org"), OTHER_CRM);
    expect(asked.searchAccounts).toHaveBeenCalledTimes(1);
    expect(other.searchAccounts).not.toHaveBeenCalled();
    expectWrites(asked, {});
    expectWrites(other, {});
  });

  it("nothing is written when the CRM is connected to another workspace", async () => {
    const describeWorkspace = vi.fn().mockResolvedValueOnce({ workspaceId: "ws-1" }).mockResolvedValue({ workspaceId: "ws-2" });
    const crm = answering(async () => [one], { describeWorkspace });
    activate(crm);
    await refusal(() => create("Example", "example.org"), OTHER_CRM);
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expectWrites(crm, {});
  });

  it("nothing is written when no CRM is there any more", async () => {
    resolveChosenProvider.mockReturnValueOnce({ kind: "chosen", providerId: ONE }).mockReturnValue({ kind: "none" });
    const crm = holding(one);
    activate(crm);
    await refusal(() => create("Example", "example.org"),
      "[crm-connector] no CRM provider is installed. An administrator must install and activate a CRM provider extension.");
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expectWrites(crm, {});
  });

  it("a failed write is told as it is, and is not tried again", async () => {
    const crm = answering(async () => [one], { createContact: vi.fn(async () => { throw new Error("the write failed"); }) });
    activate(crm);
    await refusal(() => create("Example", "example.org"), "the write failed");
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }] });
  });
});

describe("no lookup", () => {
  it.each<[string, object, string]>([
    ["the item holds no web address of the company", { companyDomain: " " }, HALF],
    ["the item holds no name of the company", { companyName: null }, HALF],
    ["the CRM ID of the company is no ID of the tools", { companyCrmId: "5" }, "This is not an id from the CRM tools. Search for the record first."],
    ["the CRM ID of the company is from another workspace", { companyCrmId: tool("5", "ws-2") }, OTHER_CRM],
    ["the CRM ID of the company is not text", { companyCrmId: 5 }, "The item's companyCrmId is not text, so nothing was written."],
    ["the contact is in the CRM already", { crmId: tool("6") }, "The item holds the CRM ID (crmId) of a contact that is already in the CRM, so it cannot be created, so nothing was written."],
    ["the contact has no name", { fullName: " " }, "The item has no name for the contact, so nothing was written."],
  ])("and no write when %s", async (_what, more, message) => {
    const crm = holding(one);
    activate(crm);
    await refusal(() => create("Example", "example.org", more), message);
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectWrites(crm, {});
  });

  it("and no write when an argument stands beside the item, or a field of the contact cannot be used", async () => {
    const crm = holding(one);
    activate(crm);
    const named = { companyName: "Example", companyDomain: "example.org" };
    await refusal(() => callTool("crm_contact_create", { recordJson: recordJson(named), title: "CEO" }),
      "recordJson cannot be combined with other write fields, so nothing was written.");
    await expect(create("Example", "example.org", { email: "no address" })).rejects.toMatchObject({ issues: [{ path: ["email"] }] });
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectWrites(crm, {});
  });

  it("when the item holds the CRM ID of the company or names none, and for a direct call", async () => {
    const crm = holding(one);
    activate(crm);
    await create("Example", "example.org", { companyCrmId: tool("5") });
    await create(" ", "");
    await callTool("crm_contact_create", { name: "Grace", company: { name: "Example", domainName: "example.org" } });
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "5" }, { name: "Ada" }, { name: "Grace" }] });
  });

  it("for a change of a contact", async () => {
    const crm = holding(one);
    crm.updateContact!.mockResolvedValue({ id: "6", name: "Changed" });
    activate(crm);
    const named = { crmId: tool("6"), companyName: "Example", companyDomain: "example.org" };
    await callTool("crm_contact_update", { recordJson: recordJson(named) });
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectWrites(crm, { updateContact: [{ id: "6", patch: { name: "Ada" } }] });
  });
});

// Each value of the item and of the CRM has a word of its own here.
it("no refusal holds a value of the item or of the CRM", async () => {
  const HOST = "secrethost.example";
  const held = { id: "secretid", name: "secretname", domainName: HOST };
  const cases: [string, string, unknown[], string][] = [
    ["secretname", `https://${HOST}/secretpath?secretquery`, [held], NO_ADDRESS],
    ["secretname", HOST, [], ABSENT],
    ["secretname", HOST, [{ ...held, domainName: "secretother.example" }], ABSENT],
    ["secretname", HOST, [held, { ...held, id: "secretsecond" }], SEVERAL],
    ["secretname", HOST, [{ ...held, name: "secretheld" }], OTHER_NAME],
    ["secretname", HOST, Array.from({ length: 200 }, () => held), TOO_MANY],
    ["secretname", HOST, [{ ...held, id: "secretid\ud800" }], NO_LOOKUP],
    ["secretname", HOST, [{ ...held, name: ["secretheld"] }], NO_LOOKUP],
    ["secretname", "", [held], HALF],
    ["", HOST, [held], HALF],
  ];
  for (const [name, address, found, message] of cases) {
    const crm = holding(...found);
    crm.describeWorkspace!.mockResolvedValue({ workspaceId: "secretspace" });
    activate(crm);
    const whole = await refusal(() => create(name, address, { fullName: "secretperson", email: "secretmail@secretpost.example" }), message);
    expect(whole).not.toContain("secret");
    expectWrites(crm, {});
  }
});
