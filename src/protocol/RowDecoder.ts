/**
 * Row decoding for both Netezza row formats.
 *
 * Text results arrive as `RowDescription` + `DataRow` frames; binary results
 * arrive as `RowDescriptionStandard` + `RowStandard` frames with a DBOS tuple
 * descriptor. Both decoders are stateful only with respect to the *current*
 * result set: a descriptor invalidates and rebuilds every parser, cache and
 * layout plan.
 *
 * Keeping this out of `NzConnection` makes the byte-level decoding testable
 * without a socket, and keeps the connection class about I/O and protocol flow.
 */

import { DbosTupleDesc } from '../DbosTupleDesc';
import type { CachedRowDescription, ColumnInfo } from './messages';
import { NzProtocolError } from './ProtocolLength';
import { NzType } from './constants';
import * as TypeConversions from '../types/TypeConversions';
import {
    charVarcharDecoder,
    decodeLatin1,
    decodeUtf8,
    type CharVarcharEncoding,
} from '../utils/textDecode';
import { ValueCache } from '../utils/ValueCache';
import type { Diagnostics } from '../diagnostics';

export type TextValueParser = (value: string) => unknown;
export type TextBufferParser = (data: Buffer, offset: number, len: number) => unknown;
export type BinaryFieldParser = (buffer: Buffer, fieldStart: number) => unknown;

export type { CachedRowDescription };

/** DBOS field types whose decoded values are immutable and worth deduplicating. */
const CACHEABLE_DBOS_TYPES = new Set<number>([
    NzType.NzTypeDate,
    NzType.NzTypeNumeric,
    NzType.NzTypeTime,
    NzType.NzTypeTimestamp,
    NzType.NzTypeInterval,
    NzType.NzTypeTimeTz,
    NzType.NzTypeChar,
    NzType.NzTypeVarChar,
    NzType.NzTypeVarFixedChar,
    NzType.NzTypeNChar,
    NzType.NzTypeNVarChar,
    NzType.NzTypeJson,
    NzType.NzTypeJsonb,
    NzType.NzTypeJsonpath,
]);

/** DBOS field types with a 2-byte length prefix before the value bytes. */
const VARYING_DBOS_TYPES = new Set<number>([
    NzType.NzTypeVarChar,
    NzType.NzTypeVarFixedChar,
    NzType.NzTypeNChar,
    NzType.NzTypeNVarChar,
    NzType.NzTypeJson,
    NzType.NzTypeJsonb,
    NzType.NzTypeJsonpath,
    NzType.NzTypeGeometry,
    NzType.NzTypeVarBinary,
]);

/** Text-protocol OIDs that decode to mutable Buffers rather than values. */
const NON_CACHEABLE_TEXT_OIDS = new Set<number>([16, 17, 20, 21, 23, 26, 28, 700, 701, 2500, 2568, 2569]);

const FIELD_FIXED = 0;
const FIELD_VARYING = 1;
const FIELD_AFTER_FIXED = 2;

/**
 * Cells inspected before shortening the probe of a column with no hits.
 * One batch is not representative: the fact fixture's timestamps are 1024
 * unique rows followed by only 1281 distinct values overall, so a hard early
 * disable would lose a very profitable cache. The column gets a short
 * probation instead and the normal 2% hit-rate probe decides.
 */
const CACHE_RETUNE_ROWS = 1024;
/** Extra lookups granted after that probation before the normal probe fires. */
const CACHE_RETUNE_LOOKUPS = 512;

/**
 * Storage width of a fixed-size DBOS field.
 *
 * `fieldSize` is the *definition* size: for NUMERIC it packs precision/scale,
 * not a byte count, so the key width must come from `fieldTrueSize`. Mirrors
 * the Rust `DbosTupleDesc::fixed_width` mapping.
 */
export function dbosFixedWidth(tupdesc: DbosTupleDesc, index: number): number {
    switch (tupdesc.fieldType[index]) {
        case NzType.NzTypeDouble:
        case NzType.NzTypeTime:
        case NzType.NzTypeTimestamp:
        case NzType.NzTypeInt8:
            return 8;
        case NzType.NzTypeInt:
        case NzType.NzTypeFloat:
        case NzType.NzTypeDate:
            return 4;
        case NzType.NzTypeInt2:
            return 2;
        case NzType.NzTypeBool:
        case NzType.NzTypeInt1:
            return 1;
        case NzType.NzTypeInterval:
        case NzType.NzTypeTimeTz:
            return 12;
        case NzType.NzTypeChar:
            return tupdesc.fieldSize[index];
        default:
            return tupdesc.fieldTrueSize[index];
    }
}

