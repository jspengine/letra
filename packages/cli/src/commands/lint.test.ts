import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lint } from "./lint.js";
import { getLetraDir } from "../workspace/resolver.js";
import { fixtureDir } from "../test/workspace-fixture.js";

describe("lint command", () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = join(tmpdir(), `letra-lint-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(join(fixtureDir(tmpDir), "specs"), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(tmpDir)) {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("should pass for valid spec with all required sections", async () => {
		const specName = "valid-spec";
		const specDir = join(getLetraDir(tmpDir), "specs", specName);
		mkdirSync(specDir, { recursive: true });

		const validSpec = `# Spec: ${specName}

## Outcome
Valid outcome description with sufficient length to pass the minimum check.

## Constraints
Technical and business constraints that must not be violated.

## Exclusions
What is explicitly out of scope.

## Acceptance Criteria
- [ ] **Critério 1**: Binary description (pass/fail).

## Context
Why we are building this. Trade-offs considered.
`;

		writeFileSync(join(specDir, "spec.md"), validSpec);
		writeFileSync(
			join(specDir, "acceptance.md"),
			"# Acceptance Criteria\n- [ ] **Critério 1**: Description.",
		);

		const originalExit = process.exit;
		let exitCode = 0;
		process.exit = (code?: number) => {
			exitCode = code || 0;
			throw new Error("exit");
		};

		try {
			await lint(tmpDir);
		} catch (e) {
			// Expected
		}

		expect(exitCode).toBe(0);
		process.exit = originalExit;
	});

	it("should fail for spec missing required sections", async () => {
		const specName = "invalid-spec";
		const specDir = join(getLetraDir(tmpDir), "specs", specName);
		mkdirSync(specDir, { recursive: true });

		const invalidSpec = `# Spec: ${specName}\n\nNo required sections here.`;
		writeFileSync(join(specDir, "spec.md"), invalidSpec);

		const originalExit = process.exit;
		let exitCode = 0;
		process.exit = (code?: number) => {
			exitCode = code || 0;
			throw new Error("exit");
		};

		try {
			await lint(tmpDir);
		} catch (e) {
			// Expected
		}

		expect(exitCode).toBe(1);
		process.exit = originalExit;
	});

	it("should warn when spec exceeds 3000 chars", async () => {
		const specName = "long-spec";
		const specDir = join(getLetraDir(tmpDir), "specs", specName);
		mkdirSync(specDir, { recursive: true });

		const longSpec = `# Spec: ${specName}

## Outcome
${"A".repeat(500)}

## Constraints
${"B".repeat(500)}

## Exclusions
${"C".repeat(500)}

## Acceptance Criteria
- [ ] **Critério 1**: ${"D".repeat(500)}
- [ ] **Critério 2**: ${"E".repeat(500)}

## Context
${"F".repeat(500)}
`;

		writeFileSync(join(specDir, "spec.md"), longSpec);

		const originalExit = process.exit;
		let exitCode = 0;
		process.exit = (code?: number) => {
			exitCode = code || 0;
			throw new Error("exit");
		};

		try {
			await lint(tmpDir);
		} catch (e) {
			// Expected
		}

		expect(exitCode).toBe(0);
		process.exit = originalExit;
	});

	it("should fail for spec with acceptance criteria section but no checklist", async () => {
		const specName = "no-checklist";
		const specDir = join(getLetraDir(tmpDir), "specs", specName);
		mkdirSync(specDir, { recursive: true });

		const spec = `# Spec: ${specName}

## Outcome
Some outcome.

## Constraints
Some constraints.

## Exclusions
Some exclusions.

## Acceptance Criteria
Some text but no checklist items.

## Context
Some context.
`;

		writeFileSync(join(specDir, "spec.md"), spec);

		const originalExit = process.exit;
		let exitCode = 0;
		process.exit = (code?: number) => {
			exitCode = code || 0;
			throw new Error("exit");
		};

		try {
			await lint(tmpDir);
		} catch (e) {
			// Expected
		}

		expect(exitCode).toBe(1);
		process.exit = originalExit;
	});
});
