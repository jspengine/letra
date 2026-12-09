import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveOperationDirection } from "../agent-direction/service.js";
import { FlowServer } from "../commands/flow-serve.js";
import type { Item, Workflow } from "../commands/flow-init.js";
import {
	claimOperation,
	completeAcOperation,
	type OperationResult,
	requestPassageOperation,
	submitEvidenceOperation,
} from "../domain-operations/service.js";
import { publishSigned } from "../test/publish-signed.js";
import { createWorkflowDefinition } from "../workflow-versions/service.js";
import { ensureSharedHarness } from "../workspace/resolution.js";
import { clearWorkspaceCache, getLetraDir } from "../workspace/resolver.js";
import type { RequestContext } from "./request-context.js";
import type { RouteHandler } from "./router.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

// ITEM-79 (spec board-sem-escrita-de-retrato): no board write undoes an item
// change made by another request or process between the route's read of the
// workflow and its write.

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return { ...actual, homedir: () => home.dir || actual.homedir() };
});

const HUMAN = "human:owner";
const roots: string[] = [];
const servers: FlowServer[] = [];
const receivers: ReturnType<typeof createServer>[] = [];

beforeAll(() => {
	home.dir = mkdtempSync(join(tmpdir(), "letra-board-config-home-"));
	roots.push(home.dir);
	ensureSharedHarness("v0.2.0");
});

afterEach(() => {
	for (const server of servers.splice(0)) server.stop();
	for (const receiver of receivers.splice(0)) receiver.close();
	clearWorkspaceCache();
	vi.restoreAllMocks();
	for (const root of roots.splice(0).filter((dir) => dir !== home.dir))
		rmSync(root, { recursive: true, force: true });
});

const STAGES = [
	{ id: "spec-review", name: "Spec review", order: 0 },
	{ id: "code", name: "Code", order: 1 },
	{ id: "review", name: "Review", order: 2 },
	{ id: "done", name: "Done", order: 3 },
];

interface Fixture {
	root: string;
	project: string;
}

/** Data directory with a published version: ITEM-1 in `code` (one AC), ITEM-2 waiting at a human gate. */
function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "letra-board-config-"));
	useWorkspaceFixture(root);
	roots.push(root);
	const project = mkdtempSync(join(tmpdir(), "letra-board-config-project-"));
	useWorkspaceFixture(project);
	roots.push(project);
	mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
	writeFileSync(
		join(fixtureDir(root), "identity", "local.json"),
		JSON.stringify({
			id: HUMAN,
			osUser: "owner",
			hostname: "test",
			createdAt: new Date().toISOString(),
		}),
	);
	for (const spec of ["s1", "other"]) {
		mkdirSync(join(fixtureDir(root), "specs", spec), { recursive: true });
		writeFileSync(
			join(fixtureDir(root), "specs", spec, "spec.md"),
			"# Spec\n\n## Acceptance Criteria\n- [ ] **AC1**: concurrency\n",
		);
	}
	const workflow: Workflow = {
		version: "1.0",
		name: "Board",
		description: "Board config writes",
		createdAt: "2026-11-29T00:00:00.000Z",
		updatedAt: "2026-11-29T00:00:00.000Z",
		harnessVersion: "v0.2.0",
		stages: STAGES,
		items: [
			{
				id: "ITEM-1",
				description: "Concurrent item",
				stage: "code",
				spec: "s1",
				createdAt: "2026-11-29T00:00:00.000Z",
			},
			{
				id: "ITEM-2",
				description: "Gate item",
				stage: "spec-review",
				createdAt: "2026-11-29T00:00:00.000Z",
			},
		],
		specLinks: { other: { path: "specs/other/spec.md" } },
		locations: [
			{ id: "loc-1", path: project.replace(/\\/g, "/"), label: "Projeto", adapters: [] },
		],
		tools: [],
	};
	writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(workflow, null, 2));
	const { definition, draft } = createWorkflowDefinition(root, {
		name: "Board flow",
		actor: HUMAN,
		content: {
			name: "Board flow",
			initialStageId: "spec-review",
			stages: [
				{
					id: "spec-review",
					gate: { id: "spec-approved", type: "human", decisions: { approve: "code" } },
				},
				{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] },
				{ id: "review", allow: ["reviewer"], transitions: [{ target: "done" }] },
				{ id: "done", final: true },
			],
		},
	});
	publishSigned(root, definition.id, {
		expectedRevision: draft.revision,
		actor: HUMAN,
		reason: "Publish board flow.",
	});
	return { root, project };
}

const workflowPath = (root: string) => join(getLetraDir(root), "workflow.json");
const readWorkflow = (root: string): Workflow =>
	JSON.parse(readFileSync(workflowPath(root), "utf8"));
