// The id of every contact and company names the CRM that accepted it: the
// provider the host had chosen and that provider's own workspace id. The
// connector saves no entry of the record itself (cinatra#6464). These tests go
// through register(ctx) and the registered tools with made-up providers.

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

/** Every member that changes the CRM. A call of one is an entry "write" in `order`. */
const WRITING = ["createContact", "updateContact", "createAccount", "updateAccount", "createList", "addListMember", "removeListMember"];

function provider(overrides: Record<string, unknown> = {}) {
  const write = (record: Record<string, unknown> | null) =>
    vi.fn(async () => {
      order.push("write");
      return record;
    });
  return {
    ...Object.fromEntries(CRM_FACADE_MEMBERS.map((member) => [member, WRITING.includes(member) ? write(null) : vi.fn(async () => null)])),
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

type Tool = { schema: { parse(input: unknown): unknown }; handler: (raw: unknown) => Promise<{ structuredContent: unknown }> };
const tools = new Map<string, Tool>();
registerCrmConnectorPrimitives({
  registerTool: (name: string, config: { inputSchema: Tool["schema"] }, handler: Tool["handler"]) =>
    tools.set(name, { schema: config.inputSchema, handler }),
} as never);
/** A call as the host makes it: the registered schema reads the arguments first, and the tool gets what it gives. */
const callTool = async (name: string, input: unknown) => {
  const { schema, handler } = tools.get(name)!;
  return handler(schema.parse(input));
};

const SEVEN = "crm:%40example%2Fcrm-provider-one:ws-1:7";
/** The whole answer of a tool that gives the made-up contact, for a reader and for a program. */
const ADA = { content: [{ type: "text", text: JSON.stringify({ id: SEVEN, name: "Ada" }) }], structuredContent: { id: SEVEN, name: "Ada" } };
const EIGHT = "crm:%40example%2Fcrm-provider-one:ws-1:8";
const NINE = "crm:%40example%2Fcrm-provider-one:ws-1:9";
/** What a person reads when the CRM does not name its workspace, written out here and not taken from the connector. */
const NO_WORKSPACE = (reason: string) =>
  '[crm-connector] nothing was written: the CRM provider "@example/crm-provider-one" did not say which workspace it is connected to ' +
  `(${reason}). Try again. If it fails again, an administrator must check the connection of that provider.`;
/** Each record write: the tool, its input, the answer, and the one write that reaches the provider. */
const WRITES: [string, unknown, unknown, Record<string, unknown[]>][] = [
  // The CRM gives another name back than it got, and no address, so the answer is seen to come from the CRM.
  ["crm_contact_create", { name: "Sent" }, { id: SEVEN, name: "Ada" }, { createContact: [{ name: "Sent" }] }],
  ["crm_contact_update", { id: SEVEN, patch: { name: "Sent" } }, { id: SEVEN, name: "Ada" }, { updateContact: [{ id: "7", patch: { name: "Sent" } }] }],
  ["crm_account_create", { name: "Sent", domainName: "sent.example" }, { id: SEVEN, name: "Example Ltd" }, { createAccount: [{ name: "Sent", domainName: "sent.example" }] }],
  ["crm_account_update", { id: SEVEN, patch: { name: "Sent", domainName: "sent.example" } }, { id: SEVEN, name: "Example Ltd" }, { updateAccount: [{ id: "7", patch: { name: "Sent", domainName: "sent.example" } }] }],
];

const objects = {
  saveObject,
  registerObjectType: vi.fn(),
  registerSyncAdapter: vi.fn(),
  addGraphitiEpisodeForObject: vi.fn(),
};

type Entry = { packageName: string; impl: unknown };

/** Exactly these writes reached this provider: each member that changes the CRM, with the inputs of its calls. */
function expectWrites(crm: Record<string, unknown>, writes: Record<string, unknown[]>) {
  for (const member of WRITING) {
    expect((crm[member] as ReturnType<typeof vi.fn>).mock.calls, member).toStrictEqual((writes[member] ?? []).map((input) => [input]));
  }
}

/** No write reached this provider. `order` also holds the writes of a provider whose member cannot be read again. */
function expectNoWrite(crm?: Record<string, unknown>) {
  expect(order).not.toContain("write");
  if (crm) expectWrites(crm, {});
}

/** Everything an error holds, in small letters: its text, its stack, a cause and every own field, shown or not, at any depth. */
const whole = (error: unknown) =>
  inspect(error, { showHidden: true, depth: Infinity, getters: true, maxArrayLength: null, maxStringLength: null }).toLowerCase();

/** Everywhere a program may print to. */
const watchLogs = () => [
  vi.spyOn(process.stderr, "write"), vi.spyOn(process.stdout, "write"),
  vi.spyOn(process, "emitWarning"), ...(["error", "warn", "log", "info", "debug", "dir", "trace"] as const).map((level) => vi.spyOn(console, level)),
];

/** Nothing is printed while this runs. */
async function expectNoLog(work: () => Promise<unknown>) {
  const logs = watchLogs();
  try {
    await work();
    expect(logs.flatMap((log) => log.mock.calls)).toStrictEqual([]);
  } finally {
    logs.forEach((log) => log.mockRestore());
  }
}

/**
 * The call ended in an error with exactly this text, and the error holds nothing besides: no cause and no other own field,
 * shown or not. An answer is never read as an error, nor an error as an answer, whatever its text is.
 */
async function refusal(call: Promise<unknown>, message: string, what?: string) {
  const ended = await call.then((answer) => ({ answer }), (error: unknown) => ({ error }));
  expect(ended, what).not.toHaveProperty("answer");
  const { error } = ended as { error: Error };
  expect(error.message, what).toBe(message);
  expect(Object.getPrototypeOf(error), what).toBe(Error.prototype);
  expect(new Set(Reflect.ownKeys(error)), what).toStrictEqual(new Set(["stack", "message"]));
  const [first, ...places] = error.stack!.split("\n");
  expect(first, what).toBe(`Error: ${message}`);
  for (const place of places) expect(place, what).toMatch(/^ {4}at /);
  return error;
}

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
  return { registry };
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

describe("released CRM records", () => {
  const item = { artifactId: "item", representationRevisionId: "revision" };
  const contact = (fields: object) => JSON.stringify({ cinatraCrmRecord: 1, kind: "contact", ...fields });
  const company = (fields: object) => JSON.stringify({ cinatraCrmRecord: 1, kind: "company", ...fields });

  it("writes only the reviewed contact fields, with the company the item names", async () => {
    const crm = provider();
    activate(crm);
    const recordJson = contact({
      fullName: " Ada ", firstName: "Ignored", email: " ada@example.org ", jobTitle: " Engineer ",
      linkedinUrl: " https://example.org/ada ", companyName: "Example", companyCrmId: ` ${SEVEN} `,
      accountId: "other", inLists: ["other"],
    });
    await callTool("crm_contact_create", { ...item, recordJson });
    expectWrites(crm, { createContact: [{
      name: "Ada", email: "ada@example.org", title: "Engineer",
      linkedinUrl: "https://example.org/ada", accountId: "7",
    }] });
    expect(crm.searchAccounts).not.toHaveBeenCalled();
  });

  it.each([
    { fields: { fullName: " ", firstName: " Ada ", lastName: " Lovelace " }, name: "Ada Lovelace", others: {} },
    { fields: { firstName: " ", email: " ada@example.org " }, name: "ada@example.org", others: { email: "ada@example.org" } },
    { fields: { lastName: " Lovelace ", email: "ada@example.org" }, name: "Lovelace", others: { email: "ada@example.org" } },
  ])("uses the contact name fallback $name", async ({ fields, name, others }) => {
    const crm = provider();
    activate(crm);
    await callTool("crm_contact_create", { recordJson: contact(fields) });
    expectWrites(crm, { createContact: [{ name, ...others }] });
  });

  it("updates only nonblank fields on the record the item names", async () => {
    const crm = provider();
    activate(crm);
    await callTool("crm_contact_update", {
      ...item,
      recordJson: contact({ crmId: SEVEN, id: "other", companyName: "Example", companyDomain: "example.org", jobTitle: " CEO ", linkedinUrl: " ", email: null }),
    });
    await callTool("crm_account_update", {
      ...item, recordJson: company({ crmId: ` ${SEVEN} `, id: "other", name: " Example ", domain: "  " }),
    });
    expectWrites(crm, { updateContact: [{ id: "7", patch: { title: "CEO" } }], updateAccount: [{ id: "7", patch: { name: "Example" } }] });
    // A change looks no company up.
    expect(crm.searchAccounts).not.toHaveBeenCalled();
  });

  it.each([
    ["an email", { email: " ada@example.org " }, { email: "ada@example.org" }],
    ["an email and one part of the name", { firstName: "Ada", email: "ada@example.org" }, { email: "ada@example.org" }],
    ["both parts of the name", { firstName: " Ada ", lastName: " Lovelace " }, { name: "Ada Lovelace" }],
    ["a company", { companyName: "Example", companyCrmId: ` ${EIGHT} ` }, { accountId: "8" }],
    ["a title and the name of a company alone", { jobTitle: "CEO", companyName: "Example" }, { title: "CEO" }],
    ["a title and the web address of a company alone", { jobTitle: "CEO", companyDomain: "example.org" }, { title: "CEO" }],
    ["a title and a company", { jobTitle: "CEO", companyCrmId: EIGHT }, { title: "CEO", accountId: "8" }],
  ])("changes nothing else on a contact when the item holds %s", async (_what, fields, patch) => {
    const crm = provider();
    activate(crm);
    await callTool("crm_contact_update", { ...item, recordJson: contact({ crmId: SEVEN, ...fields }) });
    expectWrites(crm, { updateContact: [{ id: "7", patch }] });
    expect(crm.searchAccounts).not.toHaveBeenCalled();
  });

  it("changes only the domain of a company when the item holds no name", async () => {
    const crm = provider();
    activate(crm);
    await callTool("crm_account_update", { ...item, recordJson: company({ crmId: SEVEN, name: " ", domain: " example.org " }) });
    expectWrites(crm, { updateAccount: [{ id: "7", patch: { domainName: "example.org" } }] });
  });

  it("uses the company domain as a fallback name", async () => {
    const crm = provider();
    activate(crm);
    await callTool("crm_account_create", {
      ...item, recordJson: company({ name: " ", domain: " Example.org ", companyName: "Other", companyDomain: "other.example", apolloOrganizationId: "ignored" }),
    });
    await callTool("crm_account_create", { ...item, recordJson: company({ name: "Example", companyName: "Other" }) });
    expectWrites(crm, { createAccount: [{ name: "Example.org", domainName: "Example.org" }, { name: "Example" }] });
  });

  const NO_TEXT = "The call names an item but holds no text (recordJson) of it";
  const NO_COMPANY_ID = "The item names a company but holds no CRM ID (companyCrmId) of it";
  const NOT_ALONE = "recordJson cannot be combined with other write fields";
  const NO_FIELD = "The item has no field to change";
  const noId = (kind: string) => `The item holds no CRM ID (crmId) of the ${kind} to update`;
  const known = (kind: string) => `The item holds the CRM ID (crmId) of a ${kind} that is already in the CRM, so it cannot be created`;
  const noName = (kind: string) => `The item has no name for the ${kind}`;
  const notText = (key: string) => `The item's ${key} is not text`;
  const noRecord = (kind: string) => `recordJson must contain a version 1 ${kind} record`;
  const rejected: [string, object, string][] = [
    ["crm_account_create", item, NO_TEXT],
    ["crm_account_create", { ...item, name: "A" }, NO_TEXT],
    ["crm_contact_create", { artifactId: "item", name: "A" }, NO_TEXT],
    ["crm_account_update", { representationRevisionId: "revision", id: SEVEN, patch: { name: "A" } }, NO_TEXT],
    ["crm_contact_update", { ...item, id: SEVEN, patch: { name: "A" } }, NO_TEXT],
    ["crm_account_update", { recordJson: company({ name: "A" }) }, noId("company")],
    ["crm_contact_update", { recordJson: contact({ fullName: "A", crmId: " " }) }, noId("contact")],
    ["crm_contact_update", { recordJson: contact({ fullName: "A", crmId: 7 }) }, notText("crmId")],
    ["crm_account_create", { recordJson: company({ name: "A", crmId: SEVEN }) }, known("company")],
    ["crm_contact_create", { recordJson: contact({ fullName: "A", crmId: SEVEN }) }, known("contact")],
    ["crm_account_create", { recordJson: company({ name: "A", crmId: 7 }) }, notText("crmId")],
    ["crm_contact_create", { recordJson: contact({ fullName: "A", companyName: "Example" }) }, NO_COMPANY_ID],
    ["crm_contact_create", { recordJson: contact({ fullName: "A", companyDomain: "example.org" }) }, NO_COMPANY_ID],
    ["crm_contact_create", { recordJson: contact({ fullName: "A", companyCrmId: 7 }) }, notText("companyCrmId")],
    ["crm_contact_create", { recordJson: "" }, "recordJson is invalid JSON"],
    ["crm_contact_create", { recordJson: '{"fullName":"secretperson"' }, "recordJson is invalid JSON"],
    ["crm_contact_update", { recordJson: contact({ crmId: SEVEN, companyName: "Example", companyDomain: "example.org" }) }, NO_FIELD],
    ["crm_contact_create", { recordJson: "null" }, "recordJson must contain a CRM record"],
    ["crm_contact_create", { recordJson: JSON.stringify({ kind: "contact", fullName: "A" }) }, noRecord("contact")],
    ["crm_account_create", { recordJson: company({ cinatraCrmRecord: 2, name: "A" }) }, noRecord("company")],
    ["crm_account_create", { recordJson: contact({ name: "A" }) }, noRecord("company")],
    ["crm_contact_create", { recordJson: company({ fullName: "A" }) }, noRecord("contact")],
    ["crm_contact_create", { recordJson: contact({ jobTitle: "CEO" }) }, noName("contact")],
    ["crm_account_create", { recordJson: company({ domain: " " }) }, noName("company")],
    ["crm_account_update", { recordJson: company({ crmId: SEVEN, website: "example.org" }) }, NO_FIELD],
    ["crm_contact_update", { recordJson: contact({ crmId: SEVEN, email: " " }) }, NO_FIELD],
    ["crm_contact_update", { recordJson: contact({ crmId: SEVEN, firstName: "Ada" }) }, NO_FIELD],
    ["crm_contact_update", { recordJson: contact({ crmId: SEVEN, companyCrmId: 8 }) }, notText("companyCrmId")],
    ["crm_account_create", { recordJson: company({ name: "A" }), name: "B" }, NOT_ALONE],
    ["crm_contact_create", { recordJson: contact({ fullName: "A" }), email: null }, NOT_ALONE],
    ["crm_contact_create", { recordJson: contact({ fullName: "A" }), inLists: [] }, NOT_ALONE],
    ["crm_contact_update", { recordJson: contact({ fullName: "A", crmId: SEVEN }), patch: {} }, NOT_ALONE],
    ["crm_account_update", { recordJson: company({ name: "A", crmId: SEVEN }), patch: {} }, NOT_ALONE],
    ["crm_account_update", { recordJson: company({ name: "A", crmId: SEVEN }), id: "other" }, NOT_ALONE],
    ["crm_contact_create", { recordJson: contact({ fullName: "A" }), accountId: SEVEN }, NOT_ALONE],
  ];
  // Fields that are no argument of the tool are refused too, not dropped unseen.
  const BESIDE = { email: "b@example.org", title: "CEO", domainName: "example.org", workspace: "other" };
  for (const kind of ["contact", "account"]) {
    for (const action of ["create", "update"]) {
      const fields = { name: "A", fullName: "A", ...(action === "update" && { crmId: SEVEN }) };
      const recordJson = kind === "contact" ? contact(fields) : company(fields);
      for (const [key, value] of Object.entries(BESIDE)) {
        rejected.push([`crm_${kind}_${action}`, { ...item, recordJson, [key]: value }, NOT_ALONE]);
        rejected.push([`crm_${kind}_${action}`, { ...item, [key]: value }, NO_TEXT]);
      }
    }
  }
  it.each(rejected)("%s refuses %j before writing", async (tool, input, reason) => {
    const crm = provider();
    activate(crm);
    await refusal(callTool(tool, input), `${reason}, so nothing was written.`);
    expectNoWrite(crm);
    expect(resolveChosenProvider).not.toHaveBeenCalled();
    expect(saveObject).not.toHaveBeenCalled();
  });
});

describe("a new contact whose company is named without its CRM ID", () => {
  const call = (companyName: string, companyDomain: string, extra: object = {}) =>
    callTool("crm_contact_create", {
      artifactId: "item", representationRevisionId: "revision",
      recordJson: JSON.stringify({ cinatraCrmRecord: 1, kind: "contact", fullName: "Ada", companyName, companyDomain, ...extra }),
    });
  const holding = (...found: object[]) => provider({ searchAccounts: vi.fn(async () => found) });
  const because = (reason: string) => `The company of this contact ${reason}, so nothing was written.`;
  const ABSENT = "is not in the CRM";
  const NO_ADDRESS = "has no valid web address";
  const OTHER_NAME = "has another name in the CRM";
  const SEVERAL = "has a web address that several companies in the CRM share";
  const TOO_MANY = "has a name that too many companies in the CRM share";
  const NO_LOOKUP = "could not be looked up in the CRM";
  /** The answer of the tool is the contact, and the one write is the contact in company 8. */
  async function expectWritten(crm: Record<string, unknown>, made: ReturnType<typeof call>) {
    expect(await made).toStrictEqual(ADA);
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }] });
  }

  it("goes to the one company with this name and this web address", async () => {
    const crm = holding(
      { id: "1", name: "Example", domainName: "example.com" },
      { id: "2", name: "Example Labs", domainName: "labs.example.org" },
      { id: "3", name: "Example", domainName: null },
      { id: "8", name: "Example", domainName: "example.org" },
      { id: "4", name: "Example", domainName: "example.net" },
    );
    activate(crm);
    await expectWritten(crm, call(" Example ", "example.org"));
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Example", limit: 200 }]]);
    expect(saveObject).not.toHaveBeenCalled();
    // The lookup and the write are two calls of the connector.
    expect(order).toEqual(["workspace", "workspace", "write"]);
  });

  it.each([
    ["example.org", "https://www.example.org/"],
    ["https://WWW.Example.org:8443/about?x=1#team", "example.org"],
    ["http://example.org", "https://EXAMPLE.ORG/en"],
    ["HTTPS://example.org", "HTTP://WWW.example.org"], ["example.org", " example.org\t"],
    ["www.example.org?a", "Example.org#b"],
    ["münchen.example", "https://xn--mnchen-3ya.example"],
  ])("compares the host alone: %s is %s", async (reviewed, held) => {
    const crm = holding({ id: "8", name: " Example ", domainName: held });
    activate(crm);
    await expectWritten(crm, call("Example", reviewed));
  });

  // 253 signs, the longest host name there is.
  const LONG_HOST = [..."abcd"].map((sign, i) => sign.repeat(i < 3 ? 63 : 57)).join(".") + ".org";
  const BAD_HOSTS = [
    "org", "example.o", "example.o1", "example.1a", "example.12", "example.org.", "example.-org", "example.org-", "example.o-g",
    "ex_ample.org", "//example.org", "example.org:80a", "example.xn--", "example.xn--p1ai-", `${LONG_HOST}a`, `www.${LONG_HOST}`, "example\u00a0labs.org", "example\u2003labs.org", "example.org/a\rb", "example.org/\u2003or",
    // Every part that is not compared has to be valid as well.
    "example.org:65536", "https://example.org:99999999999999999999/x", "https://example.org:-1", "ftp://example.org", "mailto://example.org", "acme.web://example.org", "acme.web:/example.org", "example.org:", "javascript://example.org/x",
    "-example.org", "example-.org", "a.-b.org", "a.b-.org", "a".repeat(64) + ".org", "example." + "a".repeat(64), ("a".repeat(50) + ".").repeat(5) + "org", "example.org/a\u0000b",
  ];
  it.each([
    ["a.bc", "a.bc"], ["3m.com", "3M.com"], ["a-b.example", "A-B.example"], ["1.2.example", "1.2.example"], ["example。org", "example.org"],
    ["example.org:65535", "https://example.org:"], ["example.org:0080", "http://example.org:0"], ["a".repeat(63) + ".org", "a".repeat(63) + ".ORG:443"], ["a--b.org", "a--b.org"],
    [LONG_HOST, `https://${LONG_HOST}/`], ["пример.рф", "xn--e1afmkfd.xn--p1ai"], ["MÜNCHEN.example", "mu\u0308nchen.example"], ["www.münchen.example", "xn--mnchen-3ya.example"],
  ])("takes the host name %s, held as %s", async (reviewed, held) => {
    const crm = holding({ id: "8", name: "Example", domainName: held });
    activate(crm);
    await expectWritten(crm, call("Example", reviewed));
  });

  it.each([
    ["straße.example", "strasse.example"], ["ı.example", "i.example"], ["münchen.example", "munchen.example"],
    ["shop.example.org", "example.org"], ["www.www.example.org", "example.org"], ["shop.example.org", "www.example.org"],
    ["example.org", "example.org.example"], ["example.org.example", "example.org"], ["example.org", "myexample.org"], ["myexample.org", "example.org"],
  ])("the hosts %s and %s stay two hosts", async (reviewed, held) => {
    const crm = holding({ id: "8", name: "Example", domainName: held });
    activate(crm);
    await refusal(call("Example", reviewed), because(ABSENT));
    expectNoWrite(crm);
  });

  // Between their ends names are compared as they are written, so no rule about letters can make two companies one.
  it.each([
    ["I", "ı"], ["Example", "EXAMPLE"], ["Straße", "Strasse"], ["Café", "Cafe\u0301"], ["ος", "οσ"], ["Example Labs", "Example  Labs"], ["Example Labs", "Example\tLabs"],
    ["Example", "Exam\u00adple"], ["Müller", "Muller"], ["Example", "Example Labs"], ["Example Ltd", "Example."],
  ])("the names %s and %s are two names, and two companies at one web address are refused", async (a, b) => {
    for (const [reviewed, held] of [[a, b], [b, a]]) {
      const crm = holding({ id: "8", name: held, domainName: "example.org" });
      activate(crm);
      await refusal(call(reviewed, "example.org"), because(OTHER_NAME));
      expectNoWrite(crm);
      const both = holding({ id: "8", name: a, domainName: "example.org" }, { id: "9", name: b, domainName: "www.example.org" });
      activate(both);
      await refusal(call(reviewed, "example.org"), because(SEVERAL));
      expectNoWrite(both);
    }
  });
  // White space at the ends is no part of a name, in the item and in the CRM. The CRM is asked for the bare name.
  it.each([
    ["Example", "Example\t"], ["Example\n", "Example"], ["\tExample ", " \r\nExample\u00a0"],
  ])("the names %j and %j are one name", async (reviewed, held) => {
    const crm = holding({ id: "8", name: held, domainName: "example.org" });
    activate(crm);
    await expectWritten(crm, call(reviewed, "example.org"));
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Example", limit: 200 }]]);
  });

  const one = { id: "8", name: "Example", domainName: "example.org" };
  /** The company with one field that its class computes: the field is not on the object itself. */
  const computed = (field: "name" | "domainName") => {
    const { [field]: value, ...fields } = { ...one, id: "9" };
    return Object.assign(Object.create({ get [field]() { return value; } }) as object, fields);
  };
  it.each<[string, string, string, object[], string]>([
    ["no company is found", "Example", "example.org", [], ABSENT],
    ["only the name is the same", "Example", "example.org", [{ ...one, domainName: "example.com" }], ABSENT],
    ...[null, ""].map((domainName): [string, string, string, object[], string] =>
      [`the only company with this name has the web address ${JSON.stringify(domainName)}`, "Example", "example.org", [{ ...one, domainName }], ABSENT]),
    ...[null, undefined, "", " "].map((held): [string, string, string, object[], string] =>
      [`the company at this web address has the name ${JSON.stringify(held)}`, "Example", "example.org", [{ ...one, name: held }], OTHER_NAME]),
    ["only the web address is the same", "Example", "example.org", [{ ...one, name: "Example Labs" }], OTHER_NAME],
    ["another company has the name, not the one at this web address", "Example", "example.org", [{ ...one, name: "Example Labs" }, { ...one, id: "9", domainName: "other.example" }], OTHER_NAME],
    ["the CRM holds a subdomain", "Example", "example.org", [{ ...one, domainName: "shop.example.org" }], ABSENT],
    ["neither has a valid web address", "Example", "http://", [{ ...one, domainName: "http://" }], NO_ADDRESS],
    ["both web addresses are broken", "Example", "http:/one.org", [{ ...one, domainName: "http:/two.org" }], NO_ADDRESS],
    // Neither a placeholder nor an IP address names a company, in whatever form it is written.
    ...["n/a", "n.a", "unknown", "-", "123", "1.2", "0x7f.1", "1.0x7f", "https://1.2/x", "[2001:db8::1]", "１２３", "a%2eb", "a%2ebc", "example%2eorg", "ada@example.org", "exa mple.org",
      // An email address may have a host-like start and one of these signs before its "@".
      "ada.example?x@example.com", "ada.example#x@example.com", "ada.example/x@example.com", " www.ada.example?@example.com ", "ada.example?x＠example.com", "ada.example?x\ufe6bexample.com",
      // White space inside, as between two addresses.
      "example.org/ or other.org", "https://example.org/ https://other.org/", "example.org?\tother.org", "example..org", ".org", "www.org", "https://https://example.org",
      "https://ada@example.org", "https://example.org\\x",
      ...BAD_HOSTS]
      .flatMap((text): [string, string, string, object[], string][] => [
        [`both hold ${text}`, "Example", text, [{ ...one, domainName: text }], NO_ADDRESS],
        [`only the CRM holds ${text}`, "Example", "example.org", [{ ...one, domainName: text }], ABSENT],
      ]),
    ["two companies are the same", "Example", "example.org", [one, { ...one, id: "9" }], SEVERAL],
    ["three companies are the same", "Example", "example.org", [one, { ...one, id: "9" }, { ...one, id: "10" }], SEVERAL],
    ["the class of a second company computes its name", "Example", "example.org", [one, computed("name")], SEVERAL],
    ["the class of the company computes its name", "Example", "example.org", [computed("name")], OTHER_NAME],
    ["the CRM holds the company twice under one ID", "Example", "example.org", [one, one], SEVERAL],
    ["one of two companies has no usable ID", "Example", "example.org", [one, { ...one, id: null }], NO_LOOKUP],
    ["the answer may be cut off", "Example", "example.org", [one, ...Array.from({ length: 199 }, (_, i) => ({ id: `x${i}`, name: `Example ${i}`, domainName: null }))], TOO_MANY],
    ["the answer is longer than was asked for", "Example", "example.org", [one, ...Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, name: `Example ${i}`, domainName: null }))], TOO_MANY],
    ...["", " ", 8, null, "\ud800"].map((id): [string, string, string, object[], string] =>
      [`the company has the unusable ID ${JSON.stringify(id)}`, "Example", "example.org", [{ ...one, id }], NO_LOOKUP]),
  ])("writes nothing when %s", async (_what, name, domain, found, why) => {
    const crm = holding(...found);
    activate(crm);
    await refusal(call(name, domain), because(why));
    // One question at most: a second one with other words would be a choice.
    expect(crm.searchAccounts).toHaveBeenCalledTimes(why === NO_ADDRESS ? 0 : 1);
    expectNoWrite(crm);
  });

  it("goes to the one company in the longest answer that is not cut off", async () => {
    const crm = holding(...Array.from({ length: 198 }, (_, i) => ({ id: `x${i}`, name: "Example", domainName: `x${i}.example` })), one);
    activate(crm);
    await expectWritten(crm, call("Example", "example.org"));
  });

  it("writes every reviewed field of the contact, and asks for the whole name of the company", async () => {
    // The company holds every field of the contract, as a real provider gives them.
    const crm = holding({ ...one, name: "Example Labs", cinatraObjectId: undefined, inLists: [], apolloOrganizationId: null });
    activate(crm);
    await call("Example Labs", "example.org", { fullName: " Ada ", email: "ada@example.org", jobTitle: "Engineer", linkedinUrl: "https://example.org/ada" });
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Example Labs", limit: 200 }]]);
    expectWrites(crm, { createContact: [{ name: "Ada", email: "ada@example.org", title: "Engineer", linkedinUrl: "https://example.org/ada", accountId: "8" }] });
  });

  it("answers with its own copy of the contact, and with tool ids", async () => {
    const returned = { id: "7", name: "Ada", accountId: "8" };
    const crm = { ...holding(one), createContact: vi.fn(async () => returned) };
    activate(crm);
    const { structuredContent } = await call("Example", "example.org");
    expect(structuredContent).toStrictEqual({ id: SEVEN, name: "Ada", accountId: EIGHT });
    expect(returned).toStrictEqual({ id: "7", name: "Ada", accountId: "8" });
  });

  it.each([null, "", " "])("looks the company up when the item holds the blank CRM ID %j of it", async (companyCrmId) => {
    const crm = holding(one);
    activate(crm);
    await expectWritten(crm, call("Example", "example.org", { companyCrmId }));
  });

  it("gives the ID of the company to the CRM as the CRM gave it", async () => {
    const crm = holding({ ...one, id: " 8 " });
    activate(crm);
    await call("Example", "example.org");
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: " 8 " }] });
  });

  it("refuses an unusable field or a missing name of the contact before it looks the company up", async () => {
    const crm = holding(one);
    activate(crm);
    await expect(call("Example", "example.org", { email: "no address" })).rejects.toMatchObject({ issues: [{ path: ["email"] }] });
    await refusal(call("Example", "example.org", { fullName: " " }), "The item has no name for the contact, so nothing was written.");
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectNoWrite(crm);
  });

  it.each<[string, object, string]>([
    ["a CRM ID of the company that is no ID of the tools", { companyCrmId: "7" }, "This is not an id from the CRM tools. Search for the record first."],
    ["a CRM ID of the company from another workspace", { companyCrmId: "crm:%40example%2Fcrm-provider-one:ws-2:8" }, "This record belongs to another CRM or workspace than the one connected now."],
    ["a CRM ID of the company that is not text", { companyCrmId: 8 }, "The item's companyCrmId is not text, so nothing was written."],
    ["the CRM ID of a contact that is already there", { crmId: SEVEN }, "The item holds the CRM ID (crmId) of a contact that is already in the CRM, so it cannot be created, so nothing was written."],
  ])("looks up no company when the item holds %s", async (_what, extra, message) => {
    const crm = holding(one);
    activate(crm);
    await refusal(call("Example", "example.org", extra), message);
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectNoWrite(crm);
  });

  it("refuses an argument beside the item", async () => {
    const crm = holding(one);
    activate(crm);
    const recordJson = JSON.stringify({ cinatraCrmRecord: 1, kind: "contact", fullName: "Ada", companyName: "Example", companyDomain: "example.org" });
    await refusal(callTool("crm_contact_create", { recordJson, title: "CEO" }), "recordJson cannot be combined with other write fields, so nothing was written.");
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectNoWrite(crm);
  });

  it("writes no value of the item that is no reviewed field or no text", async () => {
    const unknown = { accountId: NINE, twitterHandle: "x", inLists: ["x"], jobTitle: { a: 1 }, linkedinUrl: 7 };
    const crm = holding(one);
    activate(crm);
    await call("", "", unknown);
    await call("Example", "example.org", { ...unknown, email: "Ada@Example.org" });
    expectWrites(crm, { createContact: [{ name: "Ada" }, { name: "Ada", email: "Ada@Example.org", accountId: "8" }] });
  });

  it("keeps no company for the next contact", async () => {
    const crm = provider({ searchAccounts: vi.fn().mockResolvedValueOnce([one]).mockResolvedValueOnce([{ ...one, id: "9" }]) });
    activate(crm);
    await call("Example", "example.org");
    await call("Example", "example.org");
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }, { name: "Ada", accountId: "9" }] });
  });

  it("goes to the company of a CRM that names no workspace", async () => {
    const crm = { ...holding(one), describeWorkspace: undefined };
    activate(crm);
    expect((await call("Example", "example.org")).structuredContent).toStrictEqual({ id: "crm:%40example%2Fcrm-provider-one::7", name: "Ada" });
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }] });
  });

  const sparse = [one, one];
  delete sparse[0];
  it.each<[string, unknown]>([
    ["nothing", undefined], ["null", null], ["a number", 1], ["a text", "Example"], ["one company alone", one],
    ["a list in an object", { items: [one] }], ["an object with a length", { length: 1, 0: one }], ["a set", new Set([one])], ["an iterator", [one].values()],
    ["a second company whose address its class computes", [one, computed("domainName")]], ["one company whose address its class computes", [computed("domainName")]],
    ["a company without a web address field", [one, { id: "9", name: "Example" }]], ["a company whose web address is undefined", [one, { ...one, id: "9", domainName: undefined }]],
    ["a list with a gap", sparse], ["a list in a list", [[one]]],
    ...[null, undefined, "Example", 7].map((row): [string, unknown] => [`a list with ${JSON.stringify(row)} in it`, [one, row]]),
    ...["name", "domainName"].flatMap((field) => [7, true, {}, ["Example"]].map((value): [string, unknown] =>
      [`another company with the ${field} ${JSON.stringify(value)}`, [one, { ...one, id: "9", domainName: "other.example", [field]: value }]])),
  ])("refuses an answer of the CRM that is %s", async (_what, answer) => {
    const crm = provider({ searchAccounts: vi.fn(async () => answer) });
    activate(crm);
    await expectNoLog(() => refusal(call("Example", "example.org"), because(NO_LOOKUP)));
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expectNoWrite(crm);
  });

  // The write connects again. It takes the company from no other CRM than the one that was asked.
  it("writes nothing when another CRM is chosen after the lookup", async () => {
    resolveChosenProvider.mockReturnValueOnce({ kind: "chosen", providerId: ONE }).mockReturnValue({ kind: "chosen", providerId: TWO });
    const [asked, other] = [holding(one), holding(one)];
    activate(asked, other);
    await refusal(call("Example", "example.org"), "This record belongs to another CRM or workspace than the one connected now.");
    expect(asked.searchAccounts).toHaveBeenCalledTimes(1);
    expectNoWrite(asked);
    expectNoWrite(other);
  });

  it("writes nothing when the CRM is connected to another workspace after the lookup", async () => {
    const describeWorkspace = vi.fn().mockResolvedValueOnce({ workspaceId: "ws-1" }).mockResolvedValue({ workspaceId: "ws-2" });
    const crm = provider({ searchAccounts: vi.fn(async () => [one]), describeWorkspace });
    activate(crm);
    await refusal(call("Example", "example.org"), "This record belongs to another CRM or workspace than the one connected now.");
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expectNoWrite(crm);
  });

  it("writes nothing when no CRM is there any more after the lookup", async () => {
    resolveChosenProvider.mockReturnValueOnce({ kind: "chosen", providerId: ONE }).mockReturnValue({ kind: "none" });
    const crm = holding(one);
    activate(crm);
    await refusal(call("Example", "example.org"), "[crm-connector] no CRM provider is installed. An administrator must install and activate a CRM provider extension.");
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expectNoWrite(crm);
  });

  it("does not answer with an unusable ID of the new contact", async () => {
    const crm = { ...holding(one), createContact: vi.fn(async () => ({ id: " ", name: "Ada" })) };
    activate(crm);
    await refusal(call("Example", "example.org"), "The CRM returned an unusable record id.");
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }] });
  });

  it("a web address with a scheme may hold an @ behind its host", async () => {
    const crm = holding({ id: "8", name: "Example", domainName: "https://example.org/@example" });
    activate(crm);
    await expectWritten(crm, call("Example", "example.org"));
  });

  // A provider's value may throw when it is read. Its own words go nowhere, as those of a failed search.
  it.each(["id", "name", "domainName"])("a company of the CRM whose %s cannot be read is refused in fixed words", async (field) => {
    const broken = () => { throw new Error("made-up"); };
    for (const value of [
      { get: broken },
      { value: { trim: broken, toString: broken, [Symbol.toPrimitive]: broken } },
    ] as const) {
      const crm = holding(Object.defineProperty({ id: "8", name: "Example", domainName: "example.org" }, field, { ...value, enumerable: true }));
      activate(crm);
      expect(whole(await refusal(call("Example", "example.org"), because(NO_LOOKUP)))).not.toContain("made-up");
      expectNoWrite(crm);
    }
  });

  // Each value of the item and of the CRM has a word of its own here, also the host as companies are compared by it.
  const HIDDEN = {
    person: "secretperson", mail: "secretmail", mailHost: "secretpost", name: "secretname", other: "secretother", host: "secrethost",
    user: "secretuser", password: "secretword", query: "secretquery", fragment: "secretfragment", plain: "secretplain",
    record: "secretrecord", second: "secretsecond", workspace: "secretspace",
  };
  const HOST = `${HIDDEN.host}.example`;
  // An address may stand in the name too. It is put together here, so that no address with a password is in the file.
  const PRIVATE = [
    [`https://${HIDDEN.user}`, HIDDEN.password].join(":") + `@${HOST}/`,
    `https://${HOST}/x?signature=${HIDDEN.query}`, `https://${HOST}/#${HIDDEN.fragment}`, HIDDEN.plain,
  ];
  // What has to happen for each answer of the CRM below, in this order. Null: the contact is written.
  const EACH = (reason: string) => Array<string>(6).fill(because(reason));
  const HALF = Array<string>(6).fill("The item names a company but holds no CRM ID (companyCrmId) of it, so nothing was written.");
  const SAME = [because(ABSENT), null, because(SEVERAL), because(OTHER_NAME), because(NO_LOOKUP), because(TOO_MANY)];
  const NAMED_OTHERWISE = [because(ABSENT), because(OTHER_NAME), because(SEVERAL), because(OTHER_NAME), because(NO_LOOKUP), because(TOO_MANY)];
  const NOT_FOUND = [...EACH(ABSENT).slice(2), because(NO_LOOKUP), because(TOO_MANY)];
  const VALID = [SAME, SAME, NAMED_OTHERWISE, HALF, HALF];
  const INVALID = [EACH(NO_ADDRESS), NOT_FOUND, EACH(NO_ADDRESS), HALF, HALF];
  it.each([[PRIVATE[0], INVALID], [PRIVATE[1], VALID], [PRIVATE[2], VALID], [PRIVATE[3], INVALID]] as [string, (string | null)[][]][])(
    "no refusal holds a value of the item or of the CRM (%#)", async (value, expected) => {
      const one = { id: HIDDEN.record, name: value, domainName: value };
      const answers = [[], [one], [one, { ...one, id: HIDDEN.second }], [{ ...one, name: HIDDEN.other }], [{ ...one, id: `${HIDDEN.record}\ud800` }], Array.from({ length: 200 }, () => one)];
      const items = [[value, value], [value, HOST], [HIDDEN.name, value], [value, ""], ["", value]];
      const logs = watchLogs();
      const email = `${HIDDEN.mail}@${HIDDEN.mailHost}.example`;
      for (const [row, [name, domain]] of items.entries()) {
        for (const [column, found] of answers.entries()) {
          order.length = 0;
          const crm = { ...holding(...found), describeWorkspace: vi.fn(async () => ({ workspaceId: HIDDEN.workspace })) };
          activate(crm);
          const made = call(name!, domain!, { fullName: HIDDEN.person, email });
          const what = `item ${row}, answer ${column}`;
          const message = expected[row]![column]!;
          if (message === null) {
            expect((await made).structuredContent, what).toStrictEqual({ id: "crm:%40example%2Fcrm-provider-one:secretspace:7", name: "Ada" });
            expectWrites(crm, { createContact: [{ name: HIDDEN.person, email, accountId: HIDDEN.record }] });
          } else {
            const held = whole(await refusal(made, message, what));
            for (const [which, word] of Object.entries(HIDDEN)) expect(held, `${what}: ${which}`).not.toContain(word);
            expectNoWrite(crm);
          }
        }
      }
      const logged = logs.flatMap((log) => log.mock.calls);
      logs.forEach((log) => log.mockRestore());
      expect(logged).toStrictEqual([]);
    });

  // Everything before the write is one lookup: the connection to the provider is a part of it.
  const secretText = () => { throw new Error("made-up"); };
  it.each<[string, () => object | void]>([
    ["the member that searches cannot be read", () => Object.defineProperty(holding(one), "searchAccounts", { get: secretText })],
    ["the member that writes cannot be read", () => Object.defineProperty(holding(one), "createContact", { get: secretText })],
    ["the provider cannot name its workspace", () => ({ ...holding(one), describeWorkspace: secretText })],
    ["the workspace has no readable ID", () => ({ ...holding(one), describeWorkspace: async () => Object.defineProperty({}, "workspaceId", { get: secretText }) })],
    ["the chosen provider cannot be read", () => { resolveChosenProvider.mockImplementationOnce(secretText); }],
  ])("writes nothing and says so in fixed words when %s", async (_what, make) => {
    activate(holding(one));
    const crm = make();
    if (crm) activate(crm as never);
    expect(whole(await refusal(call("Example", "example.org"), because(NO_LOOKUP)))).not.toContain("made-up");
    expectNoWrite();
  });

  it("searches as a method of the provider", async () => {
    const crm = provider({ searchAccounts: vi.fn(async function (this: unknown) { return this === crm ? [one] : []; }) });
    activate(crm);
    await expectWritten(crm, call("Example", "example.org"));
  });

  it("writes as a method of the provider", async () => {
    const crm = { ...holding(one), createContact: vi.fn(async function (this: unknown) { return { id: this === crm ? "7" : "", name: "Ada" }; }) };
    activate(crm as never);
    await expectWritten(crm, call("Example", "example.org"));
  });

  it("does not call a failed write a failed lookup", async () => {
    const crm = { ...holding(one), createContact: vi.fn(async () => { throw new Error("the write failed"); }) };
    activate(crm as never);
    await expectNoLog(() => refusal(call("Example", "example.org"), "the write failed"));
    // It is not tried again: the CRM may hold the contact.
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "8" }] });
  });

  it("a similar company without a readable address stops nobody", async () => {
    const crm = holding({ id: "9", name: "Example Labs", domainName: "n/a" }, { id: "9", name: null, domainName: "other.example" }, { id: "8", name: "Example", domainName: "example.org" });
    activate(crm);
    await expectWritten(crm, call("Example", "example.org"));
  });

  it("writes nothing when the CRM cannot be asked, and keeps the CRM's own error text to itself", async () => {
    const secret = Object.assign(new Error("connect to crm.example as key-one failed for bob@example.org"), { code: "ECONNREFUSED" });
    const crm = provider({ searchAccounts: vi.fn(async () => Promise.reject(secret)) });
    activate(crm);
    const logs = watchLogs();
    const failure = await refusal(call("Example", "example.org"), because(NO_LOOKUP));
    const logged = logs.flatMap((log) => log.mock.calls);
    logs.forEach((log) => log.mockRestore());
    expect(whole(failure)).not.toMatch(/crm\.example|key-one|bob@|econnrefused/);
    expect(crm.searchAccounts).toHaveBeenCalledTimes(1);
    expect(logged).toStrictEqual([]);
    expectNoWrite(crm);
  });

  it("asks for no company when the item holds its CRM ID, or names none", async () => {
    const crm = holding(one);
    activate(crm);
    await call("Example", "example.org", { companyCrmId: SEVEN });
    await call(" ", "");
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectWrites(crm, { createContact: [{ name: "Ada", accountId: "7" }, { name: "Ada" }] });
  });

  it("does not take a company from a direct call", async () => {
    const crm = holding(one);
    activate(crm);
    await callTool("crm_contact_create", { name: "Ada", company: { name: "Example", domainName: "example.org" } });
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expectWrites(crm, { createContact: [{ name: "Ada" }] });
  });
});

