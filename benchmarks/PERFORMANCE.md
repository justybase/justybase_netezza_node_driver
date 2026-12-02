# Performance notes

Measurements that justify (or reject) hot-path changes. Run `npm run bench:gate`
after a change; the baseline lives in `benchmarks/replay/baseline.json`.

Numbers below are medians on the development machine, Node 24, from
`benchmarks/replay/phase_probe.js`, `rowobject_probe.js` and `cache_probe.js`.
The replay fixtures have no network latency, so they isolate client-side work.

## Where the time goes (fact200k, 200k rows × 7 columns, 11.4 MB response)

| Path | Median |
| --- | --- |
| read only, no `getValue` | 58 ms |
| read + `getValue(0)` | 58 ms |
| read + all `getValue` | 62 ms |
| `query()` (row objects) | 91 ms |

Decoding 7/7 columns instead of 1/7 costs ~4 ms (≈7%). `getRowObject()` alone
costs ~18 ms (≈30% of the reader path, ≈20% of `query()`).

CPU profile of `query()`: `decodeDbosRow` 18%, `query()` itself 13%, GC 12%,
`getRowObject` 9%, the per-column parsers 9%, `readDbosBatch` 5%.

## Why lazy column decoding is not implemented

The upper bound is small and the cost is real:

- Reading all 7 columns instead of only the first costs **4 ms**. That bounds
  any possible win from decoding a cell only when `getValue` asks for it.
- A lazy cell would have to keep a reference to the wire bytes, but rows are
  decoded **in place** from the connection's shared read buffer
  (`NzConnection._intBuf`, see `RowDecoder.decodeDbosRow`), and `query()`
  returns after `close()`, when that buffer has been reused. Making lazy
  decoding correct would require copying every row's bytes, which costs more
  than decoding the values and defeats the point.
- The per-column `ValueCache` is what actually makes wide results fast:
  disabling it makes fact200k **2.2× slower** and text50k **4.8× slower**
  (dimdate, which has almost no repeated values, is unaffected). Replacing
  eager decode with lazy decode would put that cache on the `getValue` path and
  lose the batching benefit that produced those numbers.

So the planned "lazy column decoding" was replaced by measurement, not code.
Two cheapers wins were tried and both were rejected:

- `getRowObject()` was changed to skip the per-column `__proto__` comparison
  (the name is checked once per result set instead). A/B micro-benchmark over
  2,000,000 row objects: **+0.6% to +3.9%**, i.e. inside run-to-run noise. The
  change was reverted rather than kept for an unmeasurable gain.
- Lazy decoding itself, for the buffer-lifetime and cache reasons above.

The conclusion is that the current eager decode plus `ValueCache` is the right
shape for this workload: the cache already avoids the repeated-value work that
lazy decoding would try to avoid, and it does so without copying rows.

`benchmarks/replay/rowobject_micro.js` holds the A/B harness if the row-object
path is revisited.

## Value cache effect

| Fixture | Cache on | Cache off | Removing the cache |
| --- | --- | --- | --- |
| dimdate | 5.4 ms | 5.1 ms | −6% |
| fact200k | 56 ms | 122 ms | +116% |
| text50k | 32 ms | 155 ms | +385% |

`valueCache: false` exists as a connection option; keep it on unless a result
is known to be unique per row.

## Benchmark gate

`npm run bench:gate` compares every scenario against the committed baseline.
A scenario fails only when the median is more than 20% **and** more than 3 ms
slower **and** the fastest sample is also more than 20% slower, and the gate
judges each scenario by the better of two runs. Scenarios whose baseline is
under 10 ms are reported but not enforced. Verified by injecting a 3× slowdown
into the binary batch decode path: five fact200k scenarios failed and the gate
exited 1.
