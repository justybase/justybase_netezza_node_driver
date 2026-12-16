/**
 * `@justybase/netezza-driver/errors` — error classes and helpers.
 *
 * Consumer code that catches driver failures usually only needs these, so they
 * get their own entry point instead of pulling in the connection module.
 */

export { NzDatabaseError, createNzDatabaseError, parseBackendErrorFields } from './errors/NzDatabaseError';
export { ExternalTableRefusedException } from './errors/ExternalTableRefusedException';
export { NzTimeoutError, isNzTimeoutError } from './errors/NzTimeoutError';
export { NzProtocolError } from './protocol/ProtocolLength';
