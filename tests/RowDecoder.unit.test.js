/**
 * Offline unit tests for RowDecoder — the text and binary row decoders that
 * used to live inside NzConnection.
 *
 * The decoder is now a standalone class, so the wire formats can be exercised
 * directly without a socket or a server.
 */

const { RowDecoder } = require('../dist/cjs/protocol/RowDecoder');
const { BackendMessageCode, NzType } = require('../dist/cjs/protocol/constants');
const { NzProtocolError } = require('../dist/cjs/protocol/ProtocolLength');
const { createDiagnostics } = require('../dist/cjs/diagnostics');

function emptyDiag() {
    // Same factory the driver uses: a counter added there cannot be forgotten
    // here, which would make the assertions silently compare against undefined.
    return createDiagnostics();
}

function decoder(valueCacheEnabled = true) {
    const diagnostics = emptyDiag();
    return { decoder: new RowDecoder({ diagnostics, valueCacheEnabled }), diagnostics };
}

const OID_INT4 = 23;
const OID_TEXT = 25;
const OID_VARCHAR = 1043;
const OID_BOOL = 16;
const OID_INT8 = 20;

/** Builds a RowDescription payload: count, then name/oid/typlen/typmod/format per column. */
function rowDescription(columns) {
    const parts = [];
    const count = Buffer.alloc(2);
    count.writeUInt16BE(columns.length, 0);
    parts.push(count);
    for (const column of columns) {
        const name = Buffer.from(column.name, 'utf8');
        const meta = Buffer.alloc(11);
        meta.writeInt32BE(column.typeOid, 0);
        meta.writeInt16BE(column.typeLen ?? -1, 4);
        meta.writeInt32BE(column.typeMod ?? -1, 6);
        meta.writeUInt8(column.format ?? 0, 10);
        parts.push(name, Buffer.from([0]), meta);
    }
    return Buffer.concat(parts);
}

/** Builds a DataRow payload: null bitmap, then length-prefixed values. */
function dataRow(values) {
    const bitmapLen = Math.ceil(values.length / 8);
    const bitmap = Buffer.alloc(bitmapLen);
    for (let i = 0; i < values.length; i++) {
        if (values[i] !== null) {
            bitmap[Math.floor(i / 8)] |= 1 << (7 - (i % 8));
        }
    }
    const parts = [bitmap];
    for (const value of values) {
        if (value === null) continue;
        const bytes = Buffer.from(String(value), 'utf8');
        const len = Buffer.alloc(4);
        len.writeInt32BE(bytes.length + 4, 0);
        parts.push(len, bytes);
    }
    return Buffer.concat(parts);
}

describe('RowDecoder (text protocol)', () => {
    test('decodes strings, numbers and booleans', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(
            rowDescription([
                { name: 'A', typeOid: OID_INT4 },
                { name: 'B', typeOid: OID_TEXT },
                { name: 'C', typeOid: OID_BOOL },
            ])
        );
        expect(d.decodeTextRow(dataRow([42, 'hello', 't']))).toEqual([42, 'hello', true]);
    });

    test('decodes a NULL column from the bitmap', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_TEXT }]));
        expect(d.decodeTextRow(dataRow([null]))).toEqual([null]);
    });

    test('distinguishes an empty string from NULL', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_TEXT }]));
        expect(d.decodeTextRow(dataRow(['']))).toEqual(['']);
    });

    test('decodes a large BIGINT without losing precision', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_INT8 }]));
        const value = d.decodeTextRow(dataRow(['9223372036854775807']));
        expect(String(value[0])).toBe('9223372036854775807');
    });

    test('exposes the parsed column list', () => {
        const { decoder: d } = decoder();
        const columns = d.parseRowDescription(
            rowDescription([
                { name: 'FIRST', typeOid: OID_INT4 },
                { name: 'SECOND', typeOid: OID_VARCHAR, typeLen: 32 },
            ])
        );
        expect(columns.map((c) => c.name)).toEqual(['FIRST', 'SECOND']);
        expect(columns[1].typeLen).toBe(32);
        expect(d.columns).toBe(columns);
    });

    test('rejects a DataRow before any RowDescription', () => {
        const { decoder: d } = decoder();
        expect(() => d.decodeTextRow(dataRow([1]))).toThrow(NzProtocolError);
        expect(() => d.decodeTextRow(dataRow([1]))).toThrow(/row description is missing/);
    });

    test('rejects a truncated null bitmap', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_INT4 }]));
        expect(() => d.decodeTextRow(Buffer.alloc(0))).toThrow(/null bitmap is truncated/);
    });

    test('rejects a truncated value length', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_INT4 }]));
        expect(() => d.decodeTextRow(Buffer.from([0x80, 0x00]))).toThrow(/length is truncated/);
    });

    test('rejects a value length that overruns the frame', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_INT4 }]));
        const bad = Buffer.alloc(8);
        bad[0] = 0x80;
        bad.writeInt32BE(99, 1);
        expect(() => d.decodeTextRow(bad)).toThrow(/value length is invalid/);
    });

    test('rejects a truncated RowDescription header', () => {
        const { decoder: d } = decoder();
        expect(() => d.parseRowDescription(Buffer.alloc(1))).toThrow(/column count is truncated/);
    });

    test('rejects an unterminated column name', () => {
        const { decoder: d } = decoder();
        const payload = Buffer.from([0, 1, 0x41]);
        expect(() => d.parseRowDescription(payload)).toThrow(/name is not terminated/);
    });

    test('reset() forgets the current result shape', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_INT4 }]));
        d.reset();
        expect(d.columns).toBeNull();
        expect(() => d.decodeTextRow(dataRow([1]))).toThrow(/row description is missing/);
    });

    test('repeated values share one instance when the cache is enabled', () => {
        const { decoder: d, diagnostics } = decoder(true);
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_TEXT }]));
        const first = d.decodeTextRow(dataRow(['repeat']));
        const second = d.decodeTextRow(dataRow(['repeat']));
        expect(second[0]).toBe(first[0]);
        expect(diagnostics.valueCacheHits).toBeGreaterThan(0);
    });

    test('the cache can be switched off', () => {
        const { decoder: d } = decoder(false);
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_TEXT }]));
        const first = d.decodeTextRow(dataRow(['repeat']));
        const second = d.decodeTextRow(dataRow(['repeat']));
        expect(second[0]).toEqual(first[0]);
    });
});

