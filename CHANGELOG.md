# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [5.0.1] - 2026-12-16

### Security
- External-table statement parsing is stricter: `CREATE EXTERNAL TABLE` and
  `FROM EXTERNAL` constructs must follow the external-table grammar directly
  (target, optional name/column list/`SAMEAS`, then `USING (...)` with
  `REMOTESOURCE`). Arbitrary clauses between the target and `USING` no longer
  authorize a transfer. Unterminated statements and constructs fail closed;
  nested block comments are handled consistently in parameter scanning,
  statement splitting and the external-table classifier.
- Direction is bound to the construct, each declared load/unload path may be
  requested once per statement, and server-supplied file names are
  length-bounded (32768 bytes). Log transfers require a declared matching
  `LOGDIR` with a simple name and type `1`/`2`/`3`, unique `(name, type)` pairs,
  and at most three log files per statement. Logs are always written inside
  `localDataDir` and existing files are preserved with `.2`/`.3` suffixes. A
  log transfer for a statement without `LOGDIR` is drained and ignored without
  writing a file and without faulting the connection.
- Unload files opened but never filled/aborted are closed and their newly
  created files removed on server error, cancel, reader failure, next
  statement, statement end and connection close. An unload error status now
  reports the server message (`Unload error: ...`) and faults the connection.

## [5.0.0] - 2026-12-16

### Security
- External-table transfers are gated on the SQL statement the client actually
  sent. A server-requested `l` (load), `u`/`U` (unload) or `e` (diagnostic log)
  message is accepted only for a fully parseable statement naming `EXTERNAL`
  with `REMOTESOURCE` and a literal path (`CREATE EXTERNAL TABLE '...'`,
  `FROM EXTERNAL '...'` or `DATAOBJECT('...')`) that matches the server-named
  path in the declared direction. Unterminated constructs fail closed, and
  transfer messages arriving while draining an internal/previous response are
  refused. A refusal raises `ExternalTableRefusedException` (SQLState `08006`)
  and faults/closes the connection so it cannot be reused; reconnect is
  required. `externalTableTransfers=false` disables every transfer with no
  bypass.
