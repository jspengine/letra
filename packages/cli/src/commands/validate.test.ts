import { existsSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	checkBinaryCriteria,
	checkEmptySections,
	checkLowConfidence,
	checkSpecContent,
	validate,
} from "./validate.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

describe("validate - checkSpecContent", () => {
	let tmpDir: string;
	let specDir: string;

	beforeEach(async () => {
		tmpDir = join(tmpdir(), `letra-validate-test-${Date.now()}`);
		useWorkspaceFixture(tmpDir);
		useWorkspaceFixture(tmpDir);
		specDir = join(fixtureDir(tmpDir), "specs", "test-spec");
		mkdirSync(specDir, { recursive: true });
	});

	afterEach(() => {
		if (existsSync(tmpDir)) {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("should return FAIL for missing spec.md", () => {
		const result = checkSpecContent(specDir, "Conteúdo Mínimo", "test");
		expect(result).toEqual({ status: "FAIL", note: "(spec.md not found)" });
	});

	it("should return PASS when Outcome has 50+ chars", () => {
		const specContent = `# Spec: Test

## Outcome
This is a very detailed outcome description that definitely has more than fifty characters to pass the minimum content check.

## Constraints
Test constraint.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Conteúdo Mínimo**: Spec has sufficient Outcome content.

## Context
Testing.
`;
		writeFileSync(join(specDir, "spec.md"), specContent);

		const result = checkSpecContent(specDir, "Conteúdo Mínimo", "test");
		expect(result?.status).toBe("PASS");
		expect(result?.note).toContain("chars");
	});

	it("should return FAIL when Outcome has less than 50 chars", () => {
		const specContent = `# Spec: Test

## Outcome
Too short.

## Constraints
None.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Conteúdo Mínimo**: Test.

## Context
Test.
`;
		writeFileSync(join(specDir, "spec.md"), specContent);

		const result = checkSpecContent(specDir, "Conteúdo Mínimo", "test");
		expect(result?.status).toBe("FAIL");
		expect(result?.note).toContain("only");
	});

	it("should detect colloquialisms in spec", () => {
		const specContent = `# Spec: Test

## Outcome
This feature is awesome, tipo very cool and blz.

## Constraints
None.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Detecção de Tom**: Formal tone.

## Context
Test.
`;
		writeFileSync(join(specDir, "spec.md"), specContent);

		const result = checkSpecContent(specDir, "Detecção de Tom", "test");
		expect(result?.status).toBe("FAIL");
		expect(result?.note).toContain("colloquialisms");
	});

	it("should pass formal tone check when no colloquialisms", () => {
		const specContent = `# Spec: Test

## Outcome
This feature provides a formal specification for validation purposes.

## Constraints
None.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Detecção de Tom**: Formal tone.

## Context
Test.
`;
		writeFileSync(join(specDir, "spec.md"), specContent);

		const result = checkSpecContent(specDir, "Detecção de Tom", "test");
		expect(result?.status).toBe("PASS");
	});

	it("should check terminology consistency against glossary", () => {
		// Create glossary with terms
		const glossaryContent = `## Termos

**Letra**: Framework de SDD.
**Spec**: Documento de especificação.
`;
		writeFileSync(join(fixtureDir(tmpDir), "glossary.md"), glossaryContent);

		const specContent = `# Spec: Test

## Outcome
Usando o Letra framework para criar uma spec.

## Constraints
None.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Consistência de Terminologia**: Terms used.

## Context
Test.
`;
		writeFileSync(join(specDir, "spec.md"), specContent);

		const result = checkSpecContent(specDir, "Consistência de Terminologia", "test");
		expect(result?.status).toBe("PASS");
	});

	it("should fail terminology check when terms are missing", () => {
		const glossaryContent = `## Termos

**Letra**: Framework de SDD.
**Spec**: Documento de especificação.
**Drift**: Desvio semântico.
`;
		writeFileSync(join(fixtureDir(tmpDir), "glossary.md"), glossaryContent);

		const specContent = `# Spec: Test

## Outcome
Usando o Letra framework.

## Constraints
None.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Consistência de Terminologia**: Terms used.

## Context
Test.
`;
		writeFileSync(join(specDir, "spec.md"), specContent);

		const result = checkSpecContent(specDir, "Consistência de Terminologia", "test");
		expect(result?.status).toBe("FAIL");
		expect(result?.note).toContain("missing");
	});

	it("should detect stale specs (drift temporal)", () => {
		const specContent = `# Spec: Test

## Outcome
Old spec content.

## Constraints
None.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Drift Temporal**: Spec is fresh.

## Context
Test.
`;
		const specFile = join(specDir, "spec.md");
		writeFileSync(specFile, specContent);

		// Make file appear old (31 days ago)
		const oldTime = Date.now() - 31 * 24 * 60 * 60 * 1000;
		utimesSync(specFile, oldTime / 1000, oldTime / 1000);

		const result = checkSpecContent(specDir, "Drift Temporal", "test");
		expect(result?.status).toBe("FAIL");
		expect(result?.note).toContain("stale");
	});

	it("should pass drift check for fresh specs", () => {
		const specContent = `# Spec: Test

## Outcome
Fresh spec content.

## Constraints
None.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Drift Temporal**: Spec is fresh.

## Context
Test.
`;
		writeFileSync(join(specDir, "spec.md"), specContent);

		const result = checkSpecContent(specDir, "Drift Temporal", "test");
		expect(result?.status).toBe("PASS");
	});

	it("should return null for unknown label", () => {
		const specContent = `# Spec: Test

## Outcome
Some content.

## Constraints
None.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Unknown**: Test.

## Context
Test.
`;
		writeFileSync(join(specDir, "spec.md"), specContent);

		const result = checkSpecContent(specDir, "Unknown Label", "test");
		expect(result).toBeNull();
	});
});

describe("validate resolves linked specs from the workspace data directory", () => {
	it("ignores a stale project-local .letra projection", async () => {
		const root = join(tmpdir(), `letra-validate-linked-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const dataDir = join(tmpdir(), `letra-validate-data-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(root, { recursive: true });
		mkdirSync(join(fixtureDir(dataDir), "specs", "canonical"), { recursive: true });
		writeFileSync(join(root, ".letra-link"), `${dataDir}\n`);
		writeFileSync(join(fixtureDir(dataDir), "workflow.json"), JSON.stringify({ version: "1", name: "Linked", stages: [], items: [], tools: [] }));
		mkdirSync(join(fixtureDir(root), "specs", "stale"), { recursive: true });
		writeFileSync(join(fixtureDir(root), "specs", "stale", "spec.md"), "invalid local projection");
		writeFileSync(join(fixtureDir(dataDir), "specs", "canonical", "spec.md"), `# Spec: canonical

## Outcome
A valid canonical workspace specification with enough detail for validation.

## Constraints
Preserve the data directory as the governance authority.

## Exclusions
No project-local governance copies.

## Acceptance Criteria
- [ ] **Canonical path**: The external specification is validated.

## Context
This fixture proves linked workspace resolution.
`);

		try {
			const result = await validate(root, { exit: false, log: false });
			expect(result.failed).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});

describe("validate - checkEmptySections", () => {
	it("should PASS when all sections have real content", () => {
		const spec = `# Spec: Test

## Outcome
This is a detailed outcome description for the specification.

## Constraints
Technical constraints that must be followed strictly.

## Exclusions
What is explicitly out of scope for this feature.

## Acceptance Criteria
- [ ] **Test**: Description of the test.

## Context
Why we are building this feature and trade-offs.
`;
		const result = checkEmptySections(spec);
		expect(result.status).toBe("PASS");
	});

	it("should FAIL when a section has placeholder text", () => {
		const spec = `# Spec: Test

## Outcome
O que o usuário consegue fazer quando isso estiver pronto.

## Constraints
Real constraint content here.

## Exclusions
Real exclusions here.

## Acceptance Criteria
- [ ] **Test**: Description.

## Context
Real context.
`;
		const result = checkEmptySections(spec);
		expect(result.status).toBe("FAIL");
		expect(result.note).toContain("Outcome");
	});

	it("should FAIL when a section is nearly empty", () => {
		const spec = `# Spec: Test

## Outcome
Ok

## Constraints
Real constraints.

## Exclusions
Real exclusions.

## Acceptance Criteria
- [ ] **Test**: Description.

## Context
Real context.
`;
		const result = checkEmptySections(spec);
		expect(result.status).toBe("FAIL");
	});
});

describe("validate - checkBinaryCriteria", () => {
	it("should PASS when all criteria have measurable outcomes", () => {
		const spec = `# Spec: Test

## Outcome
Test outcome.

## Constraints
Test constraints.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Performance**: Response time under 200ms.
- [ ] **Auth**: Login flow completes in under 3 seconds.

## Context
Test context.
`;
		const result = checkBinaryCriteria(spec);
		expect(result.status).toBe("PASS");
	});

	it("should FAIL when criteria uses vague verbs without metrics", () => {
		const spec = `# Spec: Test

## Outcome
Test outcome.

## Constraints
Test constraints.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Performance**: Melhorar a velocidade do sistema.
- [ ] **UX**: Facilitar o uso da interface.

## Context
Test context.
`;
		const result = checkBinaryCriteria(spec);
		expect(result.status).toBe("FAIL");
		expect(result.note).toContain("Performance");
	});
});

describe("validate - checkLowConfidence", () => {
	it("should PASS when spec has no low-confidence language", () => {
		const spec = `# Spec: Test

## Outcome
The user authenticates via OAuth2 and receives a JWT token.

## Constraints
TLS 1.3 is required for all connections.

## Exclusions
None.

## Acceptance Criteria
- [ ] **Auth**: Login flow completes.

## Context
Test.
`;
		const result = checkLowConfidence(spec);
		expect(result.status).toBe("PASS");
	});

	it("should FAIL when spec contains low-confidence words", () => {
		const spec = `# Spec: Test

## Outcome
O usuário provavelmente consegue fazer login.

## Constraints
Test.

## Exclusions
Test.

## Acceptance Criteria
- [ ] **Test**: Test.

## Context
Test.
`;
		const result = checkLowConfidence(spec);
		expect(result.status).toBe("FAIL");
		expect(result.note).toContain("provavelmente");
	});
});
