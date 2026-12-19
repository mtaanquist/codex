// Database error classification. Import-free (like queues.ts) so modules the
// worker uses can import it; db/index.ts reads $env and cannot be.

/** Whether a thrown database error is a unique-constraint violation, of the
 * named constraint or index when one is given. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
	const cause = (err as { cause?: { code?: string; constraint?: string } })?.cause;
	return cause?.code === '23505' && (constraint === undefined || cause.constraint === constraint);
}

/** Whether a thrown database error is a serialization failure (safe to retry). */
export function isSerializationFailure(err: unknown): boolean {
	return (err as { cause?: { code?: string } })?.cause?.code === '40001';
}

/** Whether a thrown database error is a detected deadlock (safe to retry). */
export function isDeadlock(err: unknown): boolean {
	return (err as { cause?: { code?: string } })?.cause?.code === '40P01';
}

/** Whether a thrown database error is a foreign-key violation. */
export function isForeignKeyViolation(err: unknown): boolean {
	return (err as { cause?: { code?: string } })?.cause?.code === '23503';
}

/** Whether a thrown database error is a lock not taken within lock_timeout. */
export function isLockTimeout(err: unknown): boolean {
	return (err as { cause?: { code?: string } })?.cause?.code === '55P03';
}

/** Whether a thrown error may pass when the same work is tried again soon:
 * the connection, the server's resources or a clash with another transaction,
 * rather than the work itself. */
export function isTransientDbError(err: unknown): boolean {
	const cause = (err as { cause?: unknown })?.cause ?? err;
	const code = (cause as { code?: unknown })?.code;
	if (typeof code !== 'string') {
		return /connection|timeout|terminated/i.test(String((cause as Error)?.message ?? cause));
	}
	// The server's own errors carry a severity; their code is a SQLSTATE:
	// classes 08, 40, 53, 57, 58, and 55P03 (lock not available).
	if ('severity' in (cause as object)) {
		return /^(08|40|53|57|58)/.test(code) || code === '55P03';
	}
	// Node's system errors: ECONNRESET, EPIPE and the like, not ERR_* (bugs).
	return /^E[A-Z]+$/.test(code);
}
