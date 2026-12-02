/**
 * `@justybase/netezza-driver/pool` — connection pool only.
 *
 * Importing this subpath lets a consumer pull just the pool surface without
 * depending on the metadata or type-conversion modules, and it keeps the
 * import list self-documenting at the call site.
 */

export { NzPool } from './NzPool';
export type { NzPoolConfig, PoolHealthCheckResult } from './NzPool';
