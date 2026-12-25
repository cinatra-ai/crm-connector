// ---------------------------------------------------------------------------
// @cinatra-ai/crm-connector — host dependency injection singleton.
//
// Host dependency injection keeps the crm connector decoupled from
// host-internal modules (`@/lib/auth-session`, `@/lib/background-jobs`).
// Direct `@/` imports anchor the package to the host's src/ tree and prevent
// the package from running from `extensions/cinatra-ai/crm-connector/`; `@/`
// resolves to `src/` only inside the host.
//
// The fix (cinatra#172 Stage H1 — the P1 ctx-port adoption): the connector's
// own serverEntry `register(ctx)` adapts the GRANTED `ctx.authSession` and
// `ctx.jobs` host ports into this slot at activation. Runtime callers resolve
// the injected impls via `getCrmDeps()` on every call:
//
//   - `getActor()` — the actor summary across cookie / MCP / worker / A2A
//     contexts (`ctx.authSession.getActor()`). The find-contact server action
//     null-checks it as its auth gate (an unauthenticated caller gets the
//     action's typed `{ status: "error" }` envelope, never a Twenty call).
//   - `enqueueJob(jobName, payload, opts)` — durable background-job enqueue
//     (`ctx.jobs.enqueue`); the host's static dispatcher (`BACKGROUND_JOB_NAMES`
//     worker switch) owns the name — an unrecognised name is rejected at
//     DISPATCH time, so the literal must stay in lockstep with the host.
//
// Test compatibility: tests that exercise the action / pointer-repair paths
// call `registerCrmConnector(stubDeps)` in setup and
// `_resetCrmDepsForTests()` between describe blocks.
// ---------------------------------------------------------------------------

import type { CrmConnector } from "./contract";

/** The actor summary the host `authSession` port resolves (structural copy of
 *  the SDK `HostAuthSessionPort.getActor()` result — inlined so this module
 *  compiles against any host without an SDK import). `null` = genuinely
 *  unauthenticated (no cookie / MCP / worker / A2A actor). */
export type CrmActorSummary = {
  userId: string | null;
  organizationId: string | null;
  orgRole: string | null;
} | null;

/**
 * The narrow surface of the host that the crm connector needs at runtime:
 * actor resolution (the auth gate), background-job enqueue (pointer repair)
 * and the chosen CRM provider (the facade).
 */
export interface CrmConnectorDeps {
  /** Resolve the current actor across cookie / MCP / worker / A2A contexts.
   *  Non-throwing: resolves `null` when no trusted context carries an actor. */
  getActor: () => Promise<CrmActorSummary>;

  /** Enqueue a durable background job on the host queue. `jobName` must be a
   *  host-recognised name (see TWENTY_POINTER_REPAIR_JOB in mcp/module.ts). */
  enqueueJob: (
    jobName: string,
    payload: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) => Promise<{ id: string }>;

  /** The CRM provider the host has chosen for this instance, checked for the
   *  members the facade calls. Resolved on every call; throws an error that
   *  tells the administrator what to do when there is none (see
   *  `resolveChosenCrmProvider`). */
  resolveCrmProvider: () => CrmConnector;

  /** The same provider together with the id the host knows it by, for the tools
   *  that store which CRM took a record. Optional and separate: the slot below is
   *  shared with bundles compiled from another version of this package, so
   *  `resolveCrmProvider` keeps its answer, and a slot that an older version bound
   *  does not have this member. */
  resolveCrmProviderWithId?: () => ChosenCrmProvider;
}

/** The provider the host has chosen: the id the host knows it by, and its implementation. */
export type ChosenCrmProvider = { providerId: string; crm: CrmConnector };

// Anchor the deps slot on `globalThis` via a namespaced+versioned Symbol so the
// activation-time registration (the connector's serverEntry `register(ctx)`,
// loaded in the instrumentation compilation) and the runtime callers — which
// live in SEPARATELY-COMPILED Next.js bundles that never import the registrar
// (the find-contact "use server" action, the MCP handler bundle, the BullMQ
// worker bundle) — resolve the SAME slot. A module-local binding would leave
// those bundles' instance unregistered → getCrmDeps() would throw. (Same
// cross-compilation reason as the gmail/anthropic/wordpress-mcp deps slots.)
const CRM_DEPS_KEY = Symbol.for("@cinatra-ai/crm-connector:host-deps/v1");
type DepsHolder = { [k: symbol]: CrmConnectorDeps | null | undefined };
const _holder = globalThis as unknown as DepsHolder;

/**
 * Wire the host's runtime dependencies into the crm connector. Called once at
 * activation (the connector's serverEntry `register(ctx)`).
 *
 * Re-calling replaces the previous wiring — tests can use this to swap in
 * stubs between `describe` blocks.
 */
export function registerCrmConnector(deps: CrmConnectorDeps): void {
  _holder[CRM_DEPS_KEY] = deps;
}

/**
 * Resolve injected host deps. Throws loud if `registerCrmConnector` has not
 * been called — preferred over silent fallback because a missing registration
 * is always a boot-wiring bug.
 */
export function getCrmDeps(): CrmConnectorDeps {
  const deps = _holder[CRM_DEPS_KEY];
  if (!deps) {
    throw new Error(
      "@cinatra-ai/crm-connector: host runtime deps not registered. " +
        "The connector's serverEntry register(ctx) binds them at activation " +
        "(tests: call registerCrmConnector(stubDeps) in setup).",
    );
  }
  return deps;
}

/**
 * @internal Only for tests — clear deps so a fresh registration is required.
 */
