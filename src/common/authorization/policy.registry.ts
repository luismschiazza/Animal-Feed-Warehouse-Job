import { Role } from '../enums/role.enum';
import { PolicyAction, PolicyDefinition, PolicyResource } from './policy.types';

const ownResource = (context: Parameters<NonNullable<PolicyDefinition['condition']>>[0]) =>
  context.resource.ownerId === context.subject.id;

const scopedResource = (context: Parameters<NonNullable<PolicyDefinition['condition']>>[0]) =>
  !!context.subject.organizationId &&
  !!context.subject.membershipId &&
  context.subject.organizationStatus === 'active' &&
  context.subject.membershipStatus === 'active' &&
  context.resource.organizationId === context.subject.organizationId &&
  ['active', 'locked'].includes(context.resource.accessState);

const administrativeActions = [
  PolicyAction.CREATE,
  PolicyAction.LIST,
  PolicyAction.READ,
  PolicyAction.UPDATE,
  PolicyAction.DELETE,
] as const;
const legacyResources = [
  PolicyResource.LEGACY_DISCIPLINE,
  PolicyResource.LEGACY_ATTENDANCE,
  PolicyResource.LEGACY_GRADE,
  PolicyResource.LEGACY_MEETING,
] as const;

// Central, server-controlled registry. No wildcard, role inheritance or admin bypass.
export const POLICY_DEFINITIONS: readonly PolicyDefinition[] = [
  ...administrativeActions.map((action) => ({
    resource: PolicyResource.PRODUCT,
    action,
    roles: [PolicyAction.LIST, PolicyAction.READ].includes(action)
      ? [
          Role.SYSTEM_ADMIN,
          Role.ORGANIZATION_OWNER,
          Role.MANAGER,
          Role.INVENTORY_OPERATOR,
          Role.SALES_ASSOCIATE,
          Role.CASHIER,
          Role.PURCHASING_AGENT,
          Role.FINANCIAL_ANALYST,
          Role.AUDITOR,
        ]
      : [Role.SYSTEM_ADMIN, Role.ORGANIZATION_OWNER, Role.MANAGER],
    condition: (context) =>
      scopedResource(context) &&
      (![PolicyAction.UPDATE, PolicyAction.DELETE].includes(action) ||
        context.resource.accessState === 'active'),
  })),
  ...[PolicyAction.CREATE, PolicyAction.LIST].map((action) => ({
    resource: PolicyResource.STOCK_LOCATION,
    action,
    roles: [
      Role.ORGANIZATION_OWNER,
      Role.MANAGER,
      ...(action === PolicyAction.LIST ? [Role.INVENTORY_OPERATOR] : []),
    ],
    condition: scopedResource,
  })),
  ...[
    { resource: PolicyResource.STOCK_RECEIPT, action: PolicyAction.CREATE },
    { resource: PolicyResource.STOCK_TRACE_RECEIPT, action: PolicyAction.CREATE },
    { resource: PolicyResource.STOCK_RECEIPT, action: PolicyAction.LIST },
    { resource: PolicyResource.STOCK_BALANCE, action: PolicyAction.LIST },
  ].map((policy) => ({
    ...policy,
    roles: [Role.ORGANIZATION_OWNER, Role.MANAGER, Role.INVENTORY_OPERATOR],
    condition: scopedResource,
  })),
  {
    resource: PolicyResource.STOCK_RECEIPT_INVESTIGATION,
    action: PolicyAction.LIST,
    roles: [Role.ORGANIZATION_OWNER, Role.MANAGER],
    condition: scopedResource,
  },
  ...[PolicyAction.CREATE, PolicyAction.LIST].map((action) => ({
    resource: PolicyResource.STOCK_TRACE_REVIEW,
    action,
    roles: [Role.ORGANIZATION_OWNER, Role.MANAGER],
    condition: scopedResource,
  })),
  {
    resource: PolicyResource.STOCK_TRACE_EXPIRY_ZONE,
    action: PolicyAction.CREATE,
    roles: [Role.ORGANIZATION_OWNER],
    condition: scopedResource,
  },
  ...[PolicyAction.READ, PolicyAction.UPDATE].map((action) => ({
    resource: PolicyResource.SESSION_LIMIT_CONFIGURATION,
    action,
    roles: [Role.SYSTEM_ADMIN],
    condition: scopedResource,
  })),
  {
    resource: PolicyResource.AUDIT_EVENT,
    action: PolicyAction.LIST,
    roles: [Role.SYSTEM_ADMIN, Role.AUDITOR],
    condition: scopedResource,
  },
  {
    resource: PolicyResource.OWN_AUDIT_EVENT,
    action: PolicyAction.LIST,
    roles: Object.values(Role),
    condition: ownResource,
  },
  ...administrativeActions
    .filter((action) => action !== PolicyAction.CREATE)
    .map((action) => ({
      resource: PolicyResource.USER,
      action,
      roles: [Role.SYSTEM_ADMIN],
      // Tenant administrators cannot mutate/delete shared global credentials.
      condition: (context) =>
        scopedResource(context) && [PolicyAction.LIST, PolicyAction.READ].includes(action),
    })),
  {
    resource: PolicyResource.PROFILE,
    action: PolicyAction.READ,
    roles: Object.values(Role),
    condition: ownResource,
  },
  {
    resource: PolicyResource.SESSION,
    action: PolicyAction.REVOKE,
    roles: Object.values(Role),
    condition: ownResource,
  },
  {
    resource: PolicyResource.SESSION,
    action: PolicyAction.LIST,
    roles: Object.values(Role),
    // Collection scope is the authenticated account, never a client-supplied user ID.
    condition: ownResource,
  },
  ...[PolicyAction.REVOKE_OTHERS, PolicyAction.REVOKE_ALL].map((action) => ({
    resource: PolicyResource.SESSION,
    action,
    roles: Object.values(Role),
    condition: ownResource,
  })),
  ...[PolicyAction.LIST, PolicyAction.REVOKE, PolicyAction.REVOKE_ALL].map((action) => ({
    resource: PolicyResource.ORGANIZATION_SESSION,
    action,
    roles: [Role.SYSTEM_ADMIN],
    condition: scopedResource,
  })),
  ...legacyResources.flatMap((resource) =>
    administrativeActions.map((action) => ({
      resource,
      action,
      roles: [Role.SYSTEM_ADMIN, Role.MANAGER],
      condition: (context) =>
        scopedResource(context) &&
        (![PolicyAction.UPDATE, PolicyAction.DELETE].includes(action) ||
          context.resource.accessState === 'active'),
    })),
  ),
];