describe('RowDecoder (text batches)', () => {
    function dataRowFrame(values) {
        const payload = dataRow(values);
        const head = Buffer.alloc(9);
        head.writeUInt8(BackendMessageCode.DataRow, 0);
        head.writeInt32BE(1, 1);
        head.writeInt32BE(payload.length, 5);
        return Buffer.concat([head, payload]);
    }

    test('decodes every complete DataRow frame in the buffer', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_INT4 }]));
        const buffer = Buffer.concat([dataRowFrame([1]), dataRowFrame([2])]);
        const batch = d.readTextBatch(buffer, 0, buffer.length, BackendMessageCode.DataRow);
        expect(batch.rows).toEqual([[1], [2]]);
        expect(batch.next).toBe(buffer.length);
    });

    test('stops at an incomplete frame and reports where it stopped', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_INT4 }]));
        const complete = dataRowFrame([1]);
        const truncated = dataRowFrame([2]).subarray(0, 12);
        const buffer = Buffer.concat([complete, truncated]);
        const batch = d.readTextBatch(buffer, 0, buffer.length, BackendMessageCode.DataRow);
        expect(batch.rows).toEqual([[1]]);
        expect(batch.next).toBe(complete.length);
    });

    test('ignores a non-DataRow byte', () => {
        const { decoder: d } = decoder();
        d.parseRowDescription(rowDescription([{ name: 'A', typeOid: OID_INT4 }]));
        const buffer = Buffer.from([0x58, 0, 0, 0, 4, 0, 0, 0, 0]);
        const batch = d.readTextBatch(buffer, 0, buffer.length, BackendMessageCode.DataRow);
        expect(batch.rows).toEqual([]);
        expect(batch.next).toBe(0);
    });
});

