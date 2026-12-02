/**
 * A/B micro-benchmark of getRowObject's two implementations, with no database
 * and no protocol: isolates the string comparison that was removed.
 */
const { performance } = require('node:perf_hooks');

const NAMES = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
const VALUES = [1, 'two', 3.5, true, null, 7n, 'last'];

/** Previous implementation: a `__proto__` check on every column of every row. */
function before(current, names) {
    const obj = {};
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const value = current[i];
        if (name === '__proto__') {
            Object.defineProperty(obj, name, { value, enumerable: true, writable: true, configurable: true });
        } else {
            obj[name] = value;
        }
    }
    return obj;
}

/** Current implementation: plain loop, hostile name handled by the caller. */
function after(current, names) {
    const obj = {};
    for (let i = 0; i < names.length; i++) {
        obj[names[i]] = current[i];
    }
    return obj;
}

function bench(label, fn, rounds) {
    for (let i = 0; i < rounds; i++) fn(VALUES, NAMES);
    const times = [];
    for (let r = 0; r < 9; r++) {
        if (global.gc) global.gc();
        const t = performance.now();
        for (let i = 0; i < rounds; i++) fn(VALUES, NAMES);
        times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    console.log(`${label.padEnd(10)} min ${times[0].toFixed(2).padStart(7)} ms  median ${times[4].toFixed(2).padStart(7)} ms`);
    return times[4];
}

const ROUNDS = 2_000_000;
const a = bench('before', before, ROUNDS);
const b = bench('after', after, ROUNDS);
bench('before again', before, ROUNDS);
const c = bench('after again', after, ROUNDS);
console.log(`\nrow objects: ${ROUNDS.toLocaleString()} per run`);
console.log(`improvement: ${(((a + c) / 2 / ((b + b) / 2) - 1) * 100).toFixed(1)}%`);
