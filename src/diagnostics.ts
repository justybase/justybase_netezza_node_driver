/**
 * Shared diagnostics counters.
 *
 * One factory so `NzConnection`, the row decoder and the tests cannot drift:
 * a counter added here becomes visible everywhere without touching a copy.
 */

/** Mutable counter bag; every value starts at zero and only ever increases. */
export type Diagnostics = Record<string, number>;

/** One fixed shape, so hot-path counter updates keep a stable hidden class. */
export function createDiagnostics(): Diagnostics {
    return {
        readBytesCalls: 0,
        readBytesBytes: 0,
        readBytesSlowCalls: 0,
        readBytesSlowBytes: 0,
        ensureBufferCompactions: 0,
        ensureBufferRegrows: 0,
        resReadDbosTupleCalls: 0,
        parseDbosRowCalls: 0,
        parseDbosRowVarOffsetsAlloc: 0,
        generatorYields: 0,
        generatorYieldsDataRow: 0,
        generatorYieldsRowDesc: 0,
        generatorYieldsCmdComplete: 0,
        tryReadDbosBatchCalls: 0,
        tryReadDbosBatchRows: 0,
        tryReadDbosBatchPeeks: 0,
        batchCacheHits: 0,
        discardedRows: 0,
        textParseDataRowCalls: 0,
        textDataRowViewHits: 0,
        textDataRowViewFallbacks: 0,
        textParseFastPath: 0,
        textParseSlowPath: 0,
        valueCacheHits: 0,
        valueCacheMisses: 0,
        valueCacheInsertions: 0,
        valueCacheRejected: 0,
        valueCacheDisabledColumns: 0,
        getValueCalls: 0,
    };
}
