/**
 * Owner session scope.
 * - FULL: identity verified by the external IdP (portal login), every store of the owner.
 * - MANAGE / PAY: session opened from a one-use link requested by an enrolled register;
 *   limited to that register's store. PAY = pay, status and receipts; MANAGE = PAY plus plan,
 *   renewal and registers.
 */
export type OwnerScope = 'FULL' | 'MANAGE' | 'PAY'
export type LinkScope = Exclude<OwnerScope, 'FULL'>
export type OwnerPermission = 'PAY' | 'MANAGE'

export interface OwnerPrincipal {
  ownerId: string
  /** null = every store of the owner (FULL sessions only). */
  storeId: string | null
  scope: OwnerScope
}

export const scopeAllows = (scope: OwnerScope, need: OwnerPermission): boolean =>
  scope === 'FULL' || scope === 'MANAGE' || (scope === 'PAY' && need === 'PAY')

export const principalCoversStore = (p: OwnerPrincipal, storeId: string): boolean =>
  p.storeId === null || p.storeId === storeId
