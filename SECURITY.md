# Security Policy

## Supported Versions

Security fixes are prioritized for the latest published release of `@justybase/netezza-driver`. Older versions may not receive backports unless a critical issue warrants it.

## Reporting a Vulnerability

Please report security vulnerabilities privately whenever possible.

1. Prefer [GitHub Security Advisories](https://github.com/justybase/justybase_netezza_node_driver/security/advisories/new) for this repository.
2. If you cannot open a private advisory, open a GitHub issue and mark it clearly as a security concern so maintainers can triage it quickly.

Include as much detail as you can:

- Affected package version(s)
- Impact and attack scenario
- Steps to reproduce or a minimal proof of concept
- Any suggested remediation

We will acknowledge reports as soon as practical, assess the impact, and coordinate a fix and disclosure timeline. Please do not disclose vulnerabilities publicly until a fix is available or maintainers confirm disclosure is appropriate.

## Security notes for users

- Supply credentials through configuration objects or connection strings you keep private; never log or commit them.
- Prefer `sslmode=verify-full` (with `sslTargetHost` when dialing a tunnel) so the certificate and hostname are verified.
- `PreparedStatement`-style `$1` parameters are rendered as quoted SQL literals on the client; both the SQL template and parameter values must be trusted.
- External-table transfers are authorized only by the SQL statement the client actually sent. The statement must be fully parseable, name `EXTERNAL` with `REMOTESOURCE` in a construct that follows the external-table grammar directly to `USING (...)`, and the server-named path must match a literal from that statement in the declared direction (`CREATE EXTERNAL TABLE '...'`, `FROM EXTERNAL '...'` or `DATAOBJECT('...')` inside `USING`).
- Ordinary external-table load/unload files require `localDataDir` and must resolve inside it. The target and intermediate directories below the root are checked for symlinks/reparse points. Windows device paths (`\\.\`, `\\?\`, `//./`, `//?/`) are refused except a simple named pipe (`\\.\pipe\NAME`), which is passed through untouched along with registered virtual import streams (still requiring a matching SQL literal).
- Diagnostic logs are always written inside `localDataDir` under a validated simple name and log type (`1`/`2`/`3` -> `.nzlog`/`.nzbad`/`.nzstats`), never at the server-supplied directory. A matching `LOGDIR` must be declared in the statement; a log transfer without one is drained and ignored without writing a file and without faulting the connection. Existing logs are preserved with `.2`/`.3` suffixes. Each load/unload path may transfer only once per statement, server-supplied names are length-bounded, at most three log files are accepted, and an unload opened but never completed is closed with its newly created empty file removed.
- Any refusal raises `ExternalTableRefusedException` (SQLState `08006`) and faults/closes the connection; reconnect instead of reusing it. `externalTableTransfers=false` refuses every transfer (including during connection bootstrap and drain) with no bypass.
- Residual risk: path checks are path-based rather than handle-based, so a local attacker able to swap entries inside a writable `localDataDir` between validation and open (symlink TOCTOU) is outside this model. Keep `localDataDir` private to the application account.

Supported releases receive security fixes in new versions; see `CHANGELOG.md` for the current version's security changes.
