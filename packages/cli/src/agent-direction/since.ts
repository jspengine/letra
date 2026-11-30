/**
 * ITEM-47 (spec direcao-so-o-que-mudou): `letra direction --since <revision>`
 * and `get_direction` with `since`.
 *
 * An agent that already holds a direction asks "is it still the current one?"
 * before it concludes. The answer is one of two, and nothing is stored to give
 * it: the revision the agent holds is compared with the current revision of the
 * scope it asked for.
 *
 * - the same revision: `{ unchanged: true, revision, scope }`, about 120 characters;
 * - any other revision (older, newer, or from another scope): the lean direction
 *   the agent would get anyway, marked `changed: true` and carrying `since`.
 *
 * A revision is a hash of the direction of one scope, so a revision of another
 * scope never matches by chance: the safe answer is "changed".
 */

/** The shape of every direction revision (`sha256:` and 64 lowercase hex digits). */
export const REVISION_PATTERN = /^sha256:[a-f0-9]{64}$/;

export const INVALID_SINCE = "INVALID_SINCE";

export function isRevision(value: unknown): value is string {
	return typeof value === "string" && REVISION_PATTERN.test(value);
}

/** The refusal text for a `since` that is not a revision. Nothing is answered as "changed". */
export function invalidSinceMessage(value: unknown): string {
	return `since deve ter o formato sha256:<64 hexadecimais minúsculos> (a revisão devolvida pela direção ou por uma operação); recebido: ${JSON.stringify(value)}`;
}

export interface UnchangedAnswer {
	unchanged: true;
	revision: string;
	scope: string;
}

/**
 * The answer to a `since`. `direction` is the current direction of the scope
 * asked for; `lean` is what would be printed for it (the lean or the full form).
 * `since` must already be a valid revision (`isRevision`).
 */
export function answerSince<T extends { revision: string }>(
	direction: { revision: string; scope: string },
	lean: T,
	since: string,
): UnchangedAnswer | (T & { since: string; changed: true }) {
	if (since === direction.revision) {
		return { unchanged: true, revision: direction.revision, scope: direction.scope };
	}
	return { ...lean, since, changed: true };
}
