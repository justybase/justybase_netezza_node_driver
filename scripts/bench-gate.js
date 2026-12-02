/**
 * Benchmark regression gate.
 *
 * Runs the replay benchmark and compares every (fixture, scenario) median
 * against a committed baseline. A scenario fails when it is slower by more
 * than the allowed tolerance; faster runs always pass and can refresh the
 * baseline with `--update`.
 *
 * The benchmark is CPU-bound and the replay server runs in a child process, so
 * medians are stable within a few percent on one machine but not across
 * machines or under heavy load. That is why this is a local/release gate and
 * not part of CI: run it before and after a hot-path change.
 *
 * Usage:
 *   npm run bench:gate                 # compare against the baseline
 *   npm run bench:gate -- --update     # rewrite the baseline
 *   npm run bench:gate -- --tolerance 0.15 --samples 15
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BENCH = path.join(ROOT, 'benchmarks', 'replay', 'replay_bench.js');
const BASELINE = path.join(ROOT, 'benchmarks', 'replay', 'baseline.json');

const DEFAULTS = {
    samples: 10,
    warmup: 3,
    tolerance: 0.2,
    // A purely relative gate is unusable for sub-10 ms scenarios, where timer
    // and GC noise alone exceeds 20%. Two floors keep the gate meaningful:
    // a scenario must be both slower by `tolerance` and by `minDeltaMs`, and
    // scenarios whose baseline is below `minMeasurableMs` are informational.
    minDeltaMs: 3,
    minMeasurableMs: 10,
    update: false,
    fixtures: ['dimdate', 'fact200k', 'text50k'],
};

function parseArgs(argv) {
    const options = { ...DEFAULTS };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i].replace(/^--/, '');
        if (key === 'update') {
            options.update = true;
            continue;
        }
        const value = argv[++i];
        if (key === 'samples' || key === 'warmup' || key === 'tolerance') {
            options[key] = Number(value);
        } else if (key === 'min-delta-ms') {
            options.minDeltaMs = Number(value);
        } else if (key === 'min-measurable-ms') {
            options.minMeasurableMs = Number(value);
        } else if (key === 'fixture') {
            options.fixtures = value.split(',');
        } else {
            throw new Error(`Unknown option: --${key}`);
        }
    }
    if (!Number.isFinite(options.tolerance) || options.tolerance < 0) {
        throw new Error('--tolerance must be a non-negative number (0.2 = 20% slower fails)');
    }
    return options;
}

function runBenchmark(options, outputFile) {
    const args = [
        '--expose-gc',
        BENCH,
        '--samples',
        String(options.samples),
        '--warmup',
        String(options.warmup),
        '--json',
        outputFile,
    ];
    for (const fixture of options.fixtures) args.push('--fixture', fixture);

    const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
    if (result.status !== 0) {
        throw new Error(`Benchmark exited with status ${result.status}`);
    }
    return JSON.parse(fs.readFileSync(outputFile, 'utf8'));
}

function keyOf(entry) {
    return `${entry.fixture}/${entry.scenario}`;
}

function toBaseline(report) {
    return {
        // Informational only: a different Node build is expected to shift the
        // numbers, and the tolerance below absorbs the small ones.
        node: report.node,
        samples: report.samples,
        scenarios: Object.fromEntries(
            report.results.map((entry) => [
                keyOf(entry),
                {
                    medianMs: Number(entry.medianMs.toFixed(3)),
                    // The fastest sample is the cleanest estimate of the true
                    // cost: noise only ever adds time, so `min` does not move
                    // with a transient stall the way the median does.
                    minMs: Number(entry.minMs.toFixed(3)),
                    p95Ms: Number(entry.p95Ms.toFixed(3)),
                    rowsPerSec: Math.round(entry.rowsPerSec),
                },
            ])
        ),
    };
}

function compare(report, baseline, options) {
    const comparisons = [];
    for (const entry of report.results) {
        const key = keyOf(entry);
        const expected = baseline.scenarios[key];
        if (!expected) {
            comparisons.push({ key, status: 'new', current: entry.medianMs, baseline: null, delta: null });
            continue;
        }
        const delta = entry.medianMs / expected.medianMs - 1;
        const absoluteDeltaMs = entry.medianMs - expected.medianMs;
        const minDelta = expected.minMs > 0 ? entry.minMs / expected.minMs - 1 : 0;

        let status;
        if (expected.medianMs < options.minMeasurableMs) {
            // Below the measurable floor the run-to-run spread alone can exceed
            // the tolerance, so the comparison is reported but not enforced.
            status = 'unmeasurable';
        } else if (
            delta > options.tolerance &&
            absoluteDeltaMs > options.minDeltaMs &&
            // A real regression slows down the cleanest run too. Requiring both
            // keeps a single stalled sample from failing the gate.
            minDelta > options.tolerance
        ) {
            status = 'regressed';
        } else {
            status = 'ok';
        }

        comparisons.push({
            key,
            status,
            current: entry.medianMs,
            baseline: expected.medianMs,
            delta,
            absoluteDeltaMs,
            minDelta,
        });
    }
    for (const key of Object.keys(baseline.scenarios)) {
        // Only report a scenario as missing when the run was supposed to cover
        // it: a --fixture filter intentionally runs a subset.
        if (!options.fixtures.some((fixture) => key.startsWith(`${fixture}/`))) continue;
        if (!report.results.some((entry) => keyOf(entry) === key)) {
            comparisons.push({ key, status: 'missing', current: null, baseline: baseline.scenarios[key].medianMs });
        }
    }
    return comparisons;
}

function betterOf(a, b) {
    const byKey = new Map();
    for (const entry of [...a.results, ...b.results]) {
        const key = keyOf(entry);
        const existing = byKey.get(key);
        if (!existing || entry.medianMs < existing.medianMs) byKey.set(key, entry);
    }
    return { ...a, results: [...byKey.values()] };
}

function format(comparison) {
    const { key, status, current, baseline, delta, absoluteDeltaMs, minDelta } = comparison;
    if (status === 'new') {
        return `NEW        ${key.padEnd(34)} ${current.toFixed(2).padStart(9)} ms (no baseline yet)`;
    }
    if (status === 'missing') {
        return `MISSING    ${key.padEnd(34)} baseline ${baseline.toFixed(2)} ms`;
    }
    const sign = delta >= 0 ? '+' : '';
    const minSign = minDelta >= 0 ? '+' : '';
    const labels = {
        regressed: 'REGRESSED',
        unmeasurable: '~        ',
        ok: 'ok       ',
    };
    const note = status === 'unmeasurable' ? '  (below measurable floor)' : '';
    return (
        `${labels[status]}  ${key.padEnd(34)}` +
        ` ${current.toFixed(2).padStart(9)} ms  baseline ${baseline.toFixed(2).padStart(9)} ms` +
        `  ${sign}${(delta * 100).toFixed(1)}% (${absoluteDeltaMs >= 0 ? '+' : ''}${absoluteDeltaMs.toFixed(2)} ms)` +
        `  best-case ${minSign}${(minDelta * 100).toFixed(1)}%` +
        note
    );
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    const tempFile = path.join(os.tmpdir(), `nz-bench-${process.pid}.json`);

    try {
        const first = runBenchmark(options, tempFile);

        if (options.update || !fs.existsSync(BASELINE)) {
            fs.writeFileSync(BASELINE, `${JSON.stringify(toBaseline(first), null, 2)}\n`);
            console.log(`\nWrote baseline: ${path.relative(ROOT, BASELINE)}`);
            return;
        }

        const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));

        // One run is too noisy to fail a release: a scheduling spike or a GC
        // burst during a single sample can push a scenario over the budget.
        // Run twice and judge each scenario by its better run, which is the
        // same "noise only adds time" reasoning used for the per-scenario
        // fastest sample.
        const second = runBenchmark(options, tempFile);
        const report = betterOf(first, second);

        const comparisons = compare(report, baseline, options);

        console.log(
            `\nBaseline: ${path.relative(ROOT, BASELINE)} (Node ${baseline.node}, ${baseline.samples} samples)`
        );
        console.log(
            `Budget: ${(options.tolerance * 100).toFixed(0)}% slower and more than ${options.minDeltaMs} ms;` +
                ` scenarios under ${options.minMeasurableMs} ms are informational\n`
        );
        for (const comparison of comparisons) console.log(format(comparison));

        const regressed = comparisons.filter((c) => c.status === 'regressed');
        if (regressed.length > 0) {
            console.error(
                `\n${regressed.length} scenario(s) exceed the ${(options.tolerance * 100).toFixed(0)}% budget.`
            );
            console.error('Investigate the hot path, or refresh the baseline with --update if the change is intended.');
            process.exitCode = 1;
            return;
        }
        console.log('\nBenchmark gate passed.');
    } finally {
        fs.rmSync(tempFile, { force: true });
    }
}

try {
    main();
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
