/**
 * Raised when a command, connection attempt or cancel request exceeds its
 * deadline.
 *
 * Timeouts are detected by type/code rather than by matching the message text,
 * so internal cleanup logic keeps working if the wording ever changes.
 * The default message ("Command execution timeout") is preserved for callers
 * that already match on it; the other entry points pass their own text.
 */
export class NzTimeoutError extends Error {
    readonly code = 'NZ_TIMEOUT';

    constructor(message = 'Command execution timeout') {
        super(message);
        this.name = 'NzTimeoutError';
        Object.setPrototypeOf(this, new.target.prototype);
    }
}

/** Narrowing helper usable from plain JavaScript callers too. */
export function isNzTimeoutError(error: unknown): error is NzTimeoutError {
    if (error instanceof NzTimeoutError) return true;
    return (
        typeof error === 'object' &&
        error !== null &&
        (error as { name?: unknown }).name === 'NzTimeoutError' &&
        (error as { code?: unknown }).code === 'NZ_TIMEOUT'
    );
}