/** True when repeated decoded values of this text OID are worth deduplicating. */
export function isCacheableTextOid(typeOid: number): boolean {
    return !NON_CACHEABLE_TEXT_OIDS.has(typeOid);
}

/**
 * Per-result layout of a RowStandard row, validated once when the descriptor
 * arrives, so the per-row loop only checks what depends on the row itself.
 */
interface DbosRowPlan {
    parsers: BinaryFieldParser[];
    kind: Uint8Array;
    /** Fixed: byte offset in the row; varying: index into the varying-field starts. */
    offset: Int32Array;
    nullsAllowed: boolean;
    nullByte: Int32Array;
    nullMask: Uint8Array;
    numVaryingFields: number;
    fixedFieldsSize: number;
    /** Highest end offset of any fixed field: rows at least this long need no per-field bounds checks. */
    fixedAreaEnd: number;
}

export interface RowDecoderOptions {
    /** Shared diagnostics counters, mutated in place. */
    diagnostics: Diagnostics;
    /** Whether repeated immutable values may be deduplicated. */
    valueCacheEnabled: boolean;
    /**
     * Charset of DBOS CHAR/VARCHAR bytes (NCHAR/NVARCHAR are always UTF-8).
     * Defaults to `latin1`, the historical behaviour.
     */
    charVarcharEncoding?: CharVarcharEncoding;
}

/**
 * Decodes the rows of one result set.
 *
 * A new descriptor resets every derived parser, cache and layout plan, so an
 * instance can be reused across results and connections without leaking state
 * from a previous shape.
 */
export class RowDecoder {
    private readonly _diag: Diagnostics;
    private readonly _valueCacheEnabled: boolean;
    private readonly _charVarcharDecoder: (buf: Buffer, start: number, end: number) => string;

    private readonly _tupdesc = new DbosTupleDesc();
    private _rowDescription: ColumnInfo[] | null = null;
    private _textColumnParsers: TextValueParser[] | null = null;
    private _textBufferParsers: (TextBufferParser | null)[] | null = null;
    private _binaryFieldParsers: BinaryFieldParser[] | null = null;
    private _dbosRowPlan: DbosRowPlan | null = null;
    private _valueCaches: (ValueCache<unknown> | null)[] = [];
    private _varOffsetsScratch: number[] = [];
    /** Cacheable columns whose probe is shortened after a quiet first 1024 cells. */
    private _pendingCacheRetune: number[] | null = null;

    constructor(options: RowDecoderOptions) {
        this._diag = options.diagnostics;
        this._valueCacheEnabled = options.valueCacheEnabled;
        this._charVarcharDecoder = charVarcharDecoder(options.charVarcharEncoding ?? 'latin1');
    }

    /** Descriptor of the current binary result set (filled by `parseTupleDescriptor`). */
    get tupleDescription(): DbosTupleDesc {
        return this._tupdesc;
    }

    /** Column metadata of the current text result set. */
    get columns(): ColumnInfo[] | null {
        return this._rowDescription;
    }

    /** Invalidates every descriptor-dependent parser, cache and layout plan. */
    reset(): void {
        this._rowDescription = null;
        this._textColumnParsers = null;
        this._textBufferParsers = null;
        this._binaryFieldParsers = null;
        this._dbosRowPlan = null;
        this._pendingCacheRetune = null;
        this._tupdesc.clear();
    }

    /** Drops only the decoded value caches (used when diagnostics counters restart). */
    resetValueCaches(): void {
        this._valueCaches = [];
    }

    private _newValueCache(): ValueCache<unknown> | null {
        return this._valueCacheEnabled ? new ValueCache<unknown>(this._diag) : null;
    }

