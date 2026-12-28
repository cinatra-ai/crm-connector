// Public surface for @cinatra-ai/crm-connector.

export type {
  CrmConnector,
  CrmConnectorId,
  CrmContact,
  CrmAccount,
  CrmList,
  CrmListMembership,
} from "./contract";
export { registerCrmProvider, lookupCrmProvider, listCrmProviders } from "./registry";
export { crmFacade } from "./facade";
export { registerCrmConnectorPrimitives } from "./mcp/module";
export { registerCrmObjectTypes } from "./integration/register-object-types";
