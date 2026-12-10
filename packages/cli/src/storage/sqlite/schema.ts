/**
 * ITEM-141 AC2: the schema of `letra.db`.
 *
 * What is stable is a table with columns you can index and query; what is
 * nested or still moving (an item's tasks and handoffs, a Run's binding, the
 * body of an audit record) is one JSON column, and the columns people filter
 * on are generated from it, so there is a single source of truth per row.
 *
 *   schema_meta         key/value: the revision of the state, the workflow id
 *   workflow_versions   the workflow definition, one row per version, as JSON
 *                       (stages, tools, spec links...), with its workflowId,
 *                       number, basedOnVersionId and contentHash
 *   workflow_head       which version is current, and when the workflow last changed
 *   items               one row per item (claim, stage, activity as columns)
 *   runs                one row per execution Run (status, lease as columns)
 *   audit_log           the audit trail, in order, one row per record
 *   idempotency         the answers recorded per idempotency key
 *   documents           snapshot documents referenced by items
 *
 * Nothing of `workspace.json` lives here (ITEM-141 AC4): not the workspace name,
 * its folders, its template or its preferences.
 */
export const SCHEMA_VERSION = 1;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_versions (
	id TEXT PRIMARY KEY,
	workflow_id TEXT NOT NULL,
	number INTEGER NOT NULL,
	based_on_version_id TEXT REFERENCES workflow_versions (id),
	content_hash TEXT NOT NULL,
	content TEXT NOT NULL CHECK (json_valid(content)),
	created_at TEXT NOT NULL,
	UNIQUE (workflow_id, number)
);

CREATE TABLE IF NOT EXISTS workflow_head (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	version_id TEXT NOT NULL REFERENCES workflow_versions (id),
	updated_at TEXT
);

CREATE TABLE IF NOT EXISTS items (
	position INTEGER NOT NULL,
	id TEXT PRIMARY KEY,
	data TEXT NOT NULL CHECK (json_valid(data)),
	stage TEXT GENERATED ALWAYS AS (json_extract(data, '$.stage')) VIRTUAL,
	claimed_by TEXT GENERATED ALWAYS AS (json_extract(data, '$.claimedBy')) VIRTUAL,
	claim_expires_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.claimExpiresAt')) VIRTUAL,
	activity_status TEXT GENERATED ALWAYS AS (json_extract(data, '$.activityStatus')) VIRTUAL,
	spec TEXT GENERATED ALWAYS AS (json_extract(data, '$.spec')) VIRTUAL
);
CREATE INDEX IF NOT EXISTS items_by_stage ON items (stage);
CREATE INDEX IF NOT EXISTS items_by_claim ON items (claimed_by);

CREATE TABLE IF NOT EXISTS runs (
	position INTEGER NOT NULL,
	id TEXT PRIMARY KEY,
	data TEXT NOT NULL CHECK (json_valid(data)),
	item_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.itemId')) VIRTUAL,
	status TEXT GENERATED ALWAYS AS (json_extract(data, '$.status')) VIRTUAL,
	lease_expires_at TEXT GENERATED ALWAYS AS (json_extract(data, '$.lease.expiresAt')) VIRTUAL,
	revision INTEGER GENERATED ALWAYS AS (json_extract(data, '$.revision')) VIRTUAL
);
CREATE INDEX IF NOT EXISTS runs_by_item ON runs (item_id, status);

CREATE TABLE IF NOT EXISTS audit_log (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	transaction_id TEXT,
	data TEXT NOT NULL CHECK (json_valid(data)),
	entry_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.id')) VIRTUAL,
	timestamp TEXT GENERATED ALWAYS AS (json_extract(data, '$.timestamp')) VIRTUAL,
	action TEXT GENERATED ALWAYS AS (json_extract(data, '$.action')) VIRTUAL,
	item_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.itemId')) VIRTUAL
);
CREATE INDEX IF NOT EXISTS audit_by_item ON audit_log (item_id);
CREATE INDEX IF NOT EXISTS audit_by_transaction ON audit_log (transaction_id);

CREATE TABLE IF NOT EXISTS idempotency (
	key TEXT PRIMARY KEY,
	record TEXT NOT NULL CHECK (json_valid(record))
);

CREATE TABLE IF NOT EXISTS documents (
	key TEXT PRIMARY KEY,
	content TEXT NOT NULL
);
`;

/** Every table the schema creates, in the order they are listed above. */
export const TABLES = [
	"schema_meta",
	"workflow_versions",
	"workflow_head",
	"items",
	"runs",
	"audit_log",
	"idempotency",
	"documents",
] as const;