describe("a direct call of a record write", () => {
  it.each([
    ["crm_account_create", {}, "name"], ["crm_contact_create", { email: "ada@example.org" }, "name"], ["crm_account_update", { patch: { name: "A" } }, "id"],
    ["crm_contact_update", { id: SEVEN }, "patch"], ["crm_contact_update", { patch: {} }, "id"],
  ])("%s still needs its required fields: %j", async (tool, input, missing) => {
    const crm = provider();
    activate(crm);
    await expect(callTool(tool, input)).rejects.toMatchObject({ issues: [{ code: "invalid_type", path: [missing] }] });
    expectNoWrite(crm);
    expect(resolveChosenProvider).not.toHaveBeenCalled();
  });

  it("still leaves out a field the tool does not know", async () => {
    const crm = provider();
    activate(crm);
    await callTool("crm_contact_create", { name: "Ada", nickname: "A" });
    await callTool("crm_account_update", { id: SEVEN, patch: { name: "Example" }, nickname: "A" });
    expectWrites(crm, { createContact: [{ name: "Ada" }], updateAccount: [{ id: "7", patch: { name: "Example" } }] });
  });
});

describe("a written contact or company names its CRM", () => {
  it.each(WRITES)("%s answers with the scoped id, saves no entry and queues no job", async (tool, input, answer, writes) => {
    // Everything a save needs is there: a caller, the host's store and its queue.
    const crm = provider();
    const { registry } = activate(crm);
    const { structuredContent } = await callTool(tool, input);
    expect(structuredContent).toStrictEqual(answer);
    expectWrites(crm, writes);
    expect(order).toEqual(["workspace", "write"]);
    expect(saveObject).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(registry.has("crm-pointer-writer")).toBe(false);
  });

  it.each(WRITES)("%s finds the provider once and learns the workspace before it writes", async (tool, input, answer, writes) => {
    // A second look would find another choice: the id would name a CRM that does not hold the record.
    resolveChosenProvider
      .mockReturnValueOnce({ kind: "chosen", providerId: ONE })
      .mockReturnValue({ kind: "chosen", providerId: TWO });
    const [chosen, other] = [provider(), provider()];
    activate(chosen, other);
    const { structuredContent } = await callTool(tool, input);
    expect(resolveChosenProvider).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["workspace", "write"]);
    expect(structuredContent).toStrictEqual(answer);
    expectWrites(chosen, writes);
    for (const member of Object.values(other)) expect(member).not.toHaveBeenCalled();
  });

  it.each(WRITES)("%s does not write while the workspace is not known", async (tool, input, written) => {
    let answer!: (value: { workspaceId: string }) => void;
    const describeWorkspace = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    activate(provider({ describeWorkspace }));
    const call = callTool(tool, input);
    await vi.waitFor(() => expect(describeWorkspace).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual([]);
    answer({ workspaceId: "ws-1" });
    expect((await call).structuredContent).toStrictEqual(written);
    expect(order).toEqual(["write"]);
  });

  it("answers the caller with the record only", async () => {
    activate();
    expect(await callTool("crm_contact_create", { name: "Ada" })).toStrictEqual(ADA);
  });

  it("names the provider alone when the provider has no member that names a workspace", async () => {
    activate(provider({ describeWorkspace: undefined }));
    const { structuredContent } = await callTool("crm_contact_create", { name: "Ada" });
    expect(structuredContent).toEqual({ id: "crm:%40example%2Fcrm-provider-one::7", name: "Ada" });
  });

  it.each([
    ["fails", vi.fn(async () => Promise.reject(new Error("upstream HTTP 503"))), "the question failed"],
    ["has an answer that is empty", vi.fn(async () => null), "its answer names none"],
  ])("writes nothing and says why when the question for the workspace %s", async (_case, describeWorkspace, why) => {
    const crm = provider({ describeWorkspace });
    activate(crm);
    const { message } = await refusal(callTool("crm_contact_create", { name: "Ada" }), NO_WORKSPACE(why));
    expect(message).toMatch(/nothing was written/);
    expect(message).toMatch(/Try again/);
    expect(message).toContain(why);
    expectNoWrite(crm);
    expect(saveObject).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  // red-first-pin: accepts a surrogate pair
  it("accepts a surrogate pair in the workspace id", async () => {
    const workspaceId = "ws-\ud83d\ude00";
    activate(provider({ describeWorkspace: vi.fn(async () => ({ workspaceId })) }));
    const { structuredContent } = await callTool("crm_contact_create", { name: "Ada" });
    expect(structuredContent).toEqual({ id: "crm:%40example%2Fcrm-provider-one:ws-%F0%9F%98%80:7", name: "Ada" });
  });

  it("keeps the text of the provider's error out of the answer and the log", async () => {
    const original = Object.assign(new Error("GET https://crm.example/?key=not-for-callers"), { code: "ECONNREFUSED" });
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    activate(provider({ describeWorkspace: vi.fn(async () => Promise.reject(original)) }));
    const failure = await refusal(callTool("crm_contact_create", { name: "Ada" }), NO_WORKSPACE("the question failed"));
    const logged = log.mock.calls.map(([line]) => String(line)).join("");
    log.mockRestore();
    // The host may print the whole error, so the original must not hang on it.
    expect(whole(failure)).not.toMatch(/not-for-callers|crm\.example/);
    expect(logged).toContain("Error ECONNREFUSED");
    expect(logged).toContain('the CRM provider "@example/crm-provider-one" failed to name its workspace');
    expect(logged).not.toMatch(/not-for-callers|crm\.example/);
  });

  it("keeps an error out that comes from reading the member itself", async () => {
    const crm = provider();
    const broken = Object.create(null, { name: { get: () => { throw new Error("not-for-callers"); } } });
    Object.defineProperty(crm, "describeWorkspace", { get: () => { throw broken; } });
    activate(crm);
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const failure = await refusal(callTool("crm_contact_create", { name: "Ada" }), NO_WORKSPACE("the question failed"));
    const logged = log.mock.calls.map(([line]) => String(line)).join("");
    log.mockRestore();
    expect(whole(failure)).not.toContain("not-for-callers");
    expect(logged).toContain("failed to name its workspace");
    expect(logged).not.toContain("not-for-callers");
    expectNoWrite(crm);
  });

  it("asks the provider as its own object", async () => {
    const crm = Object.assign(provider(), {
      id: "ws-own",
      async describeWorkspace(this: { id: string }) { return { workspaceId: this.id }; },
    });
    activate(crm);
    const { structuredContent } = await callTool("crm_contact_create", { name: "Ada" });
    expect(structuredContent).toEqual({ id: recordId({ providerId: ONE, workspaceId: "ws-own" }, "7"), name: "Ada" });
  });

  it("facade list search returns scoped ids without registering crm-list-reader", async () => {
    const searchLists = vi.fn(async () => [{ id: "v1", name: "Contacts A", objectType: "contact" }]);
    const { registry } = activate(provider({ searchLists }));
    expect(registry.has("crm-list-reader")).toBe(false);
    const input = { query: "", objectType: "contact" } as const;
    expect(await crmFacade.list.search(input)).toEqual([
      { id: "crm:%40example%2Fcrm-provider-one:ws-1:v1", name: "Contacts A", objectType: "contact" },
    ]);
    expect(searchLists).toHaveBeenCalledWith(input);
  });

  // red-first-pin: facade list search reports a missing CRM provider
  it("facade list search reports a missing CRM provider", async () => {
    resolveChosenProvider.mockReturnValue({ kind: "none" });
    activate();
    await expect(crmFacade.list.search({ query: "" })).rejects.toThrow(/no CRM provider is installed/);
  });

  it("leaves the public facade as it was: the record alone, with an instance argument", async () => {
    const crm = provider();
    activate(crm);
    expect(await crmFacade.contact.create({ name: "Ada" }, "instance-1")).toEqual({ id: SEVEN, name: "Ada" });
    expect(await crmFacade.contact.update({ id: SEVEN, patch: {} }, "instance-1")).toEqual({ id: SEVEN, name: "Ada" });
    expect(await crmFacade.account.create({ name: "Example Ltd" }, "instance-1")).toEqual({ id: SEVEN, name: "Example Ltd" });
    expect(await crmFacade.account.update({ id: SEVEN, patch: {} }, "instance-1")).toEqual({ id: SEVEN, name: "Example Ltd" });
    expectWrites(crm, {
      createContact: [{ name: "Ada" }], updateContact: [{ id: "7", patch: {} }],
      createAccount: [{ name: "Example Ltd" }], updateAccount: [{ id: "7", patch: {} }],
    });
  });

  it.each([null, "ws-1", {}])("writes nothing when the member is there but is no function (%j)", async (describeWorkspace) => {
    const crm = provider({ describeWorkspace });
    activate(crm);
    await refusal(callTool("crm_contact_create", { name: "Ada" }), NO_WORKSPACE("its member describeWorkspace is not a function"));
    expectNoWrite(crm);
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
    expect(Reflect.ownKeys(holder[slot]!).sort()).toEqual(["connectChosenCrm", "getActor"]);
    for (const crm of [previous, current]) {
      for (const member of Object.values(crm)) expect(member).not.toHaveBeenCalled();
    }
  });

  // red-first-pin: facade list search refuses the older binding
  it("facade list search refuses the older binding", async () => {
    const current = provider();
    activate(current);
    const previous = provider();
    holder[slot] = oldBinding(previous);

    await expect(crmFacade.list.search({ query: "" })).rejects.toThrow(CRM_PROVIDER_ERRORS.boundByOlderVersion);
    expect(resolveChosenProvider).not.toHaveBeenCalled();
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
  const original = { contact: SEVEN, account: EIGHT, list: NINE };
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

  const search = () => ({ query: "Test", limit: 2 });
  const listSearch = () => ({ query: "Group", objectType: "contact" });
  const contactFields = (v: typeof bare) => ({ name: "Test", accountId: v.account, inLists: ["group"] });
  const accountFields = () => ({ name: "Group", inLists: ["group"] });
  const membership = (v: typeof bare) => ({ listId: v.list, objectId: v.contact, objectType: "contact" });
  const { contact: contacts, account: accounts, list: lists } = crmFacade;
  type Method = (input: never, instanceId?: string) => Promise<unknown>;
  // red-first-pin: contact.get keeps its input
  // red-first-pin: account.get keeps its input
  // red-first-pin: list.get keeps its input
  const calls: [string, Method, string, (v: typeof bare) => Record<string, unknown>, unknown][] = [
    ["contact.search", contacts.search, "searchContacts", search, []],
    ["contact.get", contacts.get, "getContact", v => ({ id: v.contact }), contact],
    ["contact.create", contacts.create, "createContact", contactFields, contact],
    ["contact.update", contacts.update, "updateContact", v => ({ id: v.contact, patch: contactFields(v) }), contact],
    ["contact.findByEmail", contacts.findByEmail, "findContactByEmail", () => ({ email }), contact],
    ["account.search", accounts.search, "searchAccounts", search, []],
    ["account.get", accounts.get, "getAccount", v => ({ id: v.account }), account],
    ["account.create", accounts.create, "createAccount", accountFields, account],
    ["account.update", accounts.update, "updateAccount", v => ({ id: v.account, patch: accountFields() }), account],
    ["list.search", lists.search, "searchLists", listSearch, []],
    ["list.get", lists.get, "getList", v => ({ id: v.list }), list],
    ["list.create", lists.create, "createList", () => ({ name: "Group", slug: "group", objectType: "contact" }), list],
    ["list.membersGet", lists.membersGet, "getListMembers", v => ({ listId: v.list, limit: 2 }), members],
    ["list.memberAdd", lists.memberAdd, "addListMember", membership, undefined],
    ["list.memberRemove", lists.memberRemove, "removeListMember", membership, undefined],
  ];

  function change(input: Record<string, unknown>) {
    const other = recordId({ providerId: ONE, workspaceId: "ws-1" }, "42");
    const replacements: Record<string, unknown> = {
      id: other, accountId: other, listId: other, objectId: other, objectType: "account",
      query: "Other", limit: 5, email: "other@example.invalid", name: "Other", slug: "other",
    };
    for (const key of Object.keys(input)) {
      if (key === "patch") {
        change(input.patch as Record<string, unknown>);
        input.patch = { name: "Replacement" };
      } else if (key === "inLists") {
        (input.inLists as string[])[0] = "other";
      } else {
        input[key] = replacements[key];
      }
    }
  }

  for (const [name, call, method, fields, result] of calls) {
    it(`${name} keeps its input while the workspace is pending`, async () => {
      let answer!: (value: { workspaceId: string }) => void;
      const describeWorkspace = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
      const operation = vi.fn(async () => result);
      activate(provider({ describeWorkspace, [method]: operation }));
      const input = fields(original);
      const pending = call(input as never, "instance");
      await vi.waitFor(() => expect(describeWorkspace).toHaveBeenCalledOnce());
      change(input);
      answer({ workspaceId: "ws-1" });
      await pending;
      expect(operation.mock.calls).toStrictEqual([[fields(bare)]]);
    });
  }

  it("rejects an input that cannot be copied before asking the CRM", async () => {
    activate();
    const input = { query: "Test", extra: () => {} };
    await expect(crmFacade.contact.search(input)).rejects.toMatchObject({ name: "DataCloneError" });
    expect(resolveChosenProvider).not.toHaveBeenCalled();
  });

  it.each([
    {
      kind: "contact", tool: "crm_contact_create", method: "createContact",
      returned: { ...contact, inLists: ["group"] },
      expected: { id: original.contact, accountId: original.account, name: "Test", cinatraObjectId: "local", inLists: ["group"] },
    },
    {
      kind: "company", tool: "crm_account_create", method: "createAccount",
      returned: { ...account, inLists: ["group"] },
      expected: { id: original.account, name: "Group", inLists: ["group"] },
    },
  ])("answers with its own copy of the $kind the provider returned", async ({ tool, method, returned, expected }) => {
    activate(provider({ [method]: vi.fn(async () => returned) }));
    const { structuredContent } = await callTool(tool, { name: returned.name });
    Object.assign(returned, { id: "42", name: "Other", accountId: "43" });
    returned.inLists[0] = "other";
    returned.inLists.push("extra");
    expect(structuredContent).toStrictEqual(expected);
  });

  const entrances = [
    ...cases.map(({ tool, input }) => ({
      name: tool,
      check: async (message: string) => {
        await expect(callTool(tool, input(original))).rejects.toThrow(new Error(message));
      },
    })),
    {
      name: "contact finder",
      check: async (message: string) => {
        const data = new FormData();
        data.set("email", email);
        expect(await findContactByEmailAction(data)).toEqual({ status: "error", message });
      },
    },
    {
      name: "facade list search",
      check: async (message: string) => {
        await expect(crmFacade.list.search({ query: "" })).rejects.toThrow(new Error(message));
      },
    },
  ];

  for (const { name, check } of entrances) {
    // red-first-pin: refuses provider id
    it.each([" ", "\t", "p-\ud800", 7])(`${name} refuses provider id %j before touching the provider`, async (providerId) => {
      const crm = provider();
      resolveChosenProvider.mockReturnValue({ kind: "chosen", providerId });
      const get = vi.fn(() => undefined);
      activate(new Proxy(crm, { get }), undefined, providerId as string);
      await check(CRM_PROVIDER_ERRORS.unusableProviderId);
      expect(get).not.toHaveBeenCalled();
      for (const member of Object.values(crm)) expect(member).not.toHaveBeenCalled();
      expect(saveObject).not.toHaveBeenCalled();
      expect(enqueueJob).not.toHaveBeenCalled();
    });

    // red-first-pin: stops at describeWorkspace
    it.each([" ", 7, null, "ws-\ud800"])(`${name} stops at describeWorkspace for workspace id %j`, async (workspaceId) => {
      const crm = provider({ describeWorkspace: vi.fn(async () => ({ workspaceId })) });
      activate(crm);
      const reason = workspaceId === "ws-\ud800" ? "the workspace id cannot be encoded" : "its answer names none";
      await check(CRM_PROVIDER_ERRORS.workspaceUnknown(ONE, reason));
      expect(crm.describeWorkspace).toHaveBeenCalledOnce();
      for (const member of CRM_FACADE_MEMBERS) expect(crm[member]).not.toHaveBeenCalled();
      expect(saveObject).not.toHaveBeenCalled();
      expect(enqueueJob).not.toHaveBeenCalled();
    });
  }

  it.each([recordId({ providerId: TWO, workspaceId: "ws-1" }, "99"), "99"])(
    "the facade drops id %j from create fields and update patches",
    async (id) => {
      const crm = provider({ createList: vi.fn(async () => list) });
      activate(crm);
      const fields = () => ({ name: "Test", id } as { name: string });
      await crmFacade.contact.create(fields());
      await crmFacade.contact.update({ id: original.contact, patch: fields() });
      await crmFacade.account.create(fields());
      await crmFacade.account.update({ id: original.account, patch: fields() });
      const listFields = { name: "Group", slug: "group", objectType: "contact" } as const;
      await crmFacade.list.create({ ...listFields, id } as typeof listFields);

      expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Test" }]]);
      expect(crm.updateContact.mock.calls).toStrictEqual([[{ id: "7", patch: { name: "Test" } }]]);
      expect(crm.createAccount.mock.calls).toStrictEqual([[{ name: "Test" }]]);
      expect(crm.updateAccount.mock.calls).toStrictEqual([[{ id: "8", patch: { name: "Test" } }]]);
      expect(crm.createList.mock.calls).toStrictEqual([[listFields]]);
    },
  );

  it("searches and email lookup discard undeclared ids", async () => {
    const crm = provider({
      searchContacts: vi.fn(async () => []),
      searchAccounts: vi.fn(async () => []),
      searchLists: vi.fn(async () => []),
    });
    activate(crm);
    const input = { query: "Test", limit: 2, email, id: "7", objectType: "contact" } as const;
    await crmFacade.contact.search(input);
    await crmFacade.account.search(input);
    await crmFacade.contact.findByEmail(input);
    await crmFacade.list.search(input);
    expect(crm.searchContacts.mock.calls).toStrictEqual([[{ query: "Test", limit: 2 }]]);
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Test", limit: 2 }]]);
    expect(crm.findContactByEmail.mock.calls).toStrictEqual([[{ email }]]);
    const query = { query: "Test", objectType: "contact" };
    expect(crm.searchLists.mock.calls).toStrictEqual([[query]]);
  });

  it("the facade passes only declared list membership fields", async () => {
    const crm = provider({ getListMembers: vi.fn(async () => members) });
    activate(crm);
    const input = { listId: original.list, objectId: original.contact, objectType: "contact", extra: "x" } as const;
    await crmFacade.list.memberAdd(input);
    await crmFacade.list.memberRemove(input);
    await crmFacade.list.membersGet({ ...input, limit: 2 });
    const expected = { listId: "9", objectId: "7", objectType: "contact" };
    expect(crm.addListMember.mock.calls).toStrictEqual([[expected]]);
    expect(crm.removeListMember.mock.calls).toStrictEqual([[expected]]);
    expect(crm.getListMembers.mock.calls).toStrictEqual([[{ listId: "9", limit: 2 }]]);
  });

  for (const { tool, method, input, fields, result, answer } of cases) {
    it(`${tool} uses provider numbers internally and returns tool ids`, async () => {
      const crm = provider({ [method]: vi.fn(async () => result) });
      activate(crm);
      expect((await callTool(tool, input(original))).structuredContent).toStrictEqual(answer);
      expect(crm[method].mock.calls).toEqual([[input(bare)]]);
      for (const member of CRM_FACADE_MEMBERS) if (member !== method) expect(crm[member], member).not.toHaveBeenCalled();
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
      it(`${tool} refuses a malformed accountId of the returned contact`, async () => {
        activate(provider({ [method]: vi.fn(async () => ({ ...contact, id: "42", accountId: 8 })) }));
        await expect(callTool(tool, input(original))).rejects.toThrow("The CRM returned an unusable record id.");
        expect(saveObject).not.toHaveBeenCalled();
        expect(enqueueJob).not.toHaveBeenCalled();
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
    expectWrites(crm, { createContact: [input] });
  });

  // red-first-pin: preserves missing records
  it("preserves missing records", async () => {
    activate();
    for (const { tool, input } of cases.filter(({ method }) =>
      ["getContact", "getAccount", "getList", "findContactByEmail"].includes(method))) {
      expect((await callTool(tool, input(original))).structuredContent).toBeNull();
    }
  });
});
