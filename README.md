# CRM Connector

Cinatra’s 15 `crm_*` MCP tools route contact, account and list operations to the chosen CRM provider.

**Record IDs.** Pass each opaque ID back unchanged. It becomes invalid if the CRM or workspace changes.

**Install.** Add this connector via the marketplace. A CRM provider extension must also be installed; without one the connector returns a descriptive error on first call. No connector-level configuration is required — CRM credentials are managed by the provider extension.

**Usage.** The 15 `crm_*` tools include `crm_contact_search { query }`, `crm_contact_create { name, email?, title?, accountId? }`, `crm_account_search { query }`, and `crm_list_search { query, objectType? }`. Create and update calls write the provider record and a `cinatra.objects` pointer row, which records the CRM that accepted it: the provider's package name and, when the provider implements `describeWorkspace`, its workspace id. If that member cannot answer, nothing is written. A background job retries a failed row for the same CRM (up to 5 attempts).

**API contract.** Contacts: `id, name, email, title, accountId`. Accounts: `id, name, domainName`. Lists: `id, slug, name, objectType` (`contact` | `account`). Shapes live in `@cinatra-ai/sdk-extensions`.

**Development.** Run `pnpm install && pnpm test`. Run `node extension-kind-gate.mjs` to validate before a pull request. Source is in `src/`; server entry is `src/register.ts`.

**Troubleshooting.** "No CRM provider is installed" — install one; "none is chosen" — choose one; "host is too old" — update it. Pointer-repair failures log to stderr as `[POINTER_REPAIR_FALLBACK]` JSON for manual replay.

## Works with

- Any provider registered under `crm-provider` (host SDK ABI 2.6.0+); the chosen one is called.

## Capabilities

- Provider-agnostic verbs — agents call the same tools for every CRM
- Cinatra-shaped types — provider shapes collapse to Cinatra's shared `contact` / `account` / `list` types at the facade
- Durable pointer repair — failed pointer writes are retried with exponential backoff and a stderr fallback
- Contact and account writes act outward. In a run, an agent passes only `artifactId` and `representationRevisionId`; the host fills `recordJson` with that version. Every value is read from there: `crmId` (an update needs it, a create refuses it) and a contact's `companyCrmId` included. An update changes only the values the item holds
