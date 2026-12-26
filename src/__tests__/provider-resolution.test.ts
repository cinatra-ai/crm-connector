// The facade holds no fixed provider id: it asks the host which CRM provider is
// chosen (`ctx.capabilities.resolveChosenProvider`), takes that provider from
// the resolved `crm-provider` list, checks its shape, and raises an error that
// tells the administrator what to do in every other case. Provider package
// names below are made up.

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

import { crmFacade } from "../facade";
import { register } from "../register";
import {
  CRM_FACADE_MEMBERS,
  CRM_PROVIDER_ERRORS,
  _resetCrmDepsForTests,
  resolveChosenCrmProviderWithId,
} from "../deps";
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

type Chosen = { kind: "chosen"; providerId: string } | { kind: "none" } | { kind: "ambiguous" };
type ProviderRecord = { packageName: string; impl: unknown };

const CHOSEN_PACKAGE = "@example/crm-provider-one";
const OTHER_PACKAGE = "@example/crm-provider-two";

function fullImpl(overrides: Record<string, unknown> = {}) {
  const impl: Record<string, unknown> = Object.fromEntries(
    CRM_FACADE_MEMBERS.map((member) => [member, vi.fn(async () => null)]),
  );
  return { ...impl, ...overrides };
}

/** A ctx with the real registry contract; `chosen: undefined` = a host without the method. */
function makeCtx(opts: { chosen?: Chosen; providers: ProviderRecord[] }) {
  const registry = new Map<string, ProviderRecord[]>();
  const resolveChosenProvider = opts.chosen ? vi.fn(() => opts.chosen as Chosen) : undefined;
  const ctx = {
    capabilities: {
      registerProvider: (capability: string, provider: ProviderRecord) => {
        registry.set(capability, [...(registry.get(capability) ?? []), provider]);
      },
      resolveProviders: (capability: string) =>
        capability === "crm-provider" ? opts.providers : (registry.get(capability) ?? []),
      ...(resolveChosenProvider ? { resolveChosenProvider } : {}),
    },
    get authSession() {
      return { getActor: vi.fn(async () => null) };
    },
    get jobs() {
      return { enqueue: vi.fn(async () => ({ id: "job-1" })) };
    },
  };
  return { ctx: ctx as unknown as ExtensionHostContext, resolveChosenProvider };
}

/** The facade throws synchronously when it cannot resolve a provider; callers `await` it. */
const call = async (fn: () => unknown) => fn();

beforeEach(() => {
  _resetCrmDepsForTests();
});

