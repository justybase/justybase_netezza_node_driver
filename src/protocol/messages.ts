import type { DbosTupleDesc } from '../DbosTupleDesc';
import type { NzDatabaseError } from '../errors/NzDatabaseError';

export interface ColumnInfo {
    name: string;
    typeOid: number;
    typeLen: number;
    typeMod: number;
    format: number;
}

/**
 * Cached textual row description from a prior `RowDescription` message.
 *
 * This is a client-side cache used to recover the `ABSTIME` OID mapping; it is
 * not a server prepared-statement description.
 */
export interface CachedRowDescription {
    description?: ColumnInfo[];
}

export type ResponseMessage =
    | { type: 'ErrorResponse'; message: string; error: NzDatabaseError }
    | { type: 'RowDescription'; columns: ColumnInfo[] }
    | { type: 'RowDescriptionStandard'; desc: DbosTupleDesc }
    | { type: 'DataRow'; row: unknown[] }
    | { type: 'CommandComplete'; text: string; rowsAffected: number }
    | { type: 'NoticeResponse'; message: string }
    | { type: 'ReadyForQuery' };
