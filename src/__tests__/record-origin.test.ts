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
const EIGHT = "crm:%40example%2Fcrm-provider-one:ws-1:8";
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

/** No write reached this provider. `order` also holds the writes of a provider whose member cannot be read again. */
function expectNoWrite(crm?: Record<string, unknown>) {
  expect(order).not.toContain("write");
  if (crm) for (const member of WRITING) expect(crm[member], member).not.toHaveBeenCalled();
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
    expect(crm.createContact.mock.calls).toStrictEqual([[{
      name: "Ada", email: "ada@example.org", title: "Engineer",
      linkedinUrl: "https://example.org/ada", accountId: "7",
    }]]);
  });

  it.each([
    { fields: { fullName: " ", firstName: " Ada ", lastName: " Lovelace " }, name: "Ada Lovelace" },
    { fields: { firstName: " ", email: " ada@example.org " }, name: "ada@example.org" },
    { fields: { lastName: " Lovelace ", email: "ada@example.org" }, name: "Lovelace" },
  ])("uses the contact name fallback $name", async ({ fields, name }) => {
    const crm = provider();
    activate(crm);
    await callTool("crm_contact_create", { recordJson: contact(fields) });
    expect(crm.createContact).toHaveBeenCalledWith(expect.objectContaining({ name }));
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
    expect(crm.updateContact.mock.calls).toStrictEqual([[{ id: "7", patch: { title: "CEO" } }]]);
    expect(crm.updateAccount.mock.calls).toStrictEqual([[{ id: "7", patch: { name: "Example" } }]]);
    // A change looks no company up.
    expect(crm.searchAccounts).not.toHaveBeenCalled();
  });

  it.each([
    ["an email", { email: " ada@example.org " }, { email: "ada@example.org" }],
    ["an email and one part of the name", { firstName: "Ada", email: "ada@example.org" }, { email: "ada@example.org" }],
    ["both parts of the name", { firstName: " Ada ", lastName: " Lovelace " }, { name: "Ada Lovelace" }],
    ["a company", { companyName: "Example", companyCrmId: ` ${EIGHT} ` }, { accountId: "8" }],
    ["a title and a company", { jobTitle: "CEO", companyCrmId: EIGHT }, { title: "CEO", accountId: "8" }],
  ])("changes nothing else on a contact when the item holds %s", async (_what, fields, patch) => {
    const crm = provider();
    activate(crm);
    await callTool("crm_contact_update", { ...item, recordJson: contact({ crmId: SEVEN, ...fields }) });
    expect(crm.updateContact.mock.calls).toStrictEqual([[{ id: "7", patch }]]);
  });

  it("changes only the domain of a company when the item holds no name", async () => {
    const crm = provider();
    activate(crm);
    await callTool("crm_account_update", { ...item, recordJson: company({ crmId: SEVEN, name: " ", domain: " example.org " }) });
    expect(crm.updateAccount.mock.calls).toStrictEqual([[{ id: "7", patch: { domainName: "example.org" } }]]);
  });

  it("uses the company domain as a fallback name", async () => {
    const crm = provider();
    activate(crm);
    await callTool("crm_account_create", {
      ...item, recordJson: company({ name: " ", domain: " example.org ", apolloOrganizationId: "ignored" }),
    });
    expect(crm.createAccount.mock.calls).toStrictEqual([[{ name: "example.org", domainName: "example.org" }]]);
  });

  const NO_COMPANY_ID = /^The item names a company but holds no CRM ID \(companyCrmId\) of it, so nothing was written\.$/;
  const rejected: [string, object, RegExp][] = [
    ["crm_account_create", item, /no text \(recordJson\)/],
    ["crm_account_create", { ...item, name: "A" }, /no text \(recordJson\)/],
    ["crm_contact_create", { artifactId: "item", name: "A" }, /no text \(recordJson\)/],
    ["crm_account_update", { representationRevisionId: "revision", id: SEVEN, patch: { name: "A" } }, /no text \(recordJson\)/],
    ["crm_contact_update", { ...item, id: SEVEN, patch: { name: "A" } }, /no text \(recordJson\)/],
    ["crm_account_update", { recordJson: company({ name: "A" }) }, /no CRM ID .* company to update/],
    ["crm_contact_update", { recordJson: contact({ fullName: "A", crmId: " " }) }, /no CRM ID .* contact to update/],
    ["crm_contact_update", { recordJson: contact({ fullName: "A", crmId: 7 }) }, /crmId is not text/],
    ["crm_account_create", { recordJson: company({ name: "A", crmId: SEVEN }) }, /already in the CRM/],
    ["crm_contact_create", { recordJson: contact({ fullName: "A", crmId: SEVEN }) }, /already in the CRM/],
    ["crm_account_create", { recordJson: company({ name: "A", crmId: 7 }) }, /crmId is not text/],
    ["crm_contact_create", { recordJson: contact({ fullName: "A", companyName: "Example" }) }, NO_COMPANY_ID],
    ["crm_contact_create", { recordJson: contact({ fullName: "A", companyDomain: "example.org" }) }, NO_COMPANY_ID],
    ["crm_contact_create", { recordJson: contact({ fullName: "A", companyCrmId: 7 }) }, /companyCrmId is not text/],
    ["crm_contact_create", { recordJson: "" }, /recordJson/],
    ["crm_contact_create", { recordJson: "null" }, /recordJson/],
    ["crm_contact_create", { recordJson: JSON.stringify({ kind: "contact", fullName: "A" }) }, /recordJson/],
    ["crm_account_create", { recordJson: company({ cinatraCrmRecord: 2, name: "A" }) }, /recordJson/],
    ["crm_account_create", { recordJson: contact({ name: "A" }) }, /company/],
    ["crm_contact_create", { recordJson: company({ fullName: "A" }) }, /contact/],
    ["crm_contact_create", { recordJson: contact({ jobTitle: "CEO" }) }, /name/],
    ["crm_account_create", { recordJson: company({ domain: " " }) }, /name/],
    ["crm_account_update", { recordJson: company({ crmId: SEVEN, website: "example.org" }) }, /field/],
    ["crm_contact_update", { recordJson: contact({ crmId: SEVEN, email: " " }) }, /field/],
    ["crm_contact_update", { recordJson: contact({ crmId: SEVEN, firstName: "Ada" }) }, /field/],
    ["crm_contact_update", { recordJson: contact({ crmId: SEVEN, companyCrmId: 8 }) }, /companyCrmId is not text/],
    ["crm_account_create", { recordJson: company({ name: "A" }), name: "B" }, /recordJson/],
    ["crm_contact_create", { recordJson: contact({ fullName: "A" }), email: null }, /recordJson/],
    ["crm_contact_create", { recordJson: contact({ fullName: "A" }), inLists: [] }, /recordJson/],
    ["crm_contact_update", { recordJson: contact({ fullName: "A", crmId: SEVEN }), patch: {} }, /recordJson/],
    ["crm_account_update", { recordJson: company({ name: "A", crmId: SEVEN }), patch: {} }, /recordJson/],
    ["crm_account_update", { recordJson: company({ name: "A", crmId: SEVEN }), id: "other" }, /recordJson/],
    ["crm_contact_create", { recordJson: contact({ fullName: "A" }), accountId: SEVEN }, /recordJson/],
  ];
  // Fields that are no argument of the tool are refused too, not dropped unseen.
  const BESIDE = { email: "b@example.org", title: "CEO", domainName: "example.org", workspace: "other" };
  for (const kind of ["contact", "account"]) {
    for (const action of ["create", "update"]) {
      const fields = { name: "A", fullName: "A", ...(action === "update" && { crmId: SEVEN }) };
      const recordJson = kind === "contact" ? contact(fields) : company(fields);
      for (const [key, value] of Object.entries(BESIDE)) {
        rejected.push([`crm_${kind}_${action}`, { ...item, recordJson, [key]: value }, /recordJson cannot be combined/]);
        rejected.push([`crm_${kind}_${action}`, { ...item, [key]: value }, /no text \(recordJson\)/]);
      }
    }
  }
  it.each(rejected)("%s refuses %j before writing", async (tool, input, reason) => {
    const crm = provider();
    activate(crm);
    const result = callTool(tool, input);
    await expect(result).rejects.toThrow(reason);
    await expect(result).rejects.toThrow(/nothing was written/);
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

  it("goes to the one company with this name and this web address", async () => {
    const crm = holding(
      { id: "1", name: "Example", domainName: "example.com" },
      { id: "2", name: "Example Labs", domainName: "labs.example.org" },
      { id: "3", name: "Example", domainName: null },
      { id: "8", name: "Example", domainName: "example.org" },
    );
    activate(crm);
    const { structuredContent } = await call(" Example ", "example.org");
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Example", limit: 200 }]]);
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "8" }]]);
    expect(structuredContent).toEqual({ id: SEVEN, name: "Ada" });
    expect(saveObject).not.toHaveBeenCalled();
    expect(resolveChosenProvider).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["workspace", "write"]);
  });

  it.each([
    ["example.org", "https://www.example.org/"],
    ["https://WWW.Example.org:8443/about?x=1#team", "example.org"],
    ["http://example.org", "https://EXAMPLE.ORG/en"],
    ["www.example.org?a", "Example.org#b"],
    ["münchen.example", "https://xn--mnchen-3ya.example"],
  ])("compares the host alone: %s is %s", async (reviewed, held) => {
    const crm = holding({ id: "8", name: " Example ", domainName: held });
    activate(crm);
    await call("Example", reviewed);
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "8" }]]);
  });

  const BAD_HOSTS = [
    "org", "example.o", "example.o1", "example.1a", "example.12", "example.org.", "example.-org", "example.org-", "example.o-g",
    "ex_ample.org", "//example.org", "example.org:80a", "example.xn--",
    // Every part that is not compared has to be valid as well.
    "example.org:65536", "https://example.org:99999999999999999999/x", "https://example.org:-1", "ftp://example.org", "mailto://example.org", "acme.web://example.org", "acme.web:/example.org", "example.org:", "javascript://example.org/x",
    "-example.org", "example-.org", "a.-b.org", "a.b-.org", "a".repeat(64) + ".org", "example." + "a".repeat(64), ("a".repeat(50) + ".").repeat(5) + "org", "example.org/a\u0000b",
  ];
  it.each([
    ["a.bc", "a.bc"], ["3m.com", "3M.com"], ["a-b.example", "A-B.example"], ["1.2.example", "1.2.example"], ["example。org", "example.org"],
    ["example.org:65535", "https://example.org:"], ["example.org:0080", "http://example.org:0"], ["a".repeat(63) + ".org", "a".repeat(63) + ".ORG:443"], ["a--b.org", "a--b.org"],
    ["пример.рф", "xn--e1afmkfd.xn--p1ai"], ["MÜNCHEN.example", "mu\u0308nchen.example"], ["www.münchen.example", "xn--mnchen-3ya.example"],
  ])("takes the host name %s, held as %s", async (reviewed, held) => {
    const crm = holding({ id: "8", name: "Example", domainName: held });
    activate(crm);
    await call("Example", reviewed);
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "8" }]]);
  });

  it.each([
    ["straße.example", "strasse.example"], ["ı.example", "i.example"], ["münchen.example", "munchen.example"],
  ])("the hosts %s and %s stay two hosts", async (reviewed, held) => {
    const crm = holding({ id: "8", name: "Example", domainName: held });
    activate(crm);
    await expect(call("Example", reviewed)).rejects.toThrow(/is not in the CRM/);
    expectNoWrite(crm);
  });

  // Between their ends names are compared as they are written, so no rule about letters can make two companies one.
  it.each([
    ["I", "ı"], ["Example", "EXAMPLE"], ["Straße", "Strasse"], ["Café", "Cafe\u0301"], ["ος", "οσ"], ["Example Labs", "Example  Labs"], ["Example Labs", "Example\tLabs"],
    ["Example", "Exam\u00adple"], ["Müller", "Muller"], ["Example", "Example Labs"],
  ])("the names %s and %s are two names, and two companies at one web address are refused", async (a, b) => {
    for (const [reviewed, held] of [[a, b], [b, a]]) {
      const crm = holding({ id: "8", name: held, domainName: "example.org" });
      activate(crm);
      await expect(call(reviewed, "example.org")).rejects.toThrow(/has another name in the CRM/);
      expectNoWrite(crm);
      const both = holding({ id: "8", name: a, domainName: "example.org" }, { id: "9", name: b, domainName: "www.example.org" });
      activate(both);
      await expect(call(reviewed, "example.org")).rejects.toThrow(/several companies in the CRM share/);
      expectNoWrite(both);
    }
  });
  // White space at the ends is no part of a name, in the item and in the CRM. The CRM is asked for the bare name.
  it.each([
    ["Example", "Example\t"], ["Example\n", "Example"], ["\tExample ", " \r\nExample\u00a0"],
  ])("the names %j and %j are one name", async (reviewed, held) => {
    const crm = holding({ id: "8", name: held, domainName: "example.org" });
    activate(crm);
    await call(reviewed, "example.org");
    expect(crm.searchAccounts.mock.calls).toStrictEqual([[{ query: "Example", limit: 200 }]]);
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "8" }]]);
  });

  const one = { id: "8", name: "Example", domainName: "example.org" };
  it.each<[string, string, string, object[], RegExp]>([
    ["no company is found", "Example", "example.org", [], /is not in the CRM/],
    ["only the name is the same", "Example", "example.org", [{ ...one, domainName: "example.com" }], /is not in the CRM/],
    ["only the web address is the same", "Example", "example.org", [{ ...one, name: "Example Labs" }], /has another name in the CRM/],
    ["the CRM holds a subdomain", "Example", "example.org", [{ ...one, domainName: "shop.example.org" }], /is not in the CRM/],
    ["neither has a valid web address", "Example", "http://", [{ ...one, domainName: "http://" }], /has no valid web address/],
    ["both web addresses are broken", "Example", "http:/one.org", [{ ...one, domainName: "http:/two.org" }], /has no valid web address/],
    // Neither a placeholder nor an IP address names a company, in whatever form it is written.
    ...["n/a", "n.a", "unknown", "-", "123", "1.2", "0x7f.1", "1.0x7f", "https://1.2/x", "[2001:db8::1]", "１２３", "a%2eb", "ada@example.org", "exa mple.org",
      // An email address may have a host-like start and one of these signs before its "@".
      "ada.example?x@example.com", "ada.example#x@example.com", "ada.example/x@example.com", " www.ada.example?@example.com ", "ada.example?x＠example.com", "ada.example?x\ufe6bexample.com",
      // White space inside, as between two addresses.
      "example.org/ or other.org", "https://example.org/ https://other.org/", "example.org?\tother.org", "example..org", ".org", "www.org", "https://https://example.org",
      ...BAD_HOSTS]
      .map((text): [string, string, string, object[], RegExp] => [`both hold ${text}`, "Example", text, [{ ...one, domainName: text }], /has no valid web address/]),
    ["two companies are the same", "Example", "example.org", [one, { ...one, id: "9" }], /several companies in the CRM share/],
    ["the answer may be cut off", "Example", "example.org", [one, ...Array.from({ length: 199 }, (_, i) => ({ id: `x${i}`, name: `Example ${i}` }))], /too many companies/],
    ["the company has no usable ID", "Example", "example.org", [{ ...one, id: "" }], /no usable ID/],
  ])("writes nothing when %s", async (_what, name, domain, found, why) => {
    const crm = holding(...found);
    activate(crm);
    const failure = await call(name, domain).catch((err: Error) => err.message);
    expect(failure).toMatch(why);
    expect(failure).toMatch(/^The company of this contact [A-Za-z ]+, so nothing was written\.$/);
    expectNoWrite(crm);
  });

  it("a web address with a scheme may hold an @ behind its host", async () => {
    const crm = holding({ id: "8", name: "Example", domainName: "https://example.org/@example" });
    activate(crm);
    await call("Example", "example.org");
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "8" }]]);
  });

  // A provider's value may throw when it is read. Its own words go nowhere, as those of a failed search.
  it.each(["id", "name", "domainName"])("a company of the CRM whose %s cannot be read is refused in fixed words", async (field) => {
    const broken = () => { throw new Error("made-up"); };
    const lookup = "could not be looked up in the CRM";
    for (const [value, why] of [
      [{ get: broken }, lookup],
      [{ value: { trim: broken, toString: broken, [Symbol.toPrimitive]: broken } }, field === "id" ? "has no usable ID in the CRM" : lookup],
    ] as const) {
      const crm = holding(Object.defineProperty({ id: "8", name: "Example", domainName: "example.org" }, field, { ...value, enumerable: true }));
      activate(crm);
      const failure = await call("Example", "example.org").then(() => "written", (err: Error) => inspect(err));
      expect(failure).not.toContain("made-up");
      expect(failure.split("\n")[0]).toBe(`Error: The company of this contact ${why}, so nothing was written.`);
      expectNoWrite(crm);
    }
  });

  // An address may stand in the name too. It is put together here, so that no address with a password is in the file.
  const PRIVATE = [["https://ada", "made-up"].join(":") + "@example.org/", "https://example.org/x?signature=made-up", "https://example.org/#made-up", "made-up"];
  // What has to happen for each answer of the CRM below, in this order.
  const NO_ADDRESS = Array(6).fill("has no valid web address");
  const HALF = Array(6).fill("The item names a company but holds no CRM ID (companyCrmId) of it, so nothing was written.");
  const SAME = ["is not in the CRM", "written", "has a web address that several companies in the CRM share", "has another name in the CRM", "has no usable ID in the CRM", "has a name that too many companies in the CRM share"];
  const OTHER_NAME = [SAME[0], SAME[3], SAME[2], SAME[3], SAME[3], SAME[5]];
  const NOT_FOUND = [...Array(5).fill(SAME[0]), SAME[5]];
  const VALID = [SAME, SAME, OTHER_NAME, HALF, HALF];
  const INVALID = [NO_ADDRESS, NOT_FOUND, NO_ADDRESS, HALF, HALF];
  it.each([[PRIVATE[0], INVALID], [PRIVATE[1], VALID], [PRIVATE[2], VALID], [PRIVATE[3], INVALID]] as [string, string[][]][])(
    "no refusal holds a value of the item or of the CRM (%#)", async (value, expected) => {
      const one = { id: "8", name: value, domainName: value };
      const answers = [[], [one], [one, { ...one, id: "9" }], [{ ...one, name: "made-up too" }], [{ ...one, id: "" }], Array.from({ length: 200 }, () => one)];
      const outcomes: string[][] = [];
      for (const [name, domain] of [[value, value], [value, "example.org"], ["Example", value], [value, ""], ["", value]]) {
        const row: string[] = [];
        for (const found of answers) {
          order.length = 0;
          const crm = holding(...found);
          activate(crm);
          const failure = await call(name, domain).then(() => null, (err: Error) => err);
          if (failure) expectNoWrite(crm);
          else expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "8" }]]);
          // The whole error: its text, its stack and a cause.
          if (failure) expect(inspect(failure)).not.toContain("made-up");
          row.push(failure ? failure.message.replace(/^The company of this contact (.+), so nothing was written\.$/, "$1") : "written");
        }
        outcomes.push(row);
      }
      expect(outcomes).toStrictEqual(expected);
    });

  // Everything before the write is one lookup: the connection to the provider is a part of it.
  const secretText = () => { throw new Error("made-up"); };
  it.each<[string, () => object | void]>([
    ["the member that searches cannot be read", () => Object.defineProperty(holding(one), "searchAccounts", { get: secretText })],
    ["the member that writes cannot be read", () => Object.defineProperty(holding(one), "createContact", { get: secretText })],
    ...["searchAccounts", "createContact"].map((member): [string, () => object] => [`${member} can be read only once`, () => {
      let reads = 0;
      const crm = holding(one);
      const work = crm[member];
      return Object.defineProperty(crm, member, { get: () => (reads++ ? secretText() : work) });
    }]),
    ["the provider cannot name its workspace", () => ({ ...holding(one), describeWorkspace: secretText })],
    ["the workspace has no readable ID", () => ({ ...holding(one), describeWorkspace: async () => Object.defineProperty({}, "workspaceId", { get: secretText }) })],
    ["the chosen provider cannot be read", () => { resolveChosenProvider.mockImplementationOnce(secretText); }],
  ])("writes nothing and says so in fixed words when %s", async (_what, make) => {
    activate(holding(one));
    const crm = make();
    if (crm) activate(crm as never);
    const failure = await call("Example", "example.org").then(() => null, (err: Error) => err);
    expect(failure?.message).toBe("The company of this contact could not be looked up in the CRM, so nothing was written.");
    expect(inspect(failure)).not.toContain("made-up");
    expectNoWrite();
  });

  it("writes as a method of the provider", async () => {
    const crm = { ...holding(one), createContact: vi.fn(async function (this: unknown) { return { id: this === crm ? "7" : "", name: "Ada" }; }) };
    activate(crm as never);
    expect((await call("Example", "example.org")).structuredContent).toEqual({ id: SEVEN, name: "Ada" });
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "8" }]]);
  });

  it("does not call a failed write a failed lookup", async () => {
    const crm = { ...holding(one), createContact: vi.fn(async () => { throw new Error("the write failed"); }) };
    activate(crm as never);
    await expect(call("Example", "example.org")).rejects.toThrow(/^the write failed$/);
  });

  it("a similar company without a readable address stops nobody", async () => {
    const crm = holding({ id: "9", name: "Example Labs", domainName: "n/a" }, { id: "8", name: "Example", domainName: "example.org" });
    activate(crm);
    await call("Example", "example.org");
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "8" }]]);
  });

  it("writes nothing when the CRM cannot be asked, and keeps the CRM's own error text to itself", async () => {
    const secret = Object.assign(new Error("connect to crm.example as key-one failed for bob@example.org"), { code: "ECONNREFUSED" });
    const crm = provider({ searchAccounts: vi.fn(async () => Promise.reject(secret)) });
    activate(crm);
    const logs = [vi.spyOn(process.stderr, "write"), vi.spyOn(process.stdout, "write"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
    const failure = await call("Example", "example.org").catch((err: Error) => err);
    const logged = logs.flatMap((log) => log.mock.calls);
    logs.forEach((log) => log.mockRestore());
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('The company of this contact could not be looked up in the CRM, so nothing was written.');
    expect(inspect(failure)).not.toMatch(/key-one|bob@|ECONNREFUSED/);
    expect(logged).toStrictEqual([]);
    expectNoWrite(crm);
  });

  it("asks for no company when the item holds its CRM ID, or names none", async () => {
    const crm = holding(one);
    activate(crm);
    await call("Example", "example.org", { companyCrmId: SEVEN });
    await call(" ", "");
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada", accountId: "7" }], [{ name: "Ada" }]]);
  });

  it("does not take a company from a direct call", async () => {
    const crm = holding(one);
    activate(crm);
    await callTool("crm_contact_create", { name: "Ada", company: { name: "Example", domainName: "example.org" } });
    expect(crm.searchAccounts).not.toHaveBeenCalled();
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada" }]]);
  });
});