const item = (root: string, id: string): Item | undefined =>
	readWorkflow(root).items.find((entry) => entry.id === id);

function accepted(result: OperationResult): string {
	expect([result.outcome, result.reasonCode, result.reason]).toEqual([
		"accepted",
		expect.any(String),
		expect.anything(),
	]);
	return result.afterRevision;
}

/** A claim and a passage of ITEM-1 through the domain operations, then the reviewer's claim. */
async function itemChange(root: string): Promise<Item> {
	const base = { itemId: "ITEM-1", reason: "Concurrent change." };
	let revision = resolveOperationDirection(root, { itemId: "ITEM-1" }).revision;
	revision = accepted(
		await claimOperation(root, {
			...base,
			expectedRevision: revision,
			actor: "implementer",
			executorId: "codex",
			capability: "write_code",
		}),
	);
	revision = accepted(
		await submitEvidenceOperation(root, {
			...base,
			expectedRevision: revision,
			actor: "implementer",
			executorId: "codex",
			evidence: [{ kind: "test", value: "concurrency test", source: "test" }],
		}),
	);
	revision = accepted(
		await completeAcOperation(root, {
			...base,
			expectedRevision: revision,
			actor: "implementer",
			executorId: "codex",
			acId: "AC1",
			evidence: ["concurrency test"],
		}),
	);
	revision = accepted(
		await requestPassageOperation(root, {
			...base,
			expectedRevision: revision,
			actor: "implementer",
			executorId: "codex",
			to: "reviewer",
			summary: "Ready for review.",
			evidence: [],
		}),
	);
	accepted(
		await claimOperation(root, {
			...base,
			expectedRevision: revision,
			actor: "reviewer",
			executorId: "codex",
			capability: "review_code",
		}),
	);
	const changed = item(root, "ITEM-1");
	expect(changed).toMatchObject({ stage: "review", claimedBy: "reviewer" });
	if (!changed) throw new Error("ITEM-1 missing after the operations");
	return changed;
}

interface Board {
	server: FlowServer;
	port: number;
	cookie: string;
	/** Runs before every route, after handleRequest loaded the workflow the routes receive. */
	before: (handler: RouteHandler) => void;
}

async function board(root: string): Promise<Board> {
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const port = (probe.address() as AddressInfo).port;
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	const server = new FlowServer(root, port);
	servers.push(server);
	await server.start();
	const navigation = await fetch(server.loginLink(), { redirect: "manual" });
	const cookie = navigation.headers.get("set-cookie")?.split(";")[0];
	if (!cookie) throw new Error("navigation did not establish a human session");
	const handlers = (server as unknown as { router: { handlers: RouteHandler[] } }).router
		.handlers;
	return { server, port, cookie, before: (handler) => handlers.unshift(handler) };
}

interface Reply {
	status: number;
	body: Record<string, unknown>;
}

/** A request whose headers reach the server now and whose body is sent by `send`. */
function heldRequest(target: Board, method: string, path: string) {
	const req = request({
		host: "127.0.0.1",
		port: target.port,
		method,
		path,
		headers: {
			Origin: `http://127.0.0.1:${target.port}`,
			Cookie: target.cookie,
			"Content-Type": "application/json",
			"Transfer-Encoding": "chunked",
		},
	});
	const reply = new Promise<Reply>((resolve, reject) => {
		req.on("response", (res: IncomingMessage) => {
			let text = "";
			res.on("data", (chunk) => {
				text += chunk;
			});
			res.on("end", () =>
				resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} }),
			);
		});
		req.on("error", reject);
	});
	req.flushHeaders();
	return {
		send: (body?: unknown) => req.end(body === undefined ? undefined : JSON.stringify(body)),
		reply,
	};
}

async function call(target: Board, method: string, path: string, body?: unknown): Promise<Reply> {
	const held = heldRequest(target, method, path);
	held.send(body);
	return held.reply;
}

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Signals when the matching request reached the routes, with the workflow already loaded. */
function reached(
	target: Board,
	method: string,
	path: string,
	hold?: Promise<void>,
): Promise<RequestContext> {
	const signal = deferred<RequestContext>();
	target.before(async (context) => {
		if (context.method === method && context.path === path) {
			signal.resolve(context);
			if (hold) await hold;
		}
		return false;
	});
	return signal.promise;
}