    /**
     * Parses a `RowDescription` payload and prepares the text decoders.
     * Returns the parsed column list so the caller can cache it on the command.
     */
    parseRowDescription(data: Buffer): ColumnInfo[] {
        let offset = 0;
        if (data.length < 2) {
            throw new NzProtocolError(
                'Invalid RowDescription payload: column count is truncated; reconnect is required.'
            );
        }
        const count = data.readUInt16BE(offset);
        offset += 2;
        const columns: ColumnInfo[] = [];
        this._valueCaches = new Array(count).fill(null);

        for (let i = 0; i < count; i++) {
            const nameStart = offset;
            while (offset < data.length && data[offset] !== 0) offset++;
            if (offset >= data.length) {
                throw new NzProtocolError(
                    `Invalid RowDescription payload: column ${i} name is not terminated; reconnect is required.`
                );
            }
            const name = data.toString('utf8', nameStart, offset);
            offset++;

            if (offset + 11 > data.length) {
                throw new NzProtocolError(
                    `Invalid RowDescription payload: column ${i} metadata is truncated; reconnect is required.`
                );
            }

            const typeOid = data.readInt32BE(offset);
            offset += 4;
            const typeLen = data.readInt16BE(offset);
            offset += 2;
            const typeMod = data.readInt32BE(offset);
            offset += 4;
            const format = data[offset];
            offset += 1;

            columns.push({ name, typeOid, typeLen, typeMod, format });
            if (isCacheableTextOid(typeOid)) {
                this._valueCaches[i] = this._newValueCache();
            }
        }

        this._rowDescription = columns;
        this._textColumnParsers = columns.map((column) =>
            TypeConversions.createTextValueParser(column.typeOid, column.typeMod)
        );
        this._textBufferParsers = columns.map((column) =>
            TypeConversions.createTextBufferParser(column.typeOid, column.typeMod)
        );
        return columns;
    }

    /**
     * Parses a `RowDescriptionStandard` payload and rebuilds the binary decoders.
     * `cached` carries the textual description, needed for the `ABSTIME` fix.
     */
    parseTupleDescriptor(data: Buffer, cached?: CachedRowDescription): void {
        this._tupdesc.parse(data, cached);
        this._binaryFieldParsers = this._buildBinaryFieldParsers();
        this._dbosRowPlan = this._buildDbosRowPlan(this._binaryFieldParsers);
    }

    /** Decodes a `DataRow` payload into a row array. */
    decodeTextRow(data: Buffer): unknown[] {
        if (!this._rowDescription) {
            throw new NzProtocolError('Invalid DataRow sequence: row description is missing; reconnect is required.');
        }
        const numberOfCol = this._rowDescription.length;
        const bitmapLen = Math.ceil(numberOfCol / 8);
        if (data.length < bitmapLen) {
            throw new NzProtocolError('Invalid DataRow payload: null bitmap is truncated; reconnect is required.');
        }
        let dataIdx = bitmapLen;
        const row = new Array(numberOfCol);

        for (let columnNumber = 0; columnNumber < numberOfCol; columnNumber++) {
            const byteToTest = data[Math.floor(columnNumber / 8)];
            const positionInByte = 7 - (columnNumber % 8);
            const hasValue = (byteToTest & (1 << positionInByte)) !== 0;

            if (!hasValue) {
                row[columnNumber] = null;
                continue;
            }

            if (dataIdx + 4 > data.length) {
                throw new NzProtocolError(
                    `Invalid DataRow payload: column ${columnNumber} length is truncated; reconnect is required.`
                );
            }
            const vlen = data.readInt32BE(dataIdx);
            dataIdx += 4;
            const actualLen = vlen - 4;

            if (vlen < 4 || actualLen > data.length - dataIdx) {
                throw new NzProtocolError(
                    `Invalid DataRow payload: column ${columnNumber} value length is invalid; reconnect is required.`
                );
            }

            if (actualLen === 0) {
                row[columnNumber] = '';
                continue;
            }

            const cache = this._valueCaches[columnNumber];
            if (cache !== undefined && cache !== null) {
                const cached = cache.get(data, dataIdx, dataIdx + actualLen);
                if (cached !== undefined) {
                    row[columnNumber] = cached;
                    dataIdx += actualLen;
                    continue;
                }
            }

            // Fast path: parse directly from Buffer for known types
            const bufParser = this._textBufferParsers?.[columnNumber];
            let parsed: unknown;
            if (bufParser) {
                this._diag.textParseFastPath++;
                parsed = bufParser(data, dataIdx, actualLen);
            } else {
                this._diag.textParseSlowPath++;
                const colDesc = (this._rowDescription as ColumnInfo[])[columnNumber];
                const value = decodeUtf8(data, dataIdx, dataIdx + actualLen);
                const parser = this._textColumnParsers?.[columnNumber];
                parsed = parser
                    ? parser(value)
                    : TypeConversions.parseTextValue(value, colDesc?.typeOid, colDesc?.typeMod ?? -1);
            }
            if (cache !== undefined && cache !== null) {
                cache.set(data, dataIdx, dataIdx + actualLen, parsed);
            }
            row[columnNumber] = parsed;
            dataIdx += actualLen;
        }
        return row;
    }

