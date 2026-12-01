/**
 * The board only answers requests addressed to this machine by a loopback name.
 *
 * Listening on 127.0.0.1 keeps the network out, but not the browser: with DNS
 * rebinding, a page on `evil.example` re-resolves its own name to 127.0.0.1
 * and talks to the board as `Host: evil.example:3000`. `Origin` and `Host`
 * then match, so the same-origin check of the human session passes, and the
 * page receives its own session cookie on navigation. Refusing any Host that
 * is not a loopback name, before routing and before issuing the cookie,
 * closes that path.
 *
 * Only the host name is checked, not the port: an attacker controls the name,
 * never the loopback address, and the Vite dev proxy forwards `/api` with
 * `Host: localhost:5173`.
 */
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);

/** The host name of a `Host` header, without port or IPv6 brackets, in lower case. */
export function hostName(hostHeader: string): string {
	const value = hostHeader.trim().toLowerCase();
	if (value.startsWith("[")) {
		const end = value.indexOf("]");
		return end > 0 ? value.slice(1, end) : value;
	}
	const colon = value.lastIndexOf(":");
	return colon >= 0 ? value.slice(0, colon) : value;
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
	if (!hostHeader) return false;
	return LOOPBACK_NAMES.has(hostName(hostHeader));
}

/**
 * ITEM-9: the address of the peer that opened the connection. Unlike `Host`,
 * which the client writes, this comes from the operating system's socket, so a
 * client cannot choose it. It keeps the board local even if the listening
 * address is ever widened (a `0.0.0.0` bind to reach it from WSL, say).
 */
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLoopbackAddress(address: string | undefined): boolean {
	if (!address) return false;
	return LOOPBACK_ADDRESSES.has(address.toLowerCase());
}
