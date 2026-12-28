# CRM Connector

Provider-agnostic CRM facade for Cinatra. Exposes 15 `crm_*` MCP tools (contacts, accounts, lists) that route to the registered CRM provider, so agents write CRM-agnostic code regardless of which CRM backend is installed.

**Purpose.** Agents call the `crm_*` tools without coupling to a specific CRM. Record IDs are opaque and carry their CRM and workspace: pass each one back unchanged. After a change of either, the old IDs are refused.

**Install.** Add this connector via the marketplace. A CRM provider extension must also be installed; without one the connector returns a descriptive error on first call. No connector-level configuration is required — CRM credentials are managed by the provider extension.

**Usage.** The 15 `crm_*` tools include `crm_contact_search { query }`, `crm_contact_create { name, email?, title?, accountId? }`, `crm_account_search { query }`, and `crm_list_search { query, objectType? }`. Create and update calls write to the CRM only; the connector saves no entry in Cinatra. An agent that keeps one takes the CRM, the workspace and the record from the returned ID (`crm:provider:workspace:record`, each part percent-encoded). The workspace is empty when the provider has no `describeWorkspace`. If that member cannot answer, nothing is written.

**API contract.** Contacts: `id, name, email, title, accountId`. Accounts: `id, name, domainName`. Lists: `id, slug, name, objectType` (`contact` | `account`). Shapes live in `@cinatra-ai/sdk-extensions`.

**Development.** Run `pnpm install && pnpm test`. Run `node extension-kind-gate.mjs` to validate before a pull request. Source is in `src/`; server entry is `src/register.ts`.

**Troubleshooting.** "No CRM provider is installed" — install one; "none is chosen" — choose one; "host is too old" — update it.

## Works with

- Any provider registered under `crm-provider` (host SDK ABI 2.6.0+); the chosen one is called.

## Capabilities

- Provider-agnostic verbs — agents call the same tools for every CRM
- Cinatra-shaped types — provider shapes collapse to Cinatra's shared `contact` / `account` / `list` types at the facade
- Reviewed writes — for an item, a contact or account write takes every value from the released version
- The company of a new contact — when the item names it without its ID, the contact goes to the one company with this name and web address (read only as `example.org` or `https://example.org/`, with or without `www.`); else nothing is written
