/**
 * Consumer-side declaration tests for the subpath entry points.
 *
 * These import the *package specifiers* rather than relative paths on purpose:
 * TypeScript resolves `@justybase/netezza-driver/pool` through the `exports`
 * map of the package that owns this file (self-reference), which is the same
 * resolution a consumer's `node_modules` copy uses. A subpath missing from
 * `exports`, a `types` condition pointing at the wrong tree, or a barrel that
 * does not re-export a name fails here, while a relative import would pass.
 *
 * Run by `npm run typecheck:types` after `npm run build`.
 */

import { NzPool, type NzPoolConfig, type PoolHealthCheckResult } from '@justybase/netezza-driver/pool';
import {
    NzMetadata,
    buildTableDdl,
    buildExternalTableDdl,
    buildProcedureDdl,
    buildSynonymDdl,
    buildViewDdl,
    quoteIdentifier,
    reconstructExternalLayout,
    isExternalLayoutZoneCount,
    externalOptions,
    type NzTableInfo,
    type NzColumnInfo,
    type NzDdlBatchResult,
    type DdlColumn,
    type DdlProcedure,
    type ExternalOption,
    type ExternalOptionKind,
} from '@justybase/netezza-driver/metadata';
import {
    NzDate,
    NzTime,
    NzTimestamp,
    parseTimeString,
    toDateTimeFrom8Bytes,
    intervalRecvFloat,
    timetzOutput,
    getCsNumeric,
    POSTGRES_EPOCH_MS,
    type TimeValue,
} from '@justybase/netezza-driver/types';
import {
    NzDatabaseError,
    createNzDatabaseError,
    parseBackendErrorFields,
    ExternalTableRefusedException,
    NzTimeoutError,
    isNzTimeoutError,
    NzProtocolError,
} from '@justybase/netezza-driver/errors';

async function poolSubpath(): Promise<void> {
    const config: NzPoolConfig = { host: 'h', database: 'd', user: 'u', password: 'p', max: 2 };
    const pool = new NzPool(config);
    const health: PoolHealthCheckResult = await pool.healthCheck();
    const ok: boolean = health.ok;
    const latency: number = health.latencyMs;
    void ok;
    void latency;
}

function metadataSubpath(): void {
    const named: string = quoteIdentifier('has"quote');
    void named;

    const column: DdlColumn = {
        name: 'C',
        typeName: 'INT',
        notNull: false,
        defaultValue: null,
        description: null,
    };
    const columns: readonly DdlColumn[] = [column];
    void columns;

    const ddl: string = buildTableDdl('DB', 'SCHEMA', 'TABLE', columns, [], [], [], null);
    void ddl;

    const view: string = buildViewDdl('DB', 'SCHEMA', 'V', 'SELECT 1');
    void view;

    const procedure: DdlProcedure = {
        name: 'P',
        arguments: null,
        returns: '',
        executedAsOwner: false,
        description: null,
        source: 'BEGIN END',
    };
    void procedure;

    const option: ExternalOptionKind = 'string';
    void option;

    const opts: readonly ExternalOption[] = externalOptions;
    void opts;

    const zone: boolean = isExternalLayoutZoneCount(4);
    void zone;

    const layout: string | null = reconstructExternalLayout('(a,b)', [{ zone: 1 }]);
    void layout;

    const table: NzTableInfo = {
        schema: 'S',
        tableName: 'T',
        owner: null,
        objectType: null,
        objectId: null,
        rowCount: null,
    };
    void table;

    const columnInfo: NzColumnInfo = { name: 'C', ordinal: 1, typeName: 'INT', nullable: true, objectId: null };
    void columnInfo;

    const batch: NzDdlBatchResult = { schema: 'S', name: 'T', ddl: '', error: null };
    void batch;

    const external: string = buildExternalTableDdl(
        'DB',
        'S',
        'EXT',
        '/tmp/x',
        [{ name: 'C', typeName: 'INT', notNull: false }],
        new Map<string, unknown>()
    );
    void external;

    void buildProcedureDdl;
    void buildSynonymDdl;
    void NzMetadata;
}

function typesSubpath(): void {
    const time: TimeValue | null = parseTimeString('12:00:00');
    void time;

    const epoch: number = POSTGRES_EPOCH_MS;
    void epoch;

    // The temporal classes take milliseconds since the epoch.
    const date: NzDate = new NzDate(Date.UTC(2024, 0, 2));
    void date;

    const stamp: NzTimestamp = new NzTimestamp(Date.UTC(2024, 0, 2, 3, 4, 5), 6);
    const micros: number = stamp.microseconds;
    void micros;
    void stamp;

    const clock: NzTime = new NzTime(1, 2, 3, 4);
    const text: string = clock.toString();
    void text;
    void clock;

    const interval: string = intervalRecvFloat(Buffer.alloc(16), 0);
    void interval;

    const zone: string = timetzOutput(Buffer.alloc(12), 12, 0);
    void zone;

    void toDateTimeFrom8Bytes;
    void getCsNumeric;
}

function errorsSubpath(): void {
    const dbError: NzDatabaseError = createNzDatabaseError('ERROR: boom');
    const message: string = dbError.dbMessage;
    void message;

    const fields = parseBackendErrorFields('SERROR\0C42P01\0Mboom\0\0');
    void fields;

    const timeout: NzTimeoutError = new NzTimeoutError('slow');
    const timedOut: boolean = isNzTimeoutError(timeout);
    void timedOut;

    const protocol: NzProtocolError = new NzProtocolError('desync');
    void protocol;

    const refused: ExternalTableRefusedException = new ExternalTableRefusedException('test');
    const refusedCode: string | undefined = refused.code;
    void refusedCode;

    // @ts-expect-error - NzTimeoutError is not a NzDatabaseError
    const wrong: NzDatabaseError = timeout;
    void wrong;
}

void poolSubpath;
void metadataSubpath;
void typesSubpath;
void errorsSubpath;

// The root entry point must keep exporting everything these subpaths wrap.
import { NzPool as RootPool, NzMetadata as RootMetadata, NzDate as RootDate } from '@justybase/netezza-driver';

async function rootStillComplete(): Promise<void> {
    const pool = new RootPool({ host: 'h', database: 'd', user: 'u', password: 'p' });
    void pool;
    void RootMetadata;
    void RootDate;
}

void rootStillComplete;