describe("the CRM facade asks the host for the chosen provider", () => {
  it("chosen and present: calls that provider's implementation, asking for the crm-provider capability", async () => {
    const searchContacts = vi.fn(async () => [{ id: "c1", name: "Ada" }]);
    const { ctx, resolveChosenProvider } = makeCtx({
      chosen: { kind: "chosen", providerId: CHOSEN_PACKAGE },
      providers: [
        { packageName: OTHER_PACKAGE, impl: fullImpl({ searchContacts: vi.fn() }) },
        { packageName: CHOSEN_PACKAGE, impl: fullImpl({ searchContacts }) },
      ],
    });
    register(ctx);
    const found = await crmFacade.contact.search({ query: "ada" });
    expect(found).toEqual([{ id: "crm:%40example%2Fcrm-provider-one::c1", name: "Ada" }]);
    expect(searchContacts).toHaveBeenCalledWith({ query: "ada" });
    expect(resolveChosenProvider).toHaveBeenCalledWith("crm-provider");
  });

  it("asks again on every call (a changed choice takes effect without a restart)", async () => {
    const first = vi.fn(async () => null);
    const second = vi.fn(async () => null);
    let current = CHOSEN_PACKAGE;
    const resolveChosenProvider = vi.fn(() => ({ kind: "chosen", providerId: current }) as Chosen);
    const providers = [
      { packageName: CHOSEN_PACKAGE, impl: fullImpl({ getAccount: first }) },
      { packageName: OTHER_PACKAGE, impl: fullImpl({ getAccount: second }) },
    ];
    const { ctx } = makeCtx({ chosen: { kind: "none" }, providers });
    (ctx.capabilities as unknown as { resolveChosenProvider: unknown }).resolveChosenProvider =
      resolveChosenProvider;
    register(ctx);
    await crmFacade.account.get({ id: "crm:%40example%2Fcrm-provider-one::a" });
    current = OTHER_PACKAGE;
    await crmFacade.account.get({ id: "crm:%40example%2Fcrm-provider-two::b" });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("chosen but not in the resolved list: raises the 'not among the active providers' error", async () => {
    const { ctx } = makeCtx({
      chosen: { kind: "chosen", providerId: CHOSEN_PACKAGE },
      providers: [{ packageName: OTHER_PACKAGE, impl: fullImpl() }],
    });
    register(ctx);
    const expected = CRM_PROVIDER_ERRORS.notResolved(CHOSEN_PACKAGE);
    await expect(call(() => crmFacade.contact.get({ id: "crm:%40example%2Fcrm-provider-one::c1" }))).rejects.toThrow(expected);
    expect(expected).toBe(
      `[crm-connector] the chosen CRM provider "${CHOSEN_PACKAGE}" is not among the active ` +
        `providers of the "crm-provider" capability. ` +
        `An administrator must activate that provider extension again, or choose another CRM provider.`,
    );
  });

  it("none: raises the 'no CRM provider is installed' error", async () => {
    const { ctx } = makeCtx({ chosen: { kind: "none" }, providers: [] });
    register(ctx);
    await expect(call(() => crmFacade.list.search({ query: "" }))).rejects.toThrow(
      "[crm-connector] no CRM provider is installed. " +
        "An administrator must install and activate a CRM provider extension.",
    );
  });

  it("ambiguous: raises the 'several installed and none chosen' error", async () => {
    const { ctx } = makeCtx({
      chosen: { kind: "ambiguous" },
      providers: [
        { packageName: CHOSEN_PACKAGE, impl: fullImpl() },
        { packageName: OTHER_PACKAGE, impl: fullImpl() },
      ],
    });
    register(ctx);
    await expect(call(() => crmFacade.account.search({ query: "x" }))).rejects.toThrow(
      "[crm-connector] several CRM providers are installed and none is chosen. " +
        "An administrator must choose one CRM provider for this instance, or remove the others.",
    );
  });

  it("method absent (older host): raises the 'host too old' error and never falls back to a provider", async () => {
    const searchContacts = vi.fn();
    const { ctx } = makeCtx({
      providers: [{ packageName: CHOSEN_PACKAGE, impl: fullImpl({ searchContacts }) }],
    });
    register(ctx);
    await expect(call(() => crmFacade.contact.search({ query: "x" }))).rejects.toThrow(
      "[crm-connector] cannot tell which CRM provider is chosen: this host is too old " +
        "(it does not offer resolveChosenProvider, SDK ABI 2.6.0). " +
        "An administrator must update the host to a version that offers it.",
    );
    expect(searchContacts).not.toHaveBeenCalled();
  });

  it("implementation shape wrong: raises the 'does not implement the contract' error naming the missing members", async () => {
    const impl = fullImpl();
    delete impl.createList;
    impl.getContact = "not a function";
    const { ctx } = makeCtx({
      chosen: { kind: "chosen", providerId: CHOSEN_PACKAGE },
      providers: [{ packageName: CHOSEN_PACKAGE, impl }],
    });
    register(ctx);
    await expect(call(() => crmFacade.list.create({ slug: "s", name: "n", objectType: "contact" }))).rejects.toThrow(
      `[crm-connector] the chosen CRM provider "${CHOSEN_PACKAGE}" does not implement the CRM ` +
        `provider contract (missing: getContact, createList). ` +
        `An administrator must update that provider extension or choose another CRM provider.`,
    );
  });

  it("a provider that is not an object is a wrong shape too", () => {
    const { ctx } = makeCtx({
      chosen: { kind: "chosen", providerId: CHOSEN_PACKAGE },
      providers: [{ packageName: CHOSEN_PACKAGE, impl: null }],
    });
    expect(() => resolveChosenCrmProviderWithId(ctx.capabilities)).toThrow(/does not implement the CRM provider contract/);
  });

  it("the facade fails loud (never a fixed provider) when the connector's deps are not bound", async () => {
    await expect(call(() => crmFacade.contact.get({ id: "crm:%40example%2Fcrm-provider-one::c1" }))).rejects.toThrow(/host runtime deps not registered/);
  });
});
