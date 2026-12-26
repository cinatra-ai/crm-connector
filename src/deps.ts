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
import { errorKind } from "./error-kind";
import { namesWorkspace, type CrmOrigin } from "./integration/pointer-writer-core";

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
 * and the chosen CRM provider (the facade and list reader).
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

  // Keep the slot key so activation replaces older bindings. When id semantics
  // change, rename this member so older callers cannot use the new binding.
  connectChosenCrm: (members?: readonly CrmProviderMember[]) => Promise<CrmConnection>;
}

export type CrmConnection = { crm: CrmConnector; origin: CrmOrigin };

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

type CrmProviderMember = (typeof CRM_FACADE_MEMBERS)[number];

/** The slice of the host capabilities port read here (structural, so an older
 *  host's port, without the optional method, still fits). */
type CrmCapabilitiesPort = {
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
  unusableProviderId:
    `${ERROR_PREFIX} the chosen CRM provider has an unusable id. ` +
    `An administrator must update that provider extension or choose another CRM provider.`,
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

export function usableId(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

export function connectBoundCrm(members?: readonly CrmProviderMember[]): Promise<CrmConnection> {
  const { connectChosenCrm } = getCrmDeps();
  if (!connectChosenCrm) throw new Error(CRM_PROVIDER_ERRORS.boundByOlderVersion);
  return connectChosenCrm(members);
}

export async function connectChosenCrm(
  capabilities: CrmCapabilitiesPort,
  members: readonly CrmProviderMember[] = CRM_FACADE_MEMBERS,
): Promise<CrmConnection> {
  if (typeof capabilities.resolveChosenProvider !== "function") {
    throw new Error(CRM_PROVIDER_ERRORS.hostTooOld);
  }
  const answer = capabilities.resolveChosenProvider(CRM_PROVIDER_CAPABILITY);
  if (answer.kind === "none") throw new Error(CRM_PROVIDER_ERRORS.none);
  if (answer.kind === "ambiguous") throw new Error(CRM_PROVIDER_ERRORS.ambiguous);

  const { providerId } = answer;
  if (!usableId(providerId)) throw new Error(CRM_PROVIDER_ERRORS.unusableProviderId);

  const entry = capabilities
    .resolveProviders(CRM_PROVIDER_CAPABILITY)
    .find((provider) => provider.packageName === providerId);
  if (!entry) throw new Error(CRM_PROVIDER_ERRORS.notResolved(providerId));

  const crm = entry.impl as CrmConnector & { describeWorkspace?: unknown };
  const missing = members.filter(
    (member) => typeof crm !== "object" || crm === null || typeof crm[member] !== "function",
  );
  if (missing.length > 0) {
    throw new Error(CRM_PROVIDER_ERRORS.wrongShape(providerId, missing));
  }

  let describe: unknown;
  let workspaceId: unknown;
  try {
    // Reading the member can itself run provider code and throw.
    describe = crm.describeWorkspace;
    if (describe === undefined) return { crm, origin: { providerId, workspaceId: null } };
    if (typeof describe === "function") {
      workspaceId = (await describe.call(crm))?.workspaceId;
    }
  } catch (err) {
    process.stderr.write(
      `[crm-connector] the CRM provider "${providerId}" failed to name its workspace: ${errorKind(err)}\n`,
    );
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "the question failed"));
  }
  if (typeof describe !== "function") {
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, "its member describeWorkspace is not a function"));
  }
  if (!usableId(workspaceId)) {
    const reason = namesWorkspace(workspaceId) ? "the workspace id cannot be encoded" : "its answer names none";
    throw new Error(CRM_PROVIDER_ERRORS.workspaceUnknown(providerId, reason));
  }
  return { crm, origin: { providerId, workspaceId } };
}