export function _resetCrmDepsForTests(): void {
  _holder[CRM_DEPS_KEY] = null;
}

// ---------------------------------------------------------------------------
// Which CRM provider answers the facade's calls.
//
// The connector names no provider. It asks the host which provider the
// instance has chosen for the `crm-provider` capability
// (`ctx.capabilities.resolveChosenProvider`), takes that provider's
// implementation from the resolved provider list and checks that it has the
// members the caller needs. Every other outcome raises an error that tells the
// administrator what to do; nothing falls back to a fixed provider. The
// capabilities port arrives as an argument: `register(ctx)` binds a closure
// over `ctx.capabilities` into the slot above and the closure runs on every
// call. Type-only SDK import, no host import.
// ---------------------------------------------------------------------------

/** The capability the CRM provider extensions register their implementation under. */
export const CRM_PROVIDER_CAPABILITY = "crm-provider";

/** Every member the facade calls on a provider. */
export const CRM_FACADE_MEMBERS = [
  "searchContacts",
  "getContact",
  "createContact",
  "updateContact",
  "findContactByEmail",
  "searchAccounts",
  "getAccount",
  "createAccount",
  "updateAccount",
  "searchLists",
  "getList",
  "createList",
  "getListMembers",
  "addListMember",
  "removeListMember",
] as const satisfies readonly (keyof CrmConnector)[];

export type CrmProviderMember = (typeof CRM_FACADE_MEMBERS)[number];

/** The slice of the host capabilities port read here (structural, so an older
 *  host's port, without the optional method, still fits). */
export type CrmCapabilitiesPort = {
  resolveProviders(capability: string): { packageName: string; impl: unknown }[];
  resolveChosenProvider?(
    capability: string,
  ): { kind: "chosen"; providerId: string } | { kind: "none" } | { kind: "ambiguous" };
};

const ERROR_PREFIX = "[crm-connector]";

export const CRM_PROVIDER_ERRORS = {
  hostTooOld:
    `${ERROR_PREFIX} cannot tell which CRM provider is chosen: this host is too old ` +
    `(it does not offer resolveChosenProvider, SDK ABI 2.6.0). ` +
    `An administrator must update the host to a version that offers it.`,
  none:
    `${ERROR_PREFIX} no CRM provider is installed. ` +
    `An administrator must install and activate a CRM provider extension.`,
  ambiguous:
    `${ERROR_PREFIX} several CRM providers are installed and none is chosen. ` +
    `An administrator must choose one CRM provider for this instance, or remove the others.`,
  notResolved: (providerId: string) =>
    `${ERROR_PREFIX} the chosen CRM provider "${providerId}" is not among the active ` +
    `providers of the "${CRM_PROVIDER_CAPABILITY}" capability. ` +
    `An administrator must activate that provider extension again, or choose another CRM provider.`,
  wrongShape: (providerId: string, missing: readonly string[]) =>
    `${ERROR_PREFIX} the chosen CRM provider "${providerId}" does not implement the CRM ` +
    `provider contract (missing: ${missing.join(", ")}). ` +
    `An administrator must update that provider extension or choose another CRM provider.`,
  workspaceUnknown: (providerId: string, reason: string) =>
    `${ERROR_PREFIX} nothing was written: the CRM provider "${providerId}" did not say which ` +
    `workspace it is connected to (${reason}). ` +
    `Try again. If it fails again, an administrator must check the connection of that provider.`,
  boundByOlderVersion:
    `${ERROR_PREFIX} nothing was written: this connector was updated, and the running application ` +
    `still uses the older version of it. An administrator must restart the application.`,
} as const;

/**
 * The chosen CRM provider with its id, its implementation checked for `members`. Throws the
 * matching `CRM_PROVIDER_ERRORS` text for every case that is not "chosen,
 * present, and shaped as needed".
 */
export function resolveChosenCrmProviderWithId(
  capabilities: CrmCapabilitiesPort,
  members: readonly CrmProviderMember[] = CRM_FACADE_MEMBERS,
): ChosenCrmProvider {
  if (typeof capabilities.resolveChosenProvider !== "function") {
    throw new Error(CRM_PROVIDER_ERRORS.hostTooOld);
  }
  const answer = capabilities.resolveChosenProvider(CRM_PROVIDER_CAPABILITY);
  if (answer.kind === "none") throw new Error(CRM_PROVIDER_ERRORS.none);
  if (answer.kind === "ambiguous") throw new Error(CRM_PROVIDER_ERRORS.ambiguous);

  const entry = capabilities
    .resolveProviders(CRM_PROVIDER_CAPABILITY)
    .find((provider) => provider.packageName === answer.providerId);
  if (!entry) throw new Error(CRM_PROVIDER_ERRORS.notResolved(answer.providerId));

  const impl = entry.impl as Record<string, unknown> | null | undefined;
  const missing = members.filter(
    (member) => typeof impl !== "object" || impl === null || typeof impl[member] !== "function",
  );
  if (missing.length > 0) {
    throw new Error(CRM_PROVIDER_ERRORS.wrongShape(answer.providerId, missing));
  }
  return { providerId: answer.providerId, crm: entry.impl as CrmConnector };
}

/** The implementation alone; everything else as `resolveChosenCrmProviderWithId`. */
export function resolveChosenCrmProvider(
  capabilities: CrmCapabilitiesPort,
  members: readonly CrmProviderMember[] = CRM_FACADE_MEMBERS,
): CrmConnector {
  return resolveChosenCrmProviderWithId(capabilities, members).crm;
}
