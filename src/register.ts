// The crm-connector's `register(ctx)` server entry.
//
// Lazy/guarded host-access cutover: the host no longer value-imports this
// package — its consumers resolve the CRM integration surfaces from the
// capability registry at call time:
//
//   - `object-type-registrar`: the host's registerAllObjectTypes() invokes
//     every registered registrar, so the CRM object types (account / contact /
//     list) register without the host naming this package. Every consumption
//     site invokes the loop BEFORE relying on the types, so no eager
//     activation-time registration is needed (and none happens: a hot-update
//     PROBE runs this register against an inert recorder but with REAL
//     capability READS — an eager call here would mutate live registries
//     mid-probe).
//
// Transport-DI deps binding (cinatra#172 Stage H1): this entry ALSO binds the
// connector's host-deps slot (`./deps`) by adapting the GRANTED
// `ctx.authSession` port and the capability registry — the find-contact "use
// server" action and the MCP tools resolve them via `getCrmDeps()` from
// separately-compiled bundles (server actions cannot close over ctx). The
// adapters are LAZY closures (no port is touched at registration time —
// registration-only, no I/O), and the binding is PROBE-GATED: only a REAL
// activation may (re)bind the process-global slot (see the binding-site comment
// in register()).
//
// HOST-PEER HYGIENE (host-peer-value-import ban): this serverEntry graph
// imports the SDK TYPE-ONLY and reaches only the dependency-light leaf
// modules (object-type-definitions / deps). The objects provider arrives as a VALUE through
// the `@cinatra-ai/host:objects-integration` host service in the capability
// registry; the chosen CRM provider arrives through `ctx.capabilities` — never
// via an SDK value import.

import type {
  ExtensionHostContext,
  HostObjectsIntegrationService,
  ObjectsProvider,
} from "@cinatra-ai/sdk-extensions";
import { connectChosenCrm, registerCrmConnector } from "./deps";
import { CRM_OBJECT_TYPE_DEFINITIONS } from "./integration/object-type-definitions";

const PACKAGE_NAME = "@cinatra-ai/crm-connector";

function hostObjectsIntegration(ctx: ExtensionHostContext): HostObjectsIntegrationService | null {
  const provider = ctx.capabilities.resolveProviders("@cinatra-ai/host:objects-integration")[0];
  return (provider?.impl as HostObjectsIntegrationService | undefined) ?? null;
}

export function register(ctx: ExtensionHostContext): void {
  const svc = () => hostObjectsIntegration(ctx);
  const objectsProvider = (): ObjectsProvider | null => svc()?.getObjectsProvider() ?? null;

  const registerObjectTypes = (): void => {
    const provider = objectsProvider();
    if (!provider) return; // build-time / unwired host — registry discarded there.
    for (const definition of CRM_OBJECT_TYPE_DEFINITIONS) {
      provider.registerObjectType(definition);
    }
  };

  const objectTypeRegistrarImpl = { registerObjectTypes };
  ctx.capabilities.registerProvider("object-type-registrar", {
    packageName: PACKAGE_NAME,
    impl: objectTypeRegistrarImpl,
  });

  // Host-deps slot binding (cinatra#172 Stage H1) — REAL activations only,
  // never the hot-update PROBE. The probe contract (extension-host-context.ts
  // createExtensionProbeHostContext): registration sinks are INERT recorders
  // while capability READS stay REAL. The deps slot is PROCESS-GLOBAL
  // (`Symbol.for` on globalThis, shared with the live digest's
  // separately-compiled callers), so an aborted probe would leave its own
  // binding behind (the old digest's register is not re-run on probe
  // rejection). Detection rides the documented contract itself: the provider
  // instance registered ABOVE is visible to `resolveProviders` iff the
  // registration sink was the REAL registry (the registry stores providers
  // by reference; the probe recorder swallows them) — so bind iff OUR
  // `objectTypeRegistrarImpl` instance is live. A probe therefore leaves any existing
  // live binding untouched, and the new digest's REAL activation (after the
  // probe passes and the old digest is torn down) re-binds fresh resolvers.
  // The adapter closures still defer every port access to call time
  // (registration-only: no `ctx.authSession` read happens here).
  const liveRegistered = ctx.capabilities
    .resolveProviders("object-type-registrar")
    .some((provider) => provider.impl === objectTypeRegistrarImpl);
  if (liveRegistered) {
    registerCrmConnector({
      getActor: () => ctx.authSession.getActor(),
      connectChosenCrm: (members) => connectChosenCrm(ctx.capabilities, members),
    });
  }

  // DELIBERATELY no eager registration calls here: register(ctx) is
  // registration-only (capability providers in, nothing else touched).
  //   1. required-extension-activation arms a prod-boot throw on activation
  //      failure — this body cannot perform I/O;
  //   2. the hot-update PROBE runs register(ctx) with inert registration
  //      sinks but REAL capability reads — an eager
  //      registerObjectTypes() call would mutate
  //      the live object registries mid-probe (and the deps-slot binding
  //      above is probe-gated for the same live-state reason);
  //   3. every consumer self-ensures: registerAllObjectTypes() runs the
  //      registrar loop before relying on the types.
}
