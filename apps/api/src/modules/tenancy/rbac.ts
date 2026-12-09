export type BusinessRole = "owner" | "admin" | "member";

export type TenantPermission =
  | "view_business"
  | "update_business"
  | "view_members"
  | "invite_members"
  | "remove_members"
  | "change_roles"
  | "transfer_ownership"
  | "manage_api_keys"
  | "view_audit"
  | "manage_providers";

const OWNER: readonly BusinessRole[] = ["owner"];
const OWNER_ADMIN: readonly BusinessRole[] = ["owner", "admin"];
const ALL_MEMBERS: readonly BusinessRole[] = ["owner", "admin", "member"];

/**
 * Small, explicit business-role matrix. Platform administrator is a separate
 * user flag and is never implied by owning a business.
 */
export const TENANT_PERMISSIONS: Record<TenantPermission, readonly BusinessRole[]> = {
  view_business: ALL_MEMBERS,
  update_business: OWNER_ADMIN,
  view_members: OWNER_ADMIN,
  invite_members: OWNER_ADMIN,
  remove_members: OWNER_ADMIN,
  change_roles: OWNER_ADMIN,
  transfer_ownership: OWNER,
  manage_api_keys: OWNER_ADMIN,
  view_audit: OWNER_ADMIN,
  manage_providers: OWNER_ADMIN,
};

export function hasTenantPermission(
  role: BusinessRole,
  permission: TenantPermission,
): boolean {
  return TENANT_PERMISSIONS[permission].includes(role);
}