describe("AC1 — a passage survives PATCH /api/workflow", () => {
	it("keeps the claim and passage made while the body was held", async () => {
		const { root } = fixture();
		const target = await board(root);
		const arrived = reached(target, "PATCH", "/api/workflow");
		const held = heldRequest(target, "PATCH", "/api/workflow");
		const context = await arrived;
		// The route holds the workflow read before the operations below.
		expect(context.workflow?.items.find((entry) => entry.id === "ITEM-1")?.stage).toBe("code");

		const changed = await itemChange(root);
		held.send({ name: "Novo" });
		const reply = await held.reply;

		expect(reply.status).toBe(200);
		expect(reply.body.name).toBe("Novo");
		const after = readWorkflow(root);
		expect(after.name).toBe("Novo");
		expect(after.items.find((entry) => entry.id === "ITEM-1")).toEqual(changed);
		expect(after.items.find((entry) => entry.id === "ITEM-1")).toMatchObject({
			stage: "review",
			claimedBy: "reviewer",
		});
	}, 30_000);
});

type RouteCase = {
	name: string;
	method: string;
	path: string;
	body?: (fixture: Fixture) => unknown;
	/** Top-level fields the route may change, besides updatedAt. */
	fields: Array<keyof Workflow>;
	check: (workflow: Workflow, fixture: Fixture) => void;
};

const ROUTES: RouteCase[] = [
	{
		name: "PATCH /api/workflow",
		method: "PATCH",
		path: "/api/workflow",
		body: () => ({ name: "Novo" }),
		fields: ["name"],
		check: (wf) => expect(wf.name).toBe("Novo"),
	},
	{
		name: "POST /api/specs",
		method: "POST",
		path: "/api/specs",
		body: () => ({ id: "nova", content: "# Nova" }),
		fields: ["specLinks"],
		check: (wf) => expect(wf.specLinks?.nova).toEqual({ path: "specs/nova/spec.md" }),
	},
	{
		name: "DELETE /api/specs/:id",
		method: "DELETE",
		path: "/api/specs/other",
		fields: ["specLinks"],
		check: (wf) => expect(wf.specLinks?.other).toBeUndefined(),
	},
	{
		name: "PATCH /api/workflow/adapters",
		method: "PATCH",
		path: "/api/workflow/adapters",
		body: () => ({ tools: ["opencode"] }),
		fields: ["tools"],
		check: (wf) => expect(wf.tools).toEqual(["opencode"]),
	},
	{
		name: "POST /api/workflow/locations",
		method: "POST",
		path: "/api/workflow/locations",
		body: ({ project }) => ({ id: "loc-2", path: join(project, "sub"), label: "Sub" }),
		fields: ["locations"],
		check: (wf) =>
			expect(wf.locations?.map((location) => location.id)).toEqual(["loc-1", "loc-2"]),
	},
	{
		name: "PATCH /api/workflow/locations/:id",
		method: "PATCH",
		path: "/api/workflow/locations/loc-1",
		body: () => ({ label: "Renomeado" }),
		fields: ["locations"],
		check: (wf) => expect(wf.locations?.[0]?.label).toBe("Renomeado"),
	},
	{
		name: "DELETE /api/workflow/locations/:id",
		method: "DELETE",
		path: "/api/workflow/locations/loc-1",
		fields: ["locations"],
		check: (wf) => expect(wf.locations).toEqual([]),
	},
	{
		name: "POST /api/workflow/template",
		method: "POST",
		path: "/api/workflow/template",
		body: () => ({
			template: "personalizado",
			name: "Novo fluxo",
			stages: STAGES.map(({ id, name }) => ({ id, name })),
		}),
		fields: ["stages", "name", "template", "tools"],
		check: (wf) =>
			expect([wf.name, wf.stages.map((stage) => stage.id)]).toEqual([
				"Novo fluxo",
				STAGES.map((stage) => stage.id),
			]),
	},
];

function prepare(route: RouteCase, { project }: Fixture): void {
	if (route.path === "/api/workflow/locations")
		mkdirSync(join(project, "sub"), { recursive: true });
}

describe("AC2 — every route that writes keeps the item change made in between", () => {
	it.each(ROUTES)(
		"$name",
		async (route) => {
			const setup = fixture();
			prepare(route, setup);
			const target = await board(setup.root);
			// Held after handleRequest loaded the workflow and before the route
			// runs: covers the routes that read no body (DELETE) as well.
			const gate = deferred();
			const arrived = reached(target, route.method, route.path, gate.promise);
			const pending = call(target, route.method, route.path, route.body?.(setup));
			await arrived;

			const changed = await itemChange(setup.root);
			gate.resolve();
			const reply = await pending;

			expect(reply.status, JSON.stringify(reply.body)).toBe(200);
			const after = readWorkflow(setup.root);
			route.check(after, setup);
			expect(after.items.find((entry) => entry.id === "ITEM-1")).toEqual(changed);
		},
		30_000,
	);
});

