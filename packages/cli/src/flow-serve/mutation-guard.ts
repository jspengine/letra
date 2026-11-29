import type { IncomingMessage } from "node:http";
import { sendError } from "./http.js";
import type { RouteHandler } from "./router.js";

/** Methods that never change state; everything else is a mutation. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * ITEM-11 AC5: one guard for every state-changing request to the board API.
 *
 * A mutation is any request to `/api/*` whose method is not GET, HEAD or
 * OPTIONS. It needs the human session this server issued (signed cookie and
 * same origin), checked here once, before any route runs. Routes no longer
 * have to remember the check: a route that forgets fails closed instead of
 * opening a gap (as `/api/move` and `PATCH /api/workflow` did).
 *
 * Register it first in the router. It answers only refusals; an accepted
 * request falls through to the routes (`false`).
 */
export function createMutationGuard(
	resolveHumanActor: (req: IncomingMessage) => string | null,
): RouteHandler {
	return ({ req, res, path, method }) => {
		if (!path.startsWith("/api/")) return false;
		if (SAFE_METHODS.has(method.toUpperCase())) return false;
		if (resolveHumanActor(req)) return false;
		sendError(res, 403, "HUMAN_CONFIRMATION_REQUIRED");
		return true;
	};
}
