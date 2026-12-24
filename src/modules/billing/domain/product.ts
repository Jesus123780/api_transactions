/** Applications billed by this service. Every store and plan belongs to exactly one. */
export const PRODUCTS = ['POS', 'PARKING'] as const
export type Product = typeof PRODUCTS[number]

export const isProduct = (value: unknown): value is Product => typeof value === 'string' && (PRODUCTS as readonly string[]).includes(value)