describe("AC4 — only the route's field changes", () => {
	it.each(ROUTES)(
		"$name",
		async (route) => {
			const setup = fixture();
			prepare(route, setup);
			const target = await board(setup.root);
			const before = readWorkflow(setup.root);

			const reply = await call(target, route.method, route.path, route.body?.(setup));

			expect(reply.status, JSON.stringify(reply.body)).toBe(200);
			const after = readWorkflow(setup.root);
			route.check(after, setup);
			expect(after.updatedAt).not.toBe(before.updatedAt);
			const rest = (workflow: Workflow) => {
				const copy: Record<string, unknown> = { ...workflow };
				for (const field of [...route.fields, "updatedAt"]) delete copy[field];
				return copy;
			};
			expect(rest(after)).toEqual(rest(before));
		},
		30_000,
	);
});

describe("AC3 — a webhook does not undo a claim", () => {
	it("keeps the claim made while the webhook response was pending and records ok", async () => {
		const { root } = fixture();
		const arrived = deferred();
		let pendingResponse: ServerResponse | undefined;
		const receiver = createServer((req, res) => {
			req.resume();
			pendingResponse = res;
			arrived.resolve();
		});
		receivers.push(receiver);
		await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
		const wf = readWorkflow(root);
		wf.webhooks = [
			{
				id: "wh-1",
				url: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`,
				events: ["gate.decided"],
			},
		];
		writeFileSync(workflowPath(root), JSON.stringify(wf, null, 2));
		const target = await board(root);

		const decision = await call(target, "POST", "/api/items/ITEM-2/gate-decisions", {
			decision: "approve",
		});
		expect(decision.status, JSON.stringify(decision.body)).toBe(200);
		await arrived.promise;
		const claimed = await claimOperation(root, {
			itemId: "ITEM-2",
			expectedRevision: resolveOperationDirection(root, { itemId: "ITEM-2" }).revision,
			actor: "implementer",
			executorId: "codex",
			capability: "write_code",
			reason: "Claim while the webhook is pending.",
		});
		accepted(claimed);
		const claimedItem = item(root, "ITEM-2");
		pendingResponse?.writeHead(200).end("ok");

		await vi.waitFor(() => expect(readWorkflow(root).webhooks?.[0]?.lastStatus).toBe("ok"), {
			timeout: 10_000,
			interval: 50,
		});
		const after = readWorkflow(root);
		expect(after.items.find((entry) => entry.id === "ITEM-2")).toEqual(claimedItem);
		expect(after.items.find((entry) => entry.id === "ITEM-2")).toMatchObject({
			stage: "code",
			claimedBy: "implementer",
		});
		expect(after.webhooks?.[0]).toMatchObject({
			id: "wh-1",
			lastStatus: "ok",
			lastSentAt: expect.any(String),
		});
	}, 30_000);
});

describe("AC5 — the re-read state decides", () => {
	it("answers 404 and does not recreate a location removed before the body arrived", async () => {
		const { root } = fixture();
		const target = await board(root);
		const arrived = reached(target, "PATCH", "/api/workflow/locations/loc-1");
		const held = heldRequest(target, "PATCH", "/api/workflow/locations/loc-1");
		const context = await arrived;
		expect(context.workflow?.locations?.map((location) => location.id)).toEqual(["loc-1"]);

		expect((await call(target, "DELETE", "/api/workflow/locations/loc-1")).status).toBe(200);
		held.send({ label: "Recriado" });
		const reply = await held.reply;

		expect(reply).toEqual({ status: 404, body: { error: "Location not found" } });
		expect(readWorkflow(root).locations).toEqual([]);
	}, 30_000);
});

describe("AC6 — a busy lock is a refusal", () => {
	it("answers 409 WORKSPACE_TRANSACTION_BUSY and leaves workflow.json as it was", async () => {
		const { root } = fixture();
		const target = await board(root);
		const before = readFileSync(workflowPath(root), "utf8");
		// Held by another live process (the test runner's parent) through
		// every retry of the lock.
		const lock = join(getLetraDir(root), "runtime", "workspace-transaction.lock");
		mkdirSync(join(getLetraDir(root), "runtime"), { recursive: true });
		writeFileSync(
			lock,
			JSON.stringify({ pid: process.ppid, createdAt: new Date().toISOString() }),
		);
		try {
			const reply = await call(target, "PATCH", "/api/workflow", { name: "Novo" });
			expect(reply).toEqual({ status: 409, body: { error: "WORKSPACE_TRANSACTION_BUSY" } });
		} finally {
			rmSync(lock, { force: true });
		}
		expect(readFileSync(workflowPath(root), "utf8")).toBe(before);
	}, 30_000);
});