describe("a direct call of a record write", () => {
  it.each([
    ["crm_account_create", {}], ["crm_contact_create", { email: "ada@example.org" }], ["crm_account_update", { patch: { name: "A" } }],
    ["crm_contact_update", { id: SEVEN }], ["crm_contact_update", { patch: {} }],
  ])("%s still needs its required fields: %j", async (tool, input) => {
    activate();
    await expect(callTool(tool, input)).rejects.toThrow();
    expect(resolveChosenProvider).not.toHaveBeenCalled();
  });

  it("still leaves out a field the tool does not know", async () => {
    const crm = provider();
    activate(crm);
    await callTool("crm_contact_create", { name: "Ada", nickname: "A" });
    await callTool("crm_account_update", { id: SEVEN, patch: { name: "Example" }, nickname: "A" });
    expect(crm.createContact.mock.calls).toStrictEqual([[{ name: "Ada" }]]);
    expect(crm.updateAccount.mock.calls).toStrictEqual([[{ id: "7", patch: { name: "Example" } }]]);
  });
});

describe("a written contact or company names its CRM", () => {
  it.each(WRITES)("%s answers with the scoped id, saves no entry and queues no job", async (tool, input) => {
    // Everything a save needs is there: a caller, the host's store and its queue.
    const { registry } = activate();
    const { structuredContent } = await callTool(tool, input);
    expect(structuredContent).toMatchObject({ id: SEVEN });
    expect(order).toEqual(["workspace", "write"]);
    expect(saveObject).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
    expect(registry.has("crm-pointer-writer")).toBe(false);
  });

  it.each(WRITES)("%s finds the provider once and learns the workspace before it writes", async (tool, input) => {
    // A second look would find another choice: the id would name a CRM that does not hold the record.
    resolveChosenProvider
      .mockReturnValueOnce({ kind: "chosen", providerId: ONE })
      .mockReturnValue({ kind: "chosen", providerId: TWO });
    activate();
    const { structuredContent } = await callTool(tool, input);
    expect(resolveChosenProvider).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["workspace", "write"]);
    expect(structuredContent).toMatchObject({ id: SEVEN });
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

  it("names the provider alone when the provider has no member that names a workspace", async () => {
    activate(provider({ describeWorkspace: undefined }));
    const { structuredContent } = await callTool("crm_contact_create", { name: "Ada" });
    expect(structuredContent).toEqual({ id: "crm:%40example%2Fcrm-provider-one::7", name: "Ada" });
  });

  it.each([
    ["fails", vi.fn(async () => Promise.reject(new Error("upstream HTTP 503"))), /the question failed/],
    ["has an answer that is empty", vi.fn(async () => null), /names none/],
  ])("writes nothing and says why when the question for the workspace %s", async (_case, describeWorkspace, why) => {
    const crm = provider({ describeWorkspace });
    activate(crm);
    const failure = await callTool("crm_contact_create", { name: "Ada" }).catch((err: Error) => err.message);
    expect(failure).toMatch(/nothing was written/);
    expect(failure).toMatch(/Try again/);
    expect(failure).toMatch(why);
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
    const failure = await callTool("crm_contact_create", { name: "Ada" }).catch((err: Error) => err);
    const logged = log.mock.calls.map(([line]) => String(line)).join("");
    log.mockRestore();
    expect((failure as Error).message).toMatch(/nothing was written.*the question failed/);
    expect(inspect(failure)).not.toContain("not-for-callers");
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
    await expect(crmFacade.contact.search(input)).rejects.toThrow();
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
    expect(crm.searchContacts).toHaveBeenCalledWith({ query: "Test", limit: 2 });
    expect(crm.searchAccounts).toHaveBeenCalledWith({ query: "Test", limit: 2 });
    expect(crm.findContactByEmail).toHaveBeenCalledWith({ email });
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
    expect(crm.createContact).toHaveBeenCalledWith(input);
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