    /**
     * Decodes one DBOS row. Uses the precomputed layout when the descriptor has
     * the regular shape, and the fully checked decoder otherwise.
     */
    decodeDbosRow(buffer: Buffer, baseOffset: number, endOffset: number = buffer.length): unknown[] {
        const plan = this._dbosRowPlan;
        if (
            plan === null ||
            baseOffset < 0 ||
            endOffset > buffer.length ||
            baseOffset + plan.fixedAreaEnd > endOffset
        ) {
            return this._decodeDbosRowChecked(buffer, baseOffset, endOffset);
        }
        this._diag.parseDbosRowCalls++;

        // Varying fields are laid out back to back after the fixed area; their
        // starts are found and validated once per row.
        const numVaryingFields = plan.numVaryingFields;
        let varFieldStarts: number[] = this._varOffsetsScratch;
        if (numVaryingFields > 0) {
            if (varFieldStarts.length < numVaryingFields) {
                varFieldStarts = this._varOffsetsScratch = new Array(numVaryingFields);
            }
            let voff = baseOffset + plan.fixedFieldsSize;
            for (let j = 0; j < numVaryingFields; j++) {
                if (voff + 2 > endOffset) return this._decodeDbosRowChecked(buffer, baseOffset, endOffset);
                varFieldStarts[j] = voff;
                const vlen = buffer.readUInt16LE(voff);
                voff += vlen + (vlen & 1);
                if (vlen < 2 || voff > endOffset) return this._decodeDbosRowChecked(buffer, baseOffset, endOffset);
            }
        }

        const { parsers, kind, offset, nullByte, nullMask } = plan;
        const numFields = parsers.length;
        const row = new Array(numFields);
        const nullsAllowed = plan.nullsAllowed;
        for (let i = 0; i < numFields; i++) {
            if (nullsAllowed && (buffer[baseOffset + nullByte[i]] & nullMask[i]) !== 0) {
                row[i] = null;
                continue;
            }
            const k = kind[i];
            const fieldStart =
                k === FIELD_FIXED
                    ? baseOffset + offset[i]
                    : k === FIELD_VARYING
                      ? varFieldStarts[offset[i]]
                      : baseOffset + plan.fixedFieldsSize;
            row[i] = parsers[i](buffer, fieldStart);
        }
        return row;
    }

