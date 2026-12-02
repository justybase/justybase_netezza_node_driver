/**
 * Offline regressions for hostile column names.
 *
 * A column can legally be named `__proto__`, `constructor` or `toString`.
 * Before the fix the ordinal index was a plain object (`index['__proto__']`
 * resolves to `Object.prototype`) and getRowObject assigned with `obj[name]`,
 * which changes the prototype instead of storing the column.
 */

const { NzDataReader } = require('../dist/cjs/NzDataReader');

class MockNzCommand {
    constructor() {
        this._cachedRowDescription = null;
        this._notices = [];
    }
}

function column(name) {
    return { name, typeOid: 23, typeMod: -1, typeLen: 4 };
}

async function* rowGenerator(values) {
    yield { type: 'DataRow', row: values };
    yield { type: 'CommandComplete' };
}

function createReader(columns, values) {
    return new NzDataReader(
        new MockNzCommand(),
        rowGenerator(values),
        columns.map((name) => column(name)),
        null,
        null,
        null
    );
}

describe('NzDataReader hostile column names', () => {
    test('resolves __proto__ as an ordinal, not as the prototype', async () => {
        const reader = createReader(['__proto__', 'normal'], [1, 2]);
        try {
            await reader.read();
            expect(reader.getOrdinal('__proto__')).toBe(0);
            expect(reader.getOrdinal('__PROTO__')).toBe(0);
            expect(reader.getValueByName('__proto__')).toBe(1);
            expect(reader.getValueByName('normal')).toBe(2);
        } finally {
            await reader.close();
        }
    });

    test('resolves constructor and toString as ordinals', async () => {
        const reader = createReader(['constructor', 'toString', 'x'], [10, 20, 30]);
        try {
            await reader.read();
            expect(reader.getOrdinal('constructor')).toBe(0);
            expect(reader.getOrdinal('toString')).toBe(1);
            expect(reader.getOrdinal('x')).toBe(2);
            expect(reader.getValueByName('constructor')).toBe(10);
            expect(reader.getValueByName('toString')).toBe(20);
        } finally {
            await reader.close();
        }
    });

    test('getRowObject keeps __proto__ as an own enumerable property', async () => {
        const reader = createReader(['__proto__', 'a', 'constructor'], [1, 2, 3]);
        try {
            await reader.read();
            const row = reader.getRowObject();

            expect(Object.prototype.hasOwnProperty.call(row, '__proto__')).toBe(true);
            expect(row['__proto__']).toBe(1);
            expect(row.a).toBe(2);
            expect(row.constructor).toBe(3);
            expect(Object.keys(row)).toEqual(['__proto__', 'a', 'constructor']);
            expect(JSON.stringify(row)).toBe('{"__proto__":1,"a":2,"constructor":3}');
            // The row must remain an ordinary object, not one whose prototype
            // was replaced by the column value.
            expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
        } finally {
            await reader.close();
        }
    });

    test('an unknown column still throws', async () => {
        const reader = createReader(['a'], [1]);
        try {
            await reader.read();
            expect(() => reader.getOrdinal('missing')).toThrow("Column 'missing' not found");
        } finally {
            await reader.close();
        }
    });
});
