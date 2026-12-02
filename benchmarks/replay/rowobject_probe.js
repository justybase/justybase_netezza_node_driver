/**
 * Micro-benchmark of getRowObject alone: how much of query() is the
 * row-object allocation itself?
 */
const path = require('node:path');
const { fork } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const entry = path.join(__dirname, '..', '..', 'dist', 'cjs');
const { NzConnection } = require(entry);
const { loadBenchFixture } = require('./fixtures');

async function startServer(fixtureName) {
    const child = fork(path.join(__dirname, 'server_process.js'), [fixtureName], { stdio: 'ignore' });
    const port = await new Promise((resolve, reject) => {
        child.once('message', (m) => resolve(m.port));
        child.once('exit', (code) => reject(new Error(`server exited ${code}`)));
    });
    return { child, port };
}

(async () => {
    const query = loadBenchFixture('fact200k').query;
    const { child, port } = await startServer('fact200k');
    const connection = new NzConnection({
        host: '127.0.0.1',
        port,
        database: 'JUST_DATA',
        user: 'replay',
        password: 'replay',
        securityLevel: 'OnlyUnsecuredSession',
    });
    await connection.connect();
    try {
        // Reader path: decode all columns, no row objects.
        const readerOnly = async () => {
            const reader = await connection.createCommand(query).executeReader();
            const fc = reader.fieldCount;
            let n = 0;
            while (await reader.read()) {
                for (let i = 0; i < fc; i++) reader.getValue(i);
                n++;
            }
            await reader.close();
            return n;
        };
        // Same, plus one getRowObject per row.
        const withObjects = async () => {
            const reader = await connection.createCommand(query).executeReader();
            const fc = reader.fieldCount;
            let n = 0;
            while (await reader.read()) {
                for (let i = 0; i < fc; i++) reader.getValue(i);
                reader.getRowObject();
                n++;
            }
            await reader.close();
            return n;
        };

        for (const [label, fn] of [
            ['reader only', readerOnly],
            ['reader + getRowObject', withObjects],
        ]) {
            for (let i = 0; i < 3; i++) await fn();
            const times = [];
            for (let i = 0; i < 9; i++) {
                if (global.gc) global.gc();
                const t = performance.now();
                await fn();
                times.push(performance.now() - t);
            }
            times.sort((a, b) => a - b);
            console.log(`${label.padEnd(24)} min ${times[0].toFixed(2).padStart(7)}  median ${times[4].toFixed(2).padStart(7)} ms`);
        }
    } finally {
        await connection.close();
        child.disconnect();
    }
})();