    /**
     * Row decoder that validates every field; used for irregular descriptors
     * and to report malformed rows.
     */
    private _decodeDbosRowChecked(buffer: Buffer, baseOffset: number, endOffset: number = buffer.length): unknown[] {
        const numFields = this._tupdesc.numFields;
        const parsers = this._binaryFieldParsers;
        const row = new Array(numFields);
        this._diag.parseDbosRowCalls++;

        if (
            !Number.isInteger(baseOffset) ||
            !Number.isInteger(endOffset) ||
            baseOffset < 0 ||
            endOffset < baseOffset ||
            endOffset > buffer.length
        ) {
            throw new NzProtocolError(
                'Invalid RowStandard payload: row bounds are outside the frame; reconnect is required.'
            );
        }

        if (!Number.isInteger(numFields) || numFields < 0) {
            throw new NzProtocolError(
                'Invalid RowStandard payload: descriptor field count is invalid; reconnect is required.'
            );
        }

        // Pre-compute variable field offsets once per row (O(n) instead of O(n²))
        const numVaryingFields = this._tupdesc.numVaryingFields ?? 0;
        const fixedFieldsSize = this._tupdesc.fixedFieldsSize;
        let varFieldStarts: number[] | null = null;
        if (numVaryingFields > 0) {
            if (!Number.isInteger(fixedFieldsSize) || fixedFieldsSize < 0) {
                throw new NzProtocolError(
                    'Invalid RowStandard payload: fixed-field area offset is invalid; reconnect is required.'
                );
            }
            if (this._varOffsetsScratch.length < numVaryingFields) {
                this._varOffsetsScratch = new Array(numVaryingFields);
            }
            varFieldStarts = this._varOffsetsScratch;
            this._diag.parseDbosRowVarOffsetsAlloc++;
            let voff = baseOffset + fixedFieldsSize;
            for (let j = 0; j < numVaryingFields; j++) {
                if (voff < baseOffset || voff + 2 > endOffset) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: varying field ${j} length prefix is truncated; reconnect is required.`
                    );
                }
                varFieldStarts[j] = voff;
                const vlen = buffer.readUInt16LE(voff);
                if (vlen < 2 || voff + vlen > endOffset) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: varying field ${j} length is invalid; reconnect is required.`
                    );
                }
                voff += vlen;
                if (vlen % 2 !== 0) voff += 1;
                if (voff > endOffset) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: varying field ${j} padding is truncated; reconnect is required.`
                    );
                }
            }
        }

        for (let i = 0; i < numFields; i++) {
            if (this._columnIsNullInPlace(buffer, baseOffset, i, endOffset)) {
                row[i] = null;
                continue;
            }

            let fieldStart: number;
            const fixedSize = this._tupdesc.fieldFixedSize[i];
            if (fixedSize !== 0) {
                if (!Number.isInteger(fixedSize) || fixedSize < 0) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: fixed field ${i} size is invalid; reconnect is required.`
                    );
                }
                const fieldOffset = this._tupdesc.fieldOffset[i];
                if (!Number.isInteger(fieldOffset) || fieldOffset < 0) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: fixed field ${i} offset is invalid; reconnect is required.`
                    );
                }
                fieldStart = baseOffset + fieldOffset;
                if (fieldStart < baseOffset || fieldStart + fixedSize > endOffset) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: fixed field ${i} extends beyond the row; reconnect is required.`
                    );
                }
            } else if (varFieldStarts) {
                const varIndex = this._tupdesc.fieldOffset[i];
                if (!Number.isInteger(varIndex) || varIndex < 0 || varIndex >= numVaryingFields) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: varying field ${i} index is invalid; reconnect is required.`
                    );
                }
                fieldStart = varFieldStarts[varIndex];
                const encodedLength = buffer.readUInt16LE(fieldStart);
                if (encodedLength < 2 || fieldStart + encodedLength > endOffset) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: varying field ${i} extends beyond the row; reconnect is required.`
                    );
                }
            } else {
                if (!Number.isInteger(fixedFieldsSize) || fixedFieldsSize < 0) {
                    throw new NzProtocolError(
                        'Invalid RowStandard payload: fixed-field area offset is invalid; reconnect is required.'
                    );
                }
                fieldStart = baseOffset + fixedFieldsSize;
                if (fieldStart < baseOffset || fieldStart > endOffset) {
                    throw new NzProtocolError(
                        `Invalid RowStandard payload: field ${i} starts outside the row; reconnect is required.`
                    );
                }
            }

            const parser = parsers?.[i];
            if (parser) {
                row[i] = parser(buffer, fieldStart);
            } else {
                const fldType = this._tupdesc.fieldType[i];
                const fldLen = this._tupdesc.fieldSize[i];
                row[i] = this._decodeFieldByType(buffer, fieldStart, fldType, fldLen, i);
            }
        }

        return row;
    }

    private _columnIsNullInPlace(
        buffer: Buffer,
        baseOffset: number,
        fieldLf: number,
        endOffset: number = buffer.length
    ): boolean {
        if (!this._tupdesc.nullsAllowed) return false;
        const byteOffset = baseOffset + this._tupdesc.fieldNullByteOffset[fieldLf];
        const bitMask = this._tupdesc.fieldNullBitMask[fieldLf];
        if (byteOffset < baseOffset || byteOffset >= endOffset) {
            throw new NzProtocolError(
                `Invalid RowStandard payload: null bitmap for field ${fieldLf} is truncated; reconnect is required.`
            );
        }
        return (buffer[byteOffset] & bitMask) !== 0;
    }

    private _buildBinaryFieldParsers(): BinaryFieldParser[] {
        const numFields = this._tupdesc.numFields;
        const parsers = new Array<BinaryFieldParser>(numFields);
        this._valueCaches = new Array(numFields).fill(null);

        for (let i = 0; i < numFields; i++) {
            const fldType = this._tupdesc.fieldType[i];
            const fldLen = this._tupdesc.fieldSize[i];

            switch (fldType) {
                case NzType.NzTypeChar:
                    // Fixed-width CHAR keeps the server's blank padding: the
                    // padding is part of the value, matching Python and Java.
                    parsers[i] = (buf: Buffer, off: number) =>
                        this._charVarcharDecoder(buf, off, off + fldLen);
                    break;
                case NzType.NzTypeNChar:
                case NzType.NzTypeNVarChar:
                    parsers[i] = (buf: Buffer, off: number) => {
                        const cursize = buf.readUInt16LE(off) - 2;
                        return decodeUtf8(buf, off + 2, off + 2 + cursize);
                    };
                    break;
                case NzType.NzTypeVarChar:
                case NzType.NzTypeVarFixedChar:
                    parsers[i] = (buf: Buffer, off: number) => {
                        const cursize = buf.readUInt16LE(off) - 2;
                        return this._charVarcharDecoder(buf, off + 2, off + 2 + cursize);
                    };
                    break;
                case NzType.NzTypeVarBinary: {
                    parsers[i] = (buf: Buffer, off: number) => {
                        const cursize = buf.readUInt16LE(off) - 2;
                        return Buffer.from(buf.subarray(off + 2, off + 2 + cursize));
                    };
                    break;
                }
                case NzType.NzTypeBinary:
                    parsers[i] = (buf: Buffer, off: number) => Buffer.from(buf.subarray(off, off + fldLen));
                    break;
                case NzType.NzTypeInt8:
                    parsers[i] = (buf: Buffer, off: number) => buf.readBigInt64LE(off);
                    break;
                case NzType.NzTypeInt:
                    parsers[i] = (buf: Buffer, off: number) => buf.readInt32LE(off);
                    break;
                case NzType.NzTypeInt2:
                    parsers[i] = (buf: Buffer, off: number) => buf.readInt16LE(off);
                    break;
                case NzType.NzTypeInt1:
                    parsers[i] = (buf: Buffer, off: number) => buf.readInt8(off);
                    break;
                case NzType.NzTypeDouble:
                    parsers[i] = (buf: Buffer, off: number) => buf.readDoubleLE(off);
                    break;
                case NzType.NzTypeFloat:
                    parsers[i] = (buf: Buffer, off: number) => buf.readFloatLE(off);
                    break;
                case NzType.NzTypeDate:
                    parsers[i] = (buf: Buffer, off: number) => TypeConversions.toDateTimeFrom4Bytes(buf, off);
                    break;
                case NzType.NzTypeTime:
                    parsers[i] = (buf: Buffer, off: number) => TypeConversions.timeRecvFloat(buf, off);
                    break;
                case NzType.NzTypeInterval:
                    parsers[i] = (buf: Buffer, off: number) => TypeConversions.intervalRecvFloat(buf, off);
                    break;
                case NzType.NzTypeTimeTz:
                    parsers[i] = (buf: Buffer, off: number) => TypeConversions.timetzOutput(buf, fldLen, off);
                    break;
                case NzType.NzTypeTimestamp:
                    parsers[i] = (buf: Buffer, off: number) => TypeConversions.toDateTimeFrom8Bytes(buf, off);
                    break;
                case NzType.NzTypeBool:
                    parsers[i] = (buf: Buffer, off: number) => buf[off] === 0x01;
                    break;
                case NzType.NzTypeNumeric: {
                    const precision = this._tupdesc.getFieldPrecision(i);
                    const scale = this._tupdesc.getFieldScale(i);
                    const digitCount = this._tupdesc.getNumericDigitCount(i);
                    parsers[i] = (buf: Buffer, off: number) =>
                        TypeConversions.getCsNumeric(buf, precision, scale, digitCount, off);
                    break;
                }
                default:
                    parsers[i] = (buf: Buffer, off: number) => buf.toString('utf8', off, off + fldLen);
                    break;
            }

            if (CACHEABLE_DBOS_TYPES.has(fldType)) {
                this._valueCaches[i] = this._newValueCache();
            }
        }

        // Wrap cacheable parsers: the key is the exact encoded field bytes, so
        // repeated values never allocate a decoded string/date/numeric.
        this._pendingCacheRetune = [];
        for (let i = 0; i < numFields; i++) {
            const cache = this._valueCaches[i];
            if (cache === undefined || cache === null) continue;
            const parser = parsers[i];
            const fldType = this._tupdesc.fieldType[i];
            if (VARYING_DBOS_TYPES.has(fldType)) {
                this._pendingCacheRetune.push(i);
                parsers[i] = (buf: Buffer, off: number) => {
                    const start = off + 2;
                    const end = off + buf.readUInt16LE(off);
                    const cached = cache.get(buf, start, end);
                    if (cached !== undefined) return cached;
                    const parsed = parser(buf, off);
                    cache.set(buf, start, end, parsed);
                    return parsed;
                };
            } else {
                const width = dbosFixedWidth(this._tupdesc, i);
                if (width <= 0) continue;
                this._pendingCacheRetune.push(i);
                parsers[i] = (buf: Buffer, off: number) => {
                    const end = off + width;
                    const cached = cache.get(buf, off, end);
                    if (cached !== undefined) return cached;
                    const parsed = parser(buf, off);
                    cache.set(buf, off, end, parsed);
                    return parsed;
                };
            }
        }

        return parsers;
    }

    /**
     * After the first cells, shortens the probe of columns with no hits: a
     * high-cardinality column then stops paying the cache wrapper after ~1.5k
     * cells instead of 8k. Columns that repeated keep the full probe.
     */
    private _retunePendingCaches(): void {
        const pending = this._pendingCacheRetune;
        if (!pending) return;
        let kept = 0;
        for (let p = 0; p < pending.length; p++) {
            const cache = this._valueCaches[pending[p]];
            if (cache && !cache.retuneAfterQuietProbe(CACHE_RETUNE_ROWS, CACHE_RETUNE_LOOKUPS)) {
                pending[kept++] = pending[p];
            }
        }
        pending.length = kept;
        if (kept === 0) this._pendingCacheRetune = null;
    }

    /**
     * Returns a row plan when the descriptor has the regular shape the fast row
     * loop relies on, or `null` to keep every row on the fully checked path
     * (which then reports the exact protocol error).
     */
    private _buildDbosRowPlan(parsers: BinaryFieldParser[]): DbosRowPlan | null {
        const desc = this._tupdesc;
        const numFields = desc.numFields;
        const numVaryingFields = desc.numVaryingFields ?? 0;
        const fixedFieldsSize = desc.fixedFieldsSize;
        if (!Number.isInteger(numFields) || numFields < 0 || parsers.length !== numFields) return null;
        if (numVaryingFields < 0 || !Number.isInteger(fixedFieldsSize) || fixedFieldsSize < 0) return null;

        const kind = new Uint8Array(numFields);
        const offset = new Int32Array(numFields);
        const nullByte = new Int32Array(numFields);
        const nullMask = new Uint8Array(numFields);
        let fixedAreaEnd = 0;
        for (let i = 0; i < numFields; i++) {
            const fixedSize = desc.fieldFixedSize[i];
            const fieldOffset = desc.fieldOffset[i];
            if (fixedSize !== 0) {
                if (
                    !Number.isInteger(fixedSize) ||
                    fixedSize < 0 ||
                    !Number.isInteger(fieldOffset) ||
                    fieldOffset < 0
                ) {
                    return null;
                }
                kind[i] = FIELD_FIXED;
                offset[i] = fieldOffset;
                fixedAreaEnd = Math.max(fixedAreaEnd, fieldOffset + fixedSize);
            } else if (numVaryingFields > 0) {
                if (!Number.isInteger(fieldOffset) || fieldOffset < 0 || fieldOffset >= numVaryingFields) return null;
                kind[i] = FIELD_VARYING;
                offset[i] = fieldOffset;
            } else {
                kind[i] = FIELD_AFTER_FIXED;
                fixedAreaEnd = Math.max(fixedAreaEnd, fixedFieldsSize);
            }
            if (desc.nullsAllowed) {
                const byte = desc.fieldNullByteOffset[i];
                if (!Number.isInteger(byte) || byte < 0) return null;
                nullByte[i] = byte;
                nullMask[i] = desc.fieldNullBitMask[i];
                fixedAreaEnd = Math.max(fixedAreaEnd, byte + 1);
            }
        }
        if (numVaryingFields > 0) fixedAreaEnd = Math.max(fixedAreaEnd, fixedFieldsSize);
        return {
            parsers,
            kind,
            offset,
            nullsAllowed: !!desc.nullsAllowed,
            nullByte,
            nullMask,
            numVaryingFields,
            fixedFieldsSize,
            fixedAreaEnd,
        };
    }

    private _decodeFieldByType(
        buffer: Buffer,
        offset: number,
        fldType: number,
        fldLen: number,
        fieldIdx: number
    ): unknown {
        switch (fldType) {
            case NzType.NzTypeChar:
                return this._charVarcharDecoder(buffer, offset, offset + fldLen);
            case NzType.NzTypeNChar:
            case NzType.NzTypeNVarChar: {
                const cursize = buffer.readUInt16LE(offset) - 2;
                return buffer.toString('utf8', offset + 2, offset + 2 + cursize);
            }
            case NzType.NzTypeVarChar:
            case NzType.NzTypeVarFixedChar: {
                const s = buffer.readUInt16LE(offset) - 2;
                return this._charVarcharDecoder(buffer, offset + 2, offset + 2 + s);
            }
            case NzType.NzTypeVarBinary: {
                const s = buffer.readUInt16LE(offset) - 2;
                return Buffer.from(buffer.subarray(offset + 2, offset + 2 + s));
            }
            case NzType.NzTypeBinary:
                return Buffer.from(buffer.subarray(offset, offset + fldLen));
            case NzType.NzTypeInt8:
                return buffer.readBigInt64LE(offset);
            case NzType.NzTypeInt:
                return buffer.readInt32LE(offset);
            case NzType.NzTypeInt2:
                return buffer.readInt16LE(offset);
            case NzType.NzTypeInt1:
                return buffer.readInt8(offset);
            case NzType.NzTypeDouble:
                return buffer.readDoubleLE(offset);
            case NzType.NzTypeFloat:
                return buffer.readFloatLE(offset);
            case NzType.NzTypeDate:
                return TypeConversions.toDateTimeFrom4Bytes(buffer, offset);
            case NzType.NzTypeTime:
                return TypeConversions.timeRecvFloat(buffer, offset);
            case NzType.NzTypeInterval:
                return TypeConversions.intervalRecvFloat(buffer, offset);
            case NzType.NzTypeTimeTz:
                return TypeConversions.timetzOutput(buffer, fldLen, offset);
            case NzType.NzTypeTimestamp:
                return TypeConversions.toDateTimeFrom8Bytes(buffer, offset);
            case NzType.NzTypeBool:
                return buffer[offset] === 0x01;
            case NzType.NzTypeNumeric: {
                const p = this._tupdesc.getFieldPrecision(fieldIdx);
                const s = this._tupdesc.getFieldScale(fieldIdx);
                const c = this._tupdesc.getNumericDigitCount(fieldIdx);
                return TypeConversions.getCsNumeric(buffer, p, s, c, offset);
            }
            default:
                return buffer.toString('utf8', offset, offset + fldLen);
        }
    }

    /**
     * Decodes every complete DBOS row already present in `buffer[start, end)`.
     *
     * The shared RowStandard header is not a total frame length, so the DBOS
     * row length controls the boundary. A malformed row is left for the regular
     * path, so its error surfaces from the read that reaches it.
     */
    readDbosBatch(buffer: Buffer, start: number, end: number): { rows: unknown[][]; next: number } {
        const rows: unknown[][] = [];
        let offset = start;
        this._diag.tryReadDbosBatchCalls++;

        while (true) {
            const available = end - offset;
            if (available < 1) break;
            this._diag.tryReadDbosBatchPeeks++;

            // Next byte should be 'Y' (RowStandard)
            if (buffer[offset] !== 89) break;

            // A RowStandard frame is: type + shared header + DBOS header + row.
            // The shared header is not a total length; the row length is the
            // second int32 in the DBOS header.
            if (available < 13) break;
            const payloadStart = offset + 5;
            const rowLen = buffer.readInt32BE(payloadStart + 4);
            const payloadEnd = payloadStart + 8 + rowLen;
            if (rowLen <= 0 || payloadEnd > end) break;

            // In-place parse without subarray.
            const dataStart = payloadStart + 8;
            try {
                rows.push(this.decodeDbosRow(buffer, dataStart, payloadEnd));
            } catch {
                break;
            }

            offset = payloadEnd;
        }

        this._diag.tryReadDbosBatchRows += rows.length;
        this._retunePendingCaches();
        return { rows, next: offset };
    }

    /**
     * Text-protocol counterpart of `readDbosBatch`: decodes every complete
     * DataRow frame already in the buffer, so catalog-style results avoid four
     * awaited reads per row.
     */
    readTextBatch(
        buffer: Buffer,
        start: number,
        end: number,
        dataRowCode: number
    ): { rows: unknown[][]; next: number } {
        const rows: unknown[][] = [];
        let offset = start;
        while (end - offset >= 9 && buffer[offset] === dataRowCode) {
            const len = buffer.readInt32BE(offset + 5);
            const payloadStart = offset + 9;
            const payloadEnd = payloadStart + len;
            if (len < 0 || payloadEnd > end) break;
            let row: unknown[];
            try {
                row = this.decodeTextRow(buffer.subarray(payloadStart, payloadEnd));
            } catch {
                // Leave the frame for the regular path, so the error surfaces
                // from the read that reaches this row, not from an earlier one.
                break;
            }
            this._diag.textParseDataRowCalls++;
            this._diag.textDataRowViewHits++;
            rows.push(row);
            offset = payloadEnd;
        }
        return { rows, next: offset };
    }
}