describe('RowDecoder (binary protocol)', () => {
    /** Builds a minimal RowDescriptionStandard payload with one INT4 field. */
    function tupleDescriptor({ numFields = 1, fieldType = NzType.NzTypeInt, nullsAllowed = 0 } = {}) {
        const header = Buffer.alloc(36);
        header.writeInt32BE(1, 0); // version
        header.writeInt32BE(nullsAllowed, 4); // nulls allowed
        header.writeInt32BE(0, 8); // size word
        header.writeInt32BE(4, 12); // size word size
        header.writeInt32BE(numFields, 16); // num fixed fields
        header.writeInt32BE(0, 20); // num varying fields
        header.writeInt32BE(0, 24); // fixed fields size
        header.writeInt32BE(1024, 28); // max record size
        header.writeInt32BE(numFields, 32); // num fields

        const fields = [];
        for (let i = 0; i < numFields; i++) {
            const field = Buffer.alloc(36);
            field.writeInt32BE(fieldType, 0); // type
            field.writeInt32BE(4, 4); // size
            field.writeInt32BE(4, 8); // true size
            field.writeInt32BE(i * 4, 12); // offset
            field.writeInt32BE(i, 16); // phys field
            field.writeInt32BE(i, 20); // log field
            field.writeInt32BE(0, 24); // null allowed
            field.writeInt32BE(4, 28); // fixed size
            field.writeInt32BE(0, 32); // spring field
            fields.push(field);
        }

        const trailer = Buffer.alloc(8);
        trailer.writeInt32BE(0, 0); // date style
        trailer.writeInt32BE(0, 4); // euro dates
        return Buffer.concat([header, ...fields, trailer]);
    }

    test('decodes an INT4 field from a binary row', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(tupleDescriptor());
        const rowBuffer = Buffer.alloc(4);
        rowBuffer.writeInt32LE(1234, 0);
        expect(d.decodeDbosRow(rowBuffer, 0, rowBuffer.length)).toEqual([1234]);
    });

    test('exposes the parsed tuple description', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(tupleDescriptor());
        expect(d.tupleDescription.numFields).toBe(1);
        expect(d.tupleDescription.fieldType[0]).toBe(NzType.NzTypeInt);
    });

    test('rejects a truncated descriptor header', () => {
        const { decoder: d } = decoder();
        expect(() => d.parseTupleDescriptor(Buffer.alloc(20))).toThrow(/descriptor header is truncated/);
    });

    test('rejects row bounds outside the buffer', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(tupleDescriptor());
        expect(() => d.decodeDbosRow(Buffer.alloc(4), 0, 999)).toThrow(NzProtocolError);
    });

    test('reset() clears the tuple description', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(tupleDescriptor());
        d.reset();
        expect(d.tupleDescription.numFields).toBe(0);
    });
});