- Ordinary external-table load/unload files require `localDataDir` and must
  resolve inside it. The target and ancestor directories below the root are
  checked for symbolic links/reparse points (the root itself is not probed).
  Windows device paths (`\\.\`, `\\?\`, `//./`, `//?/`) are refused except a
  simple Windows named pipe (`\\.\pipe\NAME`, no separators, colon or `..`),
  which is passed through without probing. Registered virtual import streams
  and named pipes still need a matching SQL literal.
- External-table logs are always written inside `localDataDir`, never at the
  server-supplied directory. Log type must be `1`/`2`/`3`
  (`.nzlog`/`.nzbad`/`.nzstats`), the name must be a simple file name (no
  separators, colon, NUL or `..`), a `LOGDIR` declared in SQL must match the
  server directory when present, and existing logs are preserved with `.2`/`.3`
  suffixes.

### Added
- `localDataDir` and `externalTableTransfers` connection options (object and
  `?localDataDir=` / `?externalTableTransfers=` connection-string keys).
  `externalTableTransfers` defaults to `true`. `externalTableDirectory` is a
  deprecated alias for `localDataDir`; `externalTableLogDirectory` is ignored
  because logs always stay inside `localDataDir`.
- `ExternalTableRefusedException` (extends `NzDatabaseError`, SQLState
  `08006`), exported from the package root and the `./errors` subpath.
- `sslTargetHost` (object option and `?sslTargetHost=` connection-string key,
  aliases `ssl_target_host`/`tlsTargetHost`/`tls_target_host`): the host name
  presented for TLS SNI and matched against the server certificate instead
  of the dialed `host`, so `sslmode=verify-full` works through a loopback SSH
  tunnel or another forwarder whose address the certificate does not name.
  TCP dialing still uses `host`; unset, the dialed host is used as before.
  Mirrors the .NET (1.14.0) and Rust drivers' `SslTargetHost`.
- `sendClientOsUser` (object option and `?sendClientOsUser=` connection-string
  key, default `false`). When on, the driver sends the same startup statement the
  vendor ODBC driver and the C# driver send, which is what fills
  `_V_SESSION.CLIENT_OS_USERNAME`; it reads and discards the row, so the
  connection is left idle. Off by default because it discloses the local account
  name. Requires a `clientType` the appliance parses for the marker (`2`, `3`,
  `9`, `11`, `12`, `13`); the driver's default `15` is mapped to `unknown` and
  skipped by the server, so `true` with an unsupported type throws `RangeError`
  at construction instead of silently leaving the column empty.
- Subpath entry points: `@justybase/netezza-driver/pool`,
  `/metadata`, `/types` and `/errors`. Each resolves in both ESM and CommonJS
  with per-condition declarations, and re-exports the same objects as the root,
  so importing a subpath does not create a second copy of the module. The
  barrels are type-only re-exports plus the classes/functions they wrap, so no
  implementation code is duplicated in the tarball.
- `npm run verify:package` now loads every subpath through both `require` and
  `import` and checks the expected exports, so a missing file or a broken
  `exports` entry fails before publishing.
- `tests/types/subpath-exports.test-d.ts` compiles against the package
  specifiers (self-reference), which exercises the real `exports` map instead of
  relative paths into `dist`.
- `pool.transaction(fn)` runs `fn` inside `BEGIN`/`COMMIT` on a pooled
  connection, rolls back on failure, and always releases the connection. A
  successful rollback keeps the connection in the pool; only an unknown
  session state removes it.
- `pool.healthCheck()` probes a pooled connection with `SELECT 1` and reports
  `{ ok, latencyMs, error }` instead of throwing. A failed probe discards that
  connection so the next checkout cannot receive it.
- `PoolHealthCheckResult` is exported from the package root.

### Changed
- **Breaking:** applications using ordinary external-table SQL must configure
  `localDataDir` and name the file path as a literal in the sent statement; the
  server-named path must match it in the declared direction. Log transfers need
  a valid log type/name and `localDataDir`. Refusals fault the connection
  instead of leaving it usable. Virtual import streams (with a matching SQL
  literal) and Windows named pipes keep working without `localDataDir`. Set
  `externalTableTransfers=false` when the application does not use external
  tables.

### Tests
- `tests/ExternalTableSql.unit.test.js` covers the statement classifier:
  parseability, literals/comments/quoted identifiers, direction matching,
  `DATAOBJECT`, `LOGDIR`, path normalization and platform case rules.
- `tests/ExternalTableSandbox.unit.test.js` covers device-path classification,
  Windows named-pipe rules, `localDataDir` confinement, sibling/drive escapes,
  symlinked ancestors and root links.
- `tests/ExternalTransferSecurity.unit.test.js` covers the kill switch,
  SQL/path/direction refusals before payload reads, log confinement/suffixes,
  option validation, connection-string parsing and drain refusal.
- `tests/ExternalTransferFakeServer.unit.test.js` drives a loopback server with
  the captured handshake: transfers during bootstrap and ordinary queries,
  mismatched paths and the kill switch throw `ExternalTableRefusedException`
  (`08006`), close the socket and cannot be reused, while a matching load
  streams the declared file and keeps the session usable.
- `tests/ExternalTableHandler.unit.test.js` runs the handler with explicit
  per-statement contexts.
- `tests/ExternalTableTests.test.js` (live) covers nested native and
  forward-slash paths below `localDataDir` and the live kill switch refusing a
  transfer while faulting the connection.
- `tests/NzPoolHelpers.unit.test.js` covers `transaction()` commit/rollback
  paths, a failed rollback and `healthCheck()` success, failure, pool-ended and
  recovery paths.
- `tests/NzPoolTests.smoke.test.js` verifies both pool helpers against a live
  appliance: commit persists, callback/SQL errors leave no rows behind, the
  session stays reusable, `max: 1` serializes transactions, and a probe
  survives a killed idle connection.

### Tooling
- `npm run bench:gate` runs the replay benchmark and compares every scenario
  against `benchmarks/replay/baseline.json`. A scenario fails when it is more
  than 20% and more than 3 ms slower in both the median and the fastest
  sample; scenarios whose baseline is under 10 ms are reported but not
  enforced, because timer noise there exceeds the budget. Verified to catch an
  injected 3x slowdown (exit 1) and to pass on the clean build.
- `benchmarks/PERFORMANCE.md` records the phase, row-object and value-cache
  measurements. Lazy column decoding was investigated and rejected: cells are
  decoded in place from the shared read buffer, so lazy decoding would have to
  copy rows and would move the `ValueCache` (worth 2.2x-4.8x on repeated data)
  off the batch path. A row-object micro-optimisation measured inside the
  noise floor (+0.6% to +3.9%) and was reverted rather than kept.

## [4.0.1] - 2026-12-02

### Fixed
- A column named `__proto__` disappeared from `getRowObject()` and
  `getOrdinal('__proto__')` returned `Object.prototype` instead of an ordinal.
  The name index was a plain object, so `index['__proto__']` resolved through
  the prototype, and assigning `obj['__proto__'] = value` replaced the row
  object's prototype instead of storing the column. The index is now a `Map`
  and the column is defined as an ordinary own property. `constructor` and
  `toString` columns are unaffected either way, but are covered by tests.
- Buffer parameters were emitted as PostgreSQL `E'\x..'` escapes. Netezza
  rejects that syntax (`parser_typecast_constant: error reading type 'E'`), so
  binding a `Buffer` always failed. The driver now emits the `x'<hex>'` binary
  literal the appliance accepts, verified with a live round-trip.
- A NUL byte in a bound string or in the SQL text truncated the statement at
  the wire terminator and reset the connection. Both are now rejected locally
  with a `TypeError` before anything is written, matching the Rust and nzpy
  drivers.
- The parameter lexer treated `\` as an escape inside string literals, so a
  literal ending in a backslash (`'C:\'`) swallowed the following placeholder;
  Netezza treats a backslash as an ordinary character. Block comments are now
  nested like the server, so a placeholder after an inner `*/` stays inside the
  comment instead of being substituted.

### Tests
- `tests/SqlParameters.unit.test.js` covers the binary literal, NUL rejection,
  backslash handling and nested comments.
- `tests/NzDataReader.names.unit.test.js` covers `__proto__`, `constructor` and
  `toString` column names for the ordinal index and row objects.
- `tests/AdditionalSmokeTests.smoke.test.js` verifies the same behaviour
  against a live appliance, including that a rejected NUL leaves the
  connection usable.

## [4.0.0] - 2026-12-02
### Added
- `commandTimeout` is part of `NzConnectionConfig` and the connection string
  (`?commandTimeout=`), so the per-command default can be set without reaching
  into the instance. `0` disables the deadline.
- `scripts/verify-package.js` (`npm run verify:package`) checks the published
  tarball: required files, no internal paths, and a correct `dist/esm`
  marker. CI and `prepublishOnly` run it.
- `tests/types/published-dts.test-d.ts` compiles against `dist`, so the shipped
  declarations and export conditions are verified as a consumer sees them.
- `tests/Metadata.internals.unit.test.js` covers the catalog/DDL layer offline
  with canned catalog rows.
- CI gained a Windows job, `npm audit --omit=dev`, least-privilege permissions,
  concurrency, timeouts and a coverage artifact. Publishing uses npm Trusted
  Publishing through a protected `npm-publish` environment.

### Changed
- **Breaking:** `package.json` exports now resolve declarations per condition
  (`import` → `dist/esm/index.d.ts`, `require` → `dist/cjs/index.d.ts`), and
  `dist/esm` declarations carry explicit `.js` specifiers.
- **Breaking:** the object config is validated in the constructor: `port` must
  be 1–65535, timeouts must be finite and non-negative. A bad value throws
  instead of being passed to `net.connect` or silently disabling a deadline.
- **Breaking:** `release()` on a pool connection is idempotent instead of
  throwing on the second call, so it is safe in `finally`.
- An empty explicit `appName`/`osUser`/`clientHostName` and the rest of the
  `securityLevel`/`sslmode` semantics below are unchanged from the previous
  unreleased pass.
- `SslMode`, `normalizeSslMode`, `resolveTlsPolicy` and `SslModeValue` are
  exported. `resolveTlsPolicy` reports the certificate policy
  (`rejectUnauthorized`, `verifyHostname`) separately from the handshake
  security level.
- `createDiagnostics()` and the `Diagnostics` type are exported, so code that
  inspects or resets the counters shares one definition with the driver.
- `allowsPlaintext()` is exported alongside `SecurityLevel`.
- **Breaking:** `NzConnectionConfig.securityLevel` is typed as
  `SecurityLevelValue` instead of `string`, and an unknown value now throws in
  the constructor. A connection string with a misspelled `securityLevel` or
  `sslmode` fails to parse instead of degrading to a plaintext session.
- `sslmode` now distinguishes `verify-ca` from `verify-full`. Previously both
  mapped to the same security level, so `verify-full` could never check the
  hostname. `verify-full` now validates the certificate against the configured
  host; `require`/`verify-ca` validate the chain only.
- `OnlyUnsecuredSession` is enforced. If the server insists on TLS, `connect()`
  fails instead of silently upgrading.
- `?rejectUnauthorized=` accepts `TRUE`, `yes`, `on` and `1` in any case;
  unrecognised values are an error instead of being read as `false`.
  An explicit value is no longer overridden by a later `sslmode=require`.
- `?connectionTimeout=` must be a positive integer; an invalid value is an
  error instead of a `NaN` timeout that silently disables the deadline.
- `NzTimeoutError` covers connect and cancel deadlines as well as command
  timeouts. The message text for each site is unchanged.
- The caller's config object is copied instead of mutated.
- `NzConnection` was split: row decoding moved to `protocol/RowDecoder.ts`,
  statement splitting and transaction tracking to
  `protocol/transactionState.ts`, the TLS policy to `sslMode.ts`.

### Fixed
- Binary `TIMETZ` values rendered the zone offset with the opposite sign
  (`'12:34:56+02'` came back as `12:34:56-02`). The wire stores the zone as
  seconds *west* of UTC, so the displayed sign must be inverted; a stored zero
  stays `+00` because Netezza normalises `-00` to `+00`. The decoder now
  matches the server's own text rendering, and a live test compares both
  protocols.
- A pool with `min > 0` no longer crashes the process when a warmup connection
  fails and no `error` listener is attached, and it retries the warmup with
  exponential backoff instead of staying below `min` forever.
- A queued checkout that timed out while its replacement connection was still
  connecting left that connection without an owner, so a `max: 1` pool never
  handed out another connection and `end()` hung. The late client now goes to
  the idle queue.
- `connect()` clears the previous session's protocol state, so an instance that
  faulted or timed out can open a fresh session instead of failing every later
  command with "reconnect is required".
- `cancel()` keeps its deadline for the whole request; a server that accepts
  the cancel socket and never closes it no longer leaves the promise pending.
- `ROLLBACK TO SAVEPOINT` no longer marks the transaction closed, which had let
  the pool skip rollback-on-release and leak uncommitted data.
- A reader released while it still owns the protocol stream, or after a frame
  boundary was lost, is removed from the pool instead of being idled and
  failing the next checkout.
- `NzDataReader.close()` rethrows a protocol fault from the drain instead of
  swallowing it, and `query()` now returns notices that arrive after
  `CommandComplete`.
- `NzPool.end()` waits for the sockets to finish closing before resolving, and
  `maxLifetimeSeconds` now also applies to `min` warmup connections.
- `getColumns()` on an unqualified name that exists in several schemas throws
  instead of returning a merged column list.
- `DbosTupleDesc.clear()` now resets the scalar header fields, so a cleared
  descriptor no longer reports a stale field count.
- Resetting the diagnostics counters keeps the decoder attached to the live
  object; previously the counters silently stopped increasing after a reset.
- An explicit empty `appName`/`osUser`/`clientHostName` is honoured instead of
  falling back to the detected OS value.

## [3.5.0] - 2026-11-11

### Added
- Per-result-set, per-column value deduplication (`valueCache`, enabled by
  default): repeated strings, numeric text, DATE, TIME and TIMESTAMP values
  return the same immutable object instead of being decoded and allocated
  again. The cache is bounded per column, disables itself on high-cardinality
  columns, and can be turned off with `valueCache: false`. `diagnostics`
  exposes `valueCacheHits`, `valueCacheMisses`, `valueCacheInsertions`,
  `valueCacheRejected` and `valueCacheDisabledColumns`.
- `NzDate`, `NzTimestamp` and `NzTime` are exported from the package.

### Changed
- DATE and TIMESTAMP results are immutable `NzDate`/`NzTimestamp` subclasses:
  `instanceof Date` and every read method are preserved, but mutators such as
  `setHours` throw. Copy with `new Date(value)` when a mutable value is
  needed. TIME results are immutable `NzTime` objects with the same
  `toString()` form as before.
- NUMERIC cache keys use the decoded storage width, so repeated NUMERIC values
  are shared across rows.

### Fixed
- `microseconds` remains a non-enumerable property on TIMESTAMP values.

## [3.4.4] - 2026-10-23

### Changed
- Faster result reading, measured offline on the C# reference driver's replay
  captures (see `PERFORMANCE.md`): fact200k (200000×7) full read 165 → 58 ms,
  dimdate (3652×19) 6.5 → 4.2 ms, a 50000-row text-protocol result 270 → 53 ms.
  Returned values and their JS types are unchanged (pinned by golden digests).
- Closing a reader early skips the unread rows by length instead of decoding
  them (fact200k read one row + close: 150 → 6 ms).
- `read()` returns already-decoded rows without resuming the response
  generator; NUMERIC, TIMESTAMP, TIME and text-protocol values are decoded
  without BigInt, regex or intermediate strings; short strings skip the native
  decoder.

### Fixed
- The internal read buffer doubled on every large result and was never
  released (one connection reading fact200k repeatedly held 8, 16, 32 then
  64 MiB). It now stays bounded and is released after a large response.
- A malformed row that was already in the read-ahead batch raised its protocol
  error from an earlier `read()` (or from `executeReader()`) instead of the
  `read()` that reaches it.

- Binary VARCHAR/NVARCHAR values of 32766 characters or more were returned as
  an empty string: the 2-byte length prefix was read as signed.
- Binary TIMESTAMP values before 2000-01-01 with a sub-millisecond part were
  rounded toward 2000 instead of down (`1999-12-31 23:59:59.999999` became
  `2000-01-01 00:00:00.000`).

### Added
- Offline replay tests and benchmark: `tests/Replay.unit.test.js`,
  `npm run bench:replay` (fixtures shared with the C# and Rust drivers).

## [3.3.0] - 2026-09-27

### Added
- `NzConnection.meta` catalog and DDL helpers (`NzMetadata`, exported from the
  package root): schemas, databases, tables, columns (including detailed
  columns), views, procedures, functions, synonyms, sessions, sequences,
  users, groups, query history, keys, constraints, distribution/organize keys,
  object details and search, comments and owners.
- DDL reconstruction for tables, views, procedures, external tables and
  synonyms, including batch helpers (e.g. `getTablesDdl`) that report a
  per-object error instead of failing the whole batch.
- Tests: `tests/MetadataDdl.unit.test.js` (offline DDL reconstruction) and
  `tests/Metadata.smoke.test.js` (live appliance coverage).

## [3.2.2] - 2026-09-19

### Fixed
- Preserve Netezza error diagnostics end to end: hardened legacy handshake
  error-text framing and structured `NzDatabaseError` field parsing so server
  severity, code, detail and hint survive to callers and the SQL editor error
  view.
- Tests: extended `tests/Handshake.unit.test.js` and
  `tests/NzDatabaseError.unit.test.js`, plus live
  `tests/LiveErrorHandling.smoke.test.js`.

## [3.2.1] - 2026-09-17

### Added
- `NzConnection.inTransaction` exposes whether the session is inside an
  explicit transaction. Netezza does not report the transaction status in
  `ReadyForQuery`, so it is tracked from the statements the driver sends; the
  scan ignores string literals, quoted identifiers, dollar-quoted and
  `AS BEGIN_PROC ... END_PROC` bodies, and comments.
- `NzPool` option `rollbackOnRelease` (default `true`): a connection released
  while an explicit transaction is open is rolled back before it returns to the
  idle queue. Set it to `false` to restore the previous, pass-through release.
- Tests: `tests/TransactionTracking.unit.test.js`,
  `tests/PoolTransaction.unit.test.js`, and new live pool cases in
  `tests/NzPoolTests.smoke.test.js`.

### Fixed
- `NzPool.query()` / `NzPool.executeNonQuery()` no longer destroy a healthy
  connection when a statement fails with a SQL error. Only protocol faults and
  socket failures remove the client; a `NzDatabaseError` keeps the session,
  which avoids a full reconnect (and a new backend session) after every
  mistyped table or column name.

## [3.2.0] - 2026-09-16

### Added
- C# reference runner batch mode (`tools/csharp-reference --batch`): one
  process and one connection for many queries, with per-query error capture.
- Full C# compatibility suite (`tests/CSharpComparison.test.js`,
  `npm run test:reference:full`) porting the ~700-query ODBC corpus
  (`tests/helpers/referenceQueries.js`) with strict column/value comparison
  plus a closed list of representation equivalences (float32 print format,
  28-digit decimal limit, empty-string vs null, timestamp skew).
- Shared `tests/helpers/csharpReference.js` used by both the smoke and full
  C# suites (single build, batched runs, typed-JSON normalization).

### Removed
- Legacy ODBC compatibility suites (`tests/OdbcComparison.test.js`,
  `tests/OdbcComparison.smoke.test.js`, `tests/BenchmarkODBCvsNative.test.js`)
  and the `odbc` dev dependency; C# `JustyBase.NetezzaDriver` is now the sole
  live compatibility reference.
- `LINUX_ODBC_FIX.md` and the ODBC-only example tools
  (`tools/examples/verify_driver.js`, `tools/examples/benchmark_comparison.js`).

## [3.1.0] - 2026-09-05

### Added
- Generic buffered queries: `query<T>()` on `NzConnection` and `NzPool` returns
  `QueryResult<T>` with `rows: T[]` (default `QueryResultRow` =
  `Record<string, unknown>`); existing untyped calls keep the strict-`unknown`
  contract unchanged.
- Generic streaming readers: `executeReader<T>()` on connections and
  `NzCommand`, `NzDataReader<T>`, typed `getRowObject<Row>()`, and typed async
  iteration over rows.
- Typed `NzDataReader.currentRow` / `getValues()` derived from the shared row
  type `TRow`, with a per-call `getValues<V>()` override.
- Developer tooling: Biome lint (`npm run lint`), `npm run typecheck` scripts,
  and compile-time type tests under `tests/types/`
  (`npm run typecheck:types`), all wired into CI. `npm run check` runs the
  complete offline quality gate (format, lint, typecheck, type tests).

## [3.0.0] - 2026-08-26

### Breaking
- Node.js support now starts at `>=22.0.0`; Node.js 18 and 20 are no longer supported.

### Changed
- CI validates the supported Node.js 22 and 24 LTS lines.

## [2.4.5] - 2026-08-26

### Fixed
- Streaming readers now report the end of the current result set as soon as Netezza sends `CommandComplete`, without waiting for the later `ReadyForQuery`. Call `nextResult()` to advance to another row-returning result, or `close()` to drain the remaining protocol messages and release the connection.
- Async iteration now closes and drains streaming readers automatically after natural completion, releasing the connection for the next command.
- SQL parameter substitution now ignores placeholders inside quoted strings, identifiers, comments, and dollar-quoted bodies.
- Length-prefixed protocol fields and DBOS row bounds are validated defensively; malformed responses poison the connection and require reconnecting instead of allowing an unsafe connection to return to a pool.
- Legacy Netezza authentication errors returned as NUL-terminated text are now surfaced as database errors while malformed binary response lengths remain rejected.
- Pool shutdown and handshake/connection timeout races now reject pending checkouts and cannot resurrect removed clients.
- CI now tests the supported Node.js 22 and 24 LTS lines and reports coverage for the offline unit suite.

### Changed
- The build invokes TypeScript through its explicit JavaScript entry point, avoiding the extensionless launcher incompatibility on older Node.js runtimes.

## [2.4.4] - 2026-08-19

### Fixed
- Virtual external-table imports now send all `DATA` frames before the terminal `DONE` frame, preventing buffered streams from being truncated or rolled back.
- Added unit and live integration coverage for virtual import streams, backpressure, progress reporting, and stream failures.

## [2.4.3] - 2026-08-19

### Added
- Configurable `clientType` for object-based connections. The default is the IBM Node.js client type `15`, with `ClientTypeId.SqlDotnet` (`11`) and other signed 16-bit values available for compatibility.

## [2.4.2] - 2026-08-18

### Changed
- `commandTimeout` now rejects `execute()` / `executeReader()` immediately with `Command execution timeout`; `cancel()` runs in the background. The previous `Command execution timeout (Cancel failed: ...)` variant is gone, and the timeout can no longer lose the race to a concurrent `Socket closed/ended during read` error.

### Fixed
- Race between `connection.close()` and a timed-out `executeReader()`: `close()` waits for the in-flight protocol read to settle before clearing `_stream`, so listener cleanup no longer throws `TypeError: Cannot read properties of null (reading 'removeListener')`.
- Read paths (`_ensureBufferData`, `_readBytesSlow`, `_feedBuffer`) use a locally captured stream and throw a clean `Connection is closed` error instead of a `TypeError` when a reader is consumed after the connection has been closed.
- Idempotent listener cleanup in `_waitForReadable` (single-settle guard).
- If an `executeReader()` times out but the underlying execution still completes, the orphaned reader is now closed so `_executing` is released and the connection is not permanently blocked.

## [2.4.1] - 2026-07-25

### Fixed
- Reject execute/query while the connection is closing or already closed (`_closing` / `_connected` guards).
- `connection.execute(sql)` / `executeNonQuery` now report SELECT row counts (from CommandComplete when present, otherwise drained row count) instead of leaving `-1`.
- External-table socket writes settle only after the write callback (or drain), so a late write error cannot be ignored after an early resolve.

## [2.4.0] - 2026-07-25

### Added
- pg-style `connection.query()` / `pool.query()` returning buffered `QueryResult` (`rows`, `rowCount`, `fields`, `notices`).
- Connection URI support via `parseConnectionString` and `new NzConnection('netezza://...')` / `nz://`.
- Structured `NzDatabaseError` with PostgreSQL-style field parsing (`severity`, SQLSTATE `code`, detail, hint).
- Shared SQL parameter helpers (`escapeLiteral`, `substituteParameters`) with honest client-side escaping semantics.
- Socket transport abstraction (`SocketTransport`) for clearer I/O boundaries.
- Offline unit tests (`npm run test:unit`) for parameters, errors, and connection strings; CI runs them on every push/PR.
- Dual CJS + ESM package layout (`dist/cjs`, `dist/esm`) with `exports` / `module` / `sideEffects: false`.
- Typedoc script (`npm run docs`); TypeDoc still peers on TypeScript 6.x, so the repo uses `legacy-peer-deps` (see `.npmrc`).
- `NOTICE` included in the published package.
- Dependabot updates for GitHub Actions; npm publish with `--provenance` and release-tag/version assertion.
- `.env.example` and `getNzConfig` test helper (`NZ_DEV_*`, `NZ_USE_LAB_DEFAULTS`).

### Changed
- Package version **2.4.0**; Node `engines` softened to `>=18.18.0`.
- TypeScript bumped to ^7.0.2.
- Integration tests no longer hardcode lab host credentials; suites skip when env is missing.
- README leads with pg-style quick start; ADO.NET API documented as a secondary streaming style.

## [2.3.3] - 2026-07-24

### Fixed
- Kept TypeScript on the 6.x line for `ts-jest` peer compatibility after the 2.3.2 tooling experiment.

### Changed
- Release packaging and dependency alignment for a clean 2.3.x publish.
- Removed `ts-jest` from the development toolchain once it was no longer required.

## [2.3.2] - 2026-07-24

### Changed
- Removed ESLint from the development toolchain.
- Attempted a TypeScript 7 bump (later reverted in 2.3.3 for peer-dependency compatibility).

> Note: This version may not have published cleanly to npm; prefer 2.3.3 or later.

## [2.3.1] - 2026-07-24

### Fixed
- Drain orphaned/stale backend protocol responses before starting the next query so the connection stays in sync after cancelled or interrupted work.

### Changed
- Dependency upgrades bundled with the 2.3.x maintenance line.

## [2.3.0] - 2026-07-11

### Changed
- Further optimized DBOS row parsing for large result sets.
- Dependency upgrades in `package-lock.json`.

## [2.2.0] - 2026-05-23

### Added
- Parameter support on `NzCommand` / `createCommand`, including parameter substitution during query execution.
- Cancel-operation timeout support.

### Changed
- Enhanced SSL security handling.
- Optimized DBOS row parsing with buffer-based parsers and batch processing.
- Refactored `TimeValue` to avoid duplicated type definitions.
- Cross-platform debug test script improvements.

### Fixed
- Prevented stale command cancellations from disrupting later work.
- Improved `readBytes` to accumulate partial socket reads until the required byte count is available.
- Simplified command-number initialization and increment logic.

## [2.1.0] - 2026-05-16

### Added
- Built-in connection pool (`NzPool`) with configurable limits, timeouts, and idle management.
- Comprehensive pool and notice-handling tests.

### Changed
- Updated development dependencies.

## [2.0.0] - 2026-04-03

### Breaking Changes
- Loose text-protocol queries now return the same JavaScript value types as table-backed binary queries when the server exposes a known type OID. Queries such as `SELECT true::BOOLEAN`, `SELECT '2024-12-11'::DATE`, `SELECT '2024-12-11 14:30:00'::TIMESTAMP`, and `SELECT 12345::BIGINT` no longer come back as raw strings.
- `BOOL` now returns `boolean`, `BYTEINT`/`INT2`/`INT4`/`OID` return `number`, `INT8` returns `bigint`, `DATE`/`TIMESTAMP`/`TIMESTAMPTZ`/`ABSTIME` return `Date`, and `NUMERIC` follows the same precision-preserving `number | string` rule on both protocol paths.

### Changed
- Reduced row-decoding overhead in both text and binary paths by caching per-column parsers, precomputing null-bitmap lookups, caching reader metadata, and replacing the legacy binary `NUMERIC` decoder with a `BigInt`-based implementation.
- `getSchemaTable()` and `getColumnMetadata()` now report `BigInt` for `INT8` columns so schema metadata matches the runtime value contract introduced in `2.0.0`.
- Consolidated the unreleased 1.1.1 metadata work into this release so the changelog reflects the actual published history.

### Fixed
- Unified text-protocol `DataRow` conversion with the existing binary/DBOS conversion contract so `SELECT ...` and `SELECT ... FROM table` no longer disagree on value types for booleans, integers, numerics, dates, timestamps, and known system OIDs.
- `getSchemaTable().Rows[].AllowDBNull` now uses DBOS tuple-descriptor nullability when available instead of always reporting `true`.
- SSL tests no longer depend on hardcoded `D:\DEV\Others\keys\...` paths. The valid-certificate test is now gated by `NZ_SSL_CERT_PATH`, and the invalid-certificate fixture is created in the system temp directory.
- External-table tests and example scripts no longer depend on machine-specific temp paths such as `C:\DEV\TMP`; they now use `NZ_LOCAL_TMP_DIR` or the operating-system temp directory.
- Corrected live Netezza metadata mapping for Unicode text OIDs: `2530` now reports `NVARCHAR` instead of `DATE`, and `2522` now reports `NCHAR` instead of `UNKNOWN(2522)`.
- Kept `DATE` mapping exclusive to provider OID `1082` and aligned `getSchemaTable()` with `getTypeName()` so Unicode text families stay string-like.
- Preserved declared character lengths from `typeMod` in metadata and schema rows for character families such as `VARCHAR(32)`, `NVARCHAR(32)`, and `NCHAR(8)`.
- Added live metadata mappings for `BYTEINT` (`2500`), system `OID` (`26`), and system `ABSTIME` (`702`) so these no longer surface as `UNKNOWN(...)`.

### Added
- Added regression coverage for typed loose `BOOLEAN`, `DATE`, `TIMESTAMP`, and `NUMERIC` queries so text-protocol consistency is enforced in smoke/full tests.
- Added numeric-conversion parity tests and an appliance-backed scenario benchmark harness for measuring real performance changes before keeping them.
- Added public metadata helpers on `NzDataReader`: `getProviderType()`, `getTypeModifier()`, `getTypeLength()`, `getDeclaredTypeName()`, and `getColumnMetadata()`.
- Added live smoke/full coverage for `VARCHAR`, `NVARCHAR`, `NCHAR`, `NATIONAL CHARACTER VARYING`, `CURRENT_DATE`, and `CURRENT_TIMESTAMP` metadata.
- Added live smoke coverage for `BYTEINT`, `_V_TABLE.OBJID` (`OID`), and `_V_TABLE.CREATEDATE` (`ABSTIME`) metadata.

## [1.1.0] - 2026-02-16

### Breaking Changes

⚠️ **This release contains breaking changes for TypeScript users.**

#### Changed return types from `any` to `unknown`

The following methods now return `unknown` instead of `any`, requiring explicit type assertions:

- `NzDataReader.getValue(index)` - Returns `unknown` instead of `any`
- `NzDataReader.getValueByName(name)` - Returns `unknown` instead of `any`
- `NzDataReader.getValues()` - Returns `unknown[]` instead of `any[]`
- `NzDataReader.getRowObject()` - Returns `Record<string, unknown>` instead of `Record<string, any>`
- `NzDataReader.currentRow` - Is now `unknown[]` instead of `any[]`

**Migration guide:**
```typescript
// Before (1.0.x)
const value = reader.getValue(0);
const str = value.toUpperCase(); // No error

// After (1.1.0)
const value = reader.getValue(0) as string; // Or use specific getters
const str = reader.getString(0); // Recommended
```

#### Changed return type of `NzCommand.execute()`
- Now returns `Promise<boolean>` instead of `Promise<void>`
- This may affect code that explicitly checked for void return type

### Changed
- Strengthened TypeScript typings and refactors across `src/NzCommand.ts`, `src/NzConnection.ts`, and `src/NzDataReader.ts` (improved interfaces, `unknown` types, exported generator/column types).
- Improved buffer-pool and streaming read logic in `NzConnection` for better performance and lower GC pressure.
- Added external table log handling: saving `.nzlog`, `.nzbad`, and `.nzstats` files to configured `LOGDIR` during external table operations.
- Fixed command/reader return types, timeout handling, and error typing for safer runtime behavior.
- Added/updated tests in `tests/ExternalTableTests.test.js` covering external table logging and `.nzbad` import scenarios.

## [1.0.1] - 2026-02-14

### Changed
- Version bump to 1.0.1 for release

## [1.0.0] - 2025-02-14

### Added
- Initial release of `@justybase/netezza-driver`
- Native TypeScript driver for IBM Netezza / PureData System for Analytics
- Direct connection to Netezza databases without ODBC drivers or external dependencies
- ADO.NET-style API with Connection/Command/Reader pattern
- SSL/TLS support for encrypted connections
- Full TypeScript type definitions and declarations
- High-performance buffer pooling for large result sets
- Support for all Netezza data types with proper type conversions
- Query cancellation support
- External table operations (import/export)
- Transaction handling
- Connection timeout configuration
- Comprehensive test suite (smoke tests + full tests)
- GitHub Actions CI/CD pipeline
- Apache 2.0 license

### Technical Details
- Pure TypeScript implementation with no native bindings
- Compatible with Node.js 18.0.0 and above
- Supports CommonJS module format
- Includes debug logging support via `debug` package

[5.0.1]: https://github.com/justybase/justybase_netezza_node_driver/compare/v5.0.0...v5.0.1
[5.0.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/v4.0.1...v5.0.0
[4.0.1]: https://github.com/justybase/justybase_netezza_node_driver/compare/v4.0.0...v4.0.1
[4.0.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.5.0...v4.0.0
[3.5.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.4.4...v3.5.0
[3.4.4]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.4.3...v3.4.4
[3.4.3]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.4.2...v3.4.3
[3.4.2]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.4.1...v3.4.2
[3.4.1]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.4.0...v3.4.1
[3.4.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.3.0...v3.4.0
[3.3.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.2.2...v3.3.0
[3.2.2]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.2.1...v3.2.2
[3.2.1]: https://github.com/justybase/justybase_netezza_node_driver/compare/v3.2.0...v3.2.1
[2.4.3]: https://github.com/justybase/justybase_netezza_node_driver/compare/2.4.2...2.4.3
[2.3.3]: https://github.com/justybase/justybase_netezza_node_driver/compare/2.3.2...2.3.3
[2.3.2]: https://github.com/justybase/justybase_netezza_node_driver/compare/2.3.1...2.3.2
[2.3.1]: https://github.com/justybase/justybase_netezza_node_driver/compare/2.3.0...2.3.1
[2.3.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/2.2.0...2.3.0
[2.2.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/2.1.0...2.2.0
[2.1.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/2.0.0...2.1.0
[2.0.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/1.1.0...2.0.0
[1.1.0]: https://github.com/justybase/justybase_netezza_node_driver/compare/1.0.1...1.1.0
[1.0.1]: https://github.com/justybase/justybase_netezza_node_driver/compare/1.0.0...1.0.1
[1.0.0]: https://github.com/justybase/justybase_netezza_node_driver/releases/tag/1.0.0
