/**
 * Measures how much the per-column ValueCache actually saves on each fixture.
 * The cache was added for the fact/dim warehouses where columns repeat, but it
 * costs a hash + key compare on every cell. If a fixture's columns are almost
 * unique, that cost is pure overhead.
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

async function measure(query, port, valueCache) {
    const connection = new NzConnection({
        host: '127.0.0.1',
        port,
        database: 'JUST_DATA',
        user: 'replay',
        password: 'replay',
        securityLevel: 'OnlyUnsecuredSession',
        valueCache,
    });
    await connection.connect();
    try {
        const run = async () => {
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
        for (let i = 0; i < 3; i++) await run();
        const times = [];
        let rows = 0;
        for (let i = 0; i < 7; i++) {
            if (global.gc) global.gc();
            const t = performance.now();
            rows = await run();
            times.push(performance.now() - t);
        }
        times.sort((a, b) => a - b);
        return { median: times[3], min: times[0], rows };
    } finally {
        await connection.close();
    }
}

(async () => {
    for (const fixture of ['dimdate', 'fact200k', 'text50k']) {
        const { query } = loadBenchFixture(fixture);
        const { child, port } = await startServer(fixture);

        const withCache = await measure(query, port, true);
        const withoutCache = await measure(query, port, false);

        const delta = (withoutCache.median / withCache.median - 1) * 100;
        console.log(
            `${fixture.padEnd(9)} cache ${withCache.median.toFixed(2).padStart(7)} ms | no-cache ` +
                `${withoutCache.median.toFixed(2).padStart(7)} ms | removing cache would be ` +
                `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%`
        );
        child.disconnect();
    }
})();