describe('RowDecoder (binary varying fields)', () => {
    /**
     * Builds a descriptor from explicit field specs.
     *
     * Field spec: `{ type, size, trueSize, offset, physField?, fixedSize }`.
     * `offset` is the byte offset for a fixed field and the varying-field index
     * when `fixedSize` is 0.
     */
    function descriptor({
        fields,
        numVaryingFields = 0,
        fixedFieldsSize = 0,
        nullsAllowed = 0,
    }) {
        const header = Buffer.alloc(36);
        header.writeInt32BE(1, 0); // version
        header.writeInt32BE(nullsAllowed, 4);
        header.writeInt32BE(0, 8); // size word
        header.writeInt32BE(4, 12);
        header.writeInt32BE(fields.filter((f) => f.fixedSize !== 0).length, 16);
        header.writeInt32BE(numVaryingFields, 20);
        header.writeInt32BE(fixedFieldsSize, 24);
        header.writeInt32BE(1024, 28);
        header.writeInt32BE(fields.length, 32);

        const encoded = fields.map((field, i) => {
            const buf = Buffer.alloc(36);
            buf.writeInt32BE(field.type, 0);
            buf.writeInt32BE(field.size ?? 4, 4);
            buf.writeInt32BE(field.trueSize ?? 4, 8);
            buf.writeInt32BE(field.offset, 12);
            buf.writeInt32BE(field.physField ?? i, 16);
            buf.writeInt32BE(field.logField ?? i, 20);
            buf.writeInt32BE(field.nullAllowed ?? 0, 24);
            buf.writeInt32BE(field.fixedSize, 28);
            buf.writeInt32BE(0, 32);
            return buf;
        });

        const trailer = Buffer.alloc(8);
        return Buffer.concat([header, ...encoded, trailer]);
    }

    /** Encodes a VARCHAR/NVARCHAR varying field: 2-byte length prefix incl. itself, then bytes. */
    function varyingString(text, encoding = 'latin1') {
        const body = Buffer.from(text, encoding);
        const prefix = Buffer.alloc(2);
        prefix.writeUInt16LE(body.length + 2, 0);
        const value = Buffer.concat([prefix, body]);
        // Varying fields are padded to an even length.
        return value.length % 2 === 0 ? value : Buffer.concat([value, Buffer.alloc(1)]);
    }

    test('decodes a varying VARCHAR after the fixed area', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                numVaryingFields: 1,
                fixedFieldsSize: 2,
                fields: [{ type: NzType.NzTypeVarChar, size: 10, trueSize: 10, offset: 0, fixedSize: 0 }],
            })
        );
        const row = Buffer.concat([Buffer.alloc(2), varyingString('hello')]);
        expect(d.decodeDbosRow(row, 0, row.length)).toEqual(['hello']);
    });

    test('decodes NVarChar as UTF-8', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                numVaryingFields: 1,
                fixedFieldsSize: 2,
                fields: [{ type: NzType.NzTypeNVarChar, size: 40, trueSize: 40, offset: 0, fixedSize: 0 }],
            })
        );
        const row = Buffer.concat([Buffer.alloc(2), varyingString('Zażółć', 'utf8')]);
        expect(d.decodeDbosRow(row, 0, row.length)).toEqual(['Zażółć']);
    });

    test('decodes a fixed and a varying field in one row', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                numVaryingFields: 1,
                fixedFieldsSize: 8,
                fields: [
                    { type: NzType.NzTypeInt, size: 4, trueSize: 4, offset: 4, fixedSize: 4 },
                    { type: NzType.NzTypeVarChar, size: 10, trueSize: 10, offset: 0, fixedSize: 0 },
                ],
            })
        );
        const head = Buffer.alloc(8);
        head.writeInt32LE(42, 4);
        const row = Buffer.concat([head, varyingString('abc')]);
        expect(d.decodeDbosRow(row, 0, row.length)).toEqual([42, 'abc']);
    });

    test('reads a NULL from the null bitmap', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                nullsAllowed: 1,
                fixedFieldsSize: 8,
                fields: [
                    {
                        type: NzType.NzTypeInt,
                        size: 4,
                        trueSize: 4,
                        offset: 4,
                        fixedSize: 4,
                        physField: 0,
                    },
                ],
            })
        );
        const row = Buffer.alloc(8);
        row[2] = 0x01; // bit 0 of the bitmap at offset 2
        row.writeInt32LE(999, 4); // must be ignored
        expect(d.decodeDbosRow(row, 0, row.length)).toEqual([null]);
    });

    test('reads a value when its null bit is clear', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                nullsAllowed: 1,
                fixedFieldsSize: 8,
                fields: [
                    { type: NzType.NzTypeInt, size: 4, trueSize: 4, offset: 4, fixedSize: 4, physField: 0 },
                ],
            })
        );
        const row = Buffer.alloc(8);
        row[2] = 0xfe; // bit 0 clear, other bits set
        row.writeInt32LE(7, 4);
        expect(d.decodeDbosRow(row, 0, row.length)).toEqual([7]);
    });

    test('decodes a "spring" field that starts after the fixed area', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                numVaryingFields: 0,
                fixedFieldsSize: 2,
                fields: [{ type: NzType.NzTypeVarChar, size: 10, trueSize: 10, offset: 0, fixedSize: 0 }],
            })
        );
        const row = Buffer.concat([Buffer.alloc(2), varyingString('spring')]);
        expect(d.decodeDbosRow(row, 0, row.length)).toEqual(['spring']);
    });

    test('rejects a truncated varying length prefix', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                numVaryingFields: 1,
                fixedFieldsSize: 2,
                fields: [{ type: NzType.NzTypeVarChar, size: 10, trueSize: 10, offset: 0, fixedSize: 0 }],
            })
        );
        const row = Buffer.alloc(3); // room for the fixed area, not for the prefix
        expect(() => d.decodeDbosRow(row, 0, row.length)).toThrow(/varying field 0 length prefix is truncated/);
    });

    test('rejects a varying length that overruns the row', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                numVaryingFields: 1,
                fixedFieldsSize: 2,
                fields: [{ type: NzType.NzTypeVarChar, size: 10, trueSize: 10, offset: 0, fixedSize: 0 }],
            })
        );
        const row = Buffer.alloc(6);
        row.writeUInt16LE(99, 2); // claims 99 bytes
        expect(() => d.decodeDbosRow(row, 0, row.length)).toThrow(/varying field 0 length is invalid/);
    });

    test('rejects a varying index outside the descriptor', () => {
        const { decoder: d } = decoder();
        d.parseTupleDescriptor(
            descriptor({
                numVaryingFields: 1,
                fixedFieldsSize: 2,
                fields: [{ type: NzType.NzTypeVarChar, size: 10, trueSize: 10, offset: 5, fixedSize: 0 }],
            })
        );
        // The index 5 makes the fast plan unavailable; the checked path reports it.
        const row = Buffer.concat([Buffer.alloc(2), varyingString('x')]);
        expect(() => d.decodeDbosRow(row, 0, row.length)).toThrow(/varying field 0 index is invalid/);
    });

    test('repeated VARCHAR values share one instance through the value cache', () => {
        const { decoder: d, diagnostics } = decoder(true);
        d.parseTupleDescriptor(
            descriptor({
                numVaryingFields: 1,
                fixedFieldsSize: 2,
                fields: [{ type: NzType.NzTypeVarChar, size: 10, trueSize: 10, offset: 0, fixedSize: 0 }],
            })
        );
        const row = Buffer.concat([Buffer.alloc(2), varyingString('repeat')]);
        const first = d.decodeDbosRow(row, 0, row.length);
        const second = d.decodeDbosRow(row, 0, row.length);
        expect(second[0]).toBe(first[0]);
        expect(diagnostics.valueCacheHits).toBeGreaterThan(0);
    });
});
