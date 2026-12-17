# Specification: Table Sensitivity, Provider-Aware Access Control & Cloud-Safe Schema Mapping

**Status:** Draft Specification (for future implementation)  
**Scope:** GridSight Core (`server/`, `packages/gridsight-sdk/`, `web/`) — strictly domain-agnostic  
**Related Docs:** [`extensions.md`](./extensions.md), [`data-catalog-and-hpc.md`](./data-catalog-and-hpc.md)

---

## 1. Motivation & Problem Statement

Utility engineers frequently work with sensitive operational and customer datasets inside GridSight — including Customer Information Systems (CIS), Advanced Metering Infrastructure (AMI) interval readings, SCADA telemetry, and private asset inventories. At the same time, frontier **cloud LLM agents** (Gemini, Claude, OpenAI, Bedrock) are uniquely valuable for:

- Interpreting messy, non-standard utility schemas and column names,
- Proposing declarative schema mappings from raw custom tables into canonical schemas (e.g., unlocking OpenDSS power flow, GDM topology, or NLR-FLF forecasting), and
- Generating analytical workflows and visualizations.

**DuckDB does not provide built-in role-based access control (RBAC) or row/column-level security.** Anyone with access to a DuckDB connection can query any attached table or invoke file-reading functions (`read_parquet`, `read_csv`, `ATTACH`, etc.).

This specification defines a **code-level, provider-aware access control architecture** in GridSight that:
1. Allows extensions and users to classify any DuckDB table by sensitivity level,
2. Enforces **hard, bypass-resistant isolation** so cloud agents can never read sensitive rows, and
3. Enables a **schema-only cloud mapping workflow** where a cloud agent can inspect column names and types (never real rows or IDs) and emit a mapping that GridSight executes **100% locally**.

---

## 2. Sensitivity Tiers & Access Matrix

Every table or view registered in GridSight's `DuckDBEngine` has an effective sensitivity tier:

| Tier | Human UI / Direct Local SQL | Local AI Agent (`localhost` / `127.0.0.1`) | Cloud AI Agent (Remote API) | Typical Use Cases |
| :--- | :--- | :--- | :--- | :--- |
| **`public`** | Full access | Full access | Full access | Public benchmarks, synthetic feeders, aggregated feeder-level summaries |
| **`schema_only`** | Full access | Full access | **Metadata only** (column names, DuckDB types, nullability, optional format hints — **zero real rows, zero IDs, zero sample values**) | Raw CIS exports, custom AMI/SCADA tables needing cloud-assisted schema mapping |
| **`local_only`** | Full access | Full access | **Blocked completely** (table omitted from cloud schema & catalog) | Sensitive customer/meter tables (`mdm_readings`, `customers`, `mdm_meters`) |
| **`human_only`** *(optional future)* | Full access | **Blocked** | **Blocked** | Private PII tables (e.g., raw street addresses, account numbers) |

### Design Principles
- **Fail-closed:** If provider locality cannot be verified as local, treat the provider as **cloud**.
- **Domain-agnostic core:** GridSight core knows only about table names, sensitivity tiers, and provider locality — never utility/power-systems domain concepts.
- **No silent downgrades:** Extensions declare safe defaults (e.g., `schema_only` or `local_only` for raw customer/AMI tables); only an authenticated user can relax a table's sensitivity tier via an explicit UI action.

---

## 3. Provider Locality Classification

Provider locality **must be determined server-side** from the resolved provider configuration in `server/lib/ai/providers.py` — never from a client-supplied request flag.

```python
from enum import StrEnum

class ProviderLocality(StrEnum):
    LOCAL = "local"   # Loopback-only endpoint (127.0.0.1, ::1, localhost)
    CLOUD = "cloud"   # Any remote HTTP/HTTPS endpoint or unknown provider
```

### Classification Rules
1. Parse the resolved provider `base_url` (e.g., `http://127.0.0.1:11434/v1` for Ollama, `http://localhost:1234/v1` for LM Studio).
2. A provider is `ProviderLocality.LOCAL` **if and only if**:
   - The URL scheme is `http` or `https`,
   - The parsed hostname resolves strictly to `localhost`, `127.0.0.1`, or `::1`, AND
   - The provider is not explicitly marked `locality: "cloud"` in `llm_providers.json`.
3. Every other provider (OpenAI, Anthropic, Gemini, Azure, Bedrock, custom remote proxies, LAN servers) is classified as `ProviderLocality.CLOUD`.

---

## 4. Extension SDK & Persistence Contract

### 4.1 Extension Declaration (`gridsight-sdk`)
Extend `DuckDBTableInfo` in `packages/gridsight-sdk/src/gridsight/extensions/types.py` with an optional, backwards-compatible field:

```python
@dataclass
class DuckDBTableInfo:
    table_name: str
    description: str = ""
    columns: list[tuple[str, str, str]] = field(default_factory=list)
    sensitivity: Literal["public", "schema_only", "local_only", "human_only"] = "public"
```

Example usage in an extension (such as `nlr-flf-gridsight`):
- `ext_nlr_flf.transformers` → `sensitivity="public"`
- `ext_nlr_flf.customers` → `sensitivity="schema_only"`
- `ext_nlr_flf.mdm_meters` → `sensitivity="schema_only"`
- `ext_nlr_flf.mdm_readings` → `sensitivity="local_only"`

### 4.2 Extension Tool Declarations (`ExtensionToolSpec`)
Extend `ExtensionToolSpec` with an optional `data_sensitivity` or `reads_tables: list[str]` field so cloud agents cannot bypass SQL table policies by calling an extension tool that dumps rows from a `local_only` or `schema_only` table:

```python
@dataclass
class ExtensionToolSpec:
    name: str
    description: str
    parameters: dict
    read_only: bool = True
    reads_tables: list[str] = field(default_factory=list)
    # If any table in reads_tables is local_only/schema_only (or if allow_cloud=False),
    # the tool is withheld from cloud agents.
    allow_cloud: bool = True
```

### 4.3 User Override Persistence (GridSight DB)
Add a `TableSensitivityOverride` ORM table in `server/models/orm.py`:

| Column | Type | Notes |
| :--- | :--- | :--- |
| `id` | Integer PK | |
| `table_name` | String (unique) | Canonical `schema.table` (e.g., `ext_nlr_flf.mdm_readings`) |
| `sensitivity` | String | `public` \| `schema_only` \| `local_only` \| `human_only` |
| `updated_by` | String | Username / actor |
| `updated_at` | DateTime (UTC) | Audit timestamp |

### 4.4 REST API
- `GET /api/catalog/sensitivity` — returns all registered DuckDB tables with `{ table_name, extension, default_sensitivity, effective_sensitivity, overridden }`.
- `PUT /api/catalog/sensitivity/{table_name}` — sets/updates the user override (`{ "sensitivity": "schema_only" }`) and refreshes the restricted cloud DuckDB catalog.
- `DELETE /api/catalog/sensitivity/{table_name}` — resets to the extension's default sensitivity.

---

## 5. Defense-in-Depth Enforcement Architecture

Regex-only SQL filtering is brittle against CTEs, subqueries, DuckDB table functions, and `PRAGMA` statements. Enforcement therefore uses **three independent layers**.

```mermaid
flowchart TD
    Agent["AI Agent Turn"] --> Loc{"ProviderLocality?"}
    Loc -->|"LOCAL (127.0.0.1)"| LocalPath["Full DuckDB Connection<br/>(all non-human_only views)"]
    Loc -->|"CLOUD (Remote API)"| Gate["Cloud Policy Gate"]

    Gate -->|"run_sql_query / create_chart"| AST["1. SQL AST Guard (sqlglot)<br/>Block read_parquet/csv/json, ATTACH, COPY, PRAGMA<br/>Block schema_only & local_only refs"]
    AST --> CloudDB["2. Isolated Cloud DuckDB Connection<br/>Only 'public' views mounted<br/>enable_external_access = false"]

    Gate -->|"inspect_table_schema"| SchemaTool["3. Metadata-Only Tool<br/>Returns columns + DuckDB types ONLY<br/>Zero real rows / zero sample values"]
    Gate -->|"propose_schema_mapping"| MapTool["4. Declarative Mapping Proposal<br/>Validated & executed 100% locally"]
```

### Layer 1: Isolated Cloud DuckDB Connection (`DuckDBEngine`)
Maintain a dedicated read-only DuckDB connection (or per-tier view catalog) for `ProviderLocality.CLOUD`:
- **Only `public` views are registered** on the cloud connection. `schema_only`, `local_only`, and `human_only` views literally do not exist in that connection's catalog.
- After registering views (or when querying materialized tables), disable external filesystem/network access where supported, and **disallow** DuckDB file-reading functions in cloud SQL so a cloud agent cannot execute `SELECT * FROM read_parquet('/path/to/private/cis_addresses.parquet')` directly.
- Block catalog-introspection functions that reveal filesystem paths (e.g., `duckdb_views()` which exposes underlying `read_parquet('/Users/...')` SQL definitions!).

### Layer 2: SQL AST Guard (`sqlglot`)
Before executing any SQL issued by a cloud agent (via `run_sql_query`, `create_chart`, or chart SQL in `ai.py`):
1. Parse the query with `sqlglot` (`dialect="duckdb"`). Reject unparseable SQL (fail-closed).
2. Allow **only** read-only `SELECT` / `WITH` / `UNION` statements (no `ATTACH`, `DETACH`, `COPY`, `EXPORT`, `SET`, `PRAGMA`, `CREATE`, `DROP`, `INSERT`, `UPDATE`).
3. Extract all table references and function calls from the AST:
   - Reject any function in the blocked set: `read_parquet`, `parquet_scan`, `read_csv`, `read_csv_auto`, `read_json`, `read_json_auto`, `read_ndjson`, `read_text`, `read_blob`, `glob`, `duckdb_views`, `duckdb_tables`, `duckdb_databases`, `duckdb_settings`, `current_setting`, `getenv`.
   - Reject any table whose effective sensitivity is not `public`, returning a clear, helpful message:
     > *"Table `ext_nlr_flf.customers` is marked `schema_only` and cannot be queried directly by a cloud AI provider. Use `inspect_table_schema('ext_nlr_flf.customers')` to inspect its columns and propose a local schema mapping, or switch to a local AI provider."*

### Layer 3: System Prompt & Tool Filtering (`select_chat_tools`)
When building the system prompt and tool list for a `ProviderLocality.CLOUD` turn:
- **Omit** `local_only` and `human_only` tables from the AI schema prompt completely.
- **Annotate** `schema_only` tables in the prompt with `[SCHEMA-ONLY: cloud row queries blocked; use inspect_table_schema + propose_schema_mapping]`.
- **Withhold** any `ExtensionToolSpec` where `allow_cloud=False` or where any table in `reads_tables` is `local_only` / `human_only`.

---

## 6. Cloud-Safe Schema Mapping Workflow

This workflow lets a cloud agent help map messy utility data into a canonical schema (e.g., NLR-FLF / OpenDSS / GDM) **without ever seeing a single customer or meter row**.

### 6.1 `inspect_table_schema(table_name)` Tool
Available to both local and cloud agents for `public` and `schema_only` tables:
- Returns **strictly structural metadata**:
  ```json
  {
    "table_name": "ext_nlr_flf.raw_utility_ami",
    "sensitivity": "schema_only",
    "columns": [
      { "name": "SP_ID", "type": "VARCHAR", "nullable": true },
      { "name": "READ_DTTM_UTC", "type": "TIMESTAMP", "nullable": false },
      { "name": "KWH_DELIVERED", "type": "DOUBLE", "nullable": true },
      { "name": "KWH_RECEIVED", "type": "DOUBLE", "nullable": true }
    ]
  }
  ```
- **Hard invariant:** Never returns sample rows, min/max strings, distinct values, histograms of string columns, or file paths. (Optional future opt-in: *synthetic* format-mask hints like `"pattern": "AAA-99999"` computed from regex classes without leaking actual values.)

### 6.2 `propose_schema_mapping(...)` Tool
The cloud agent emits a structured, declarative mapping targeting a registered target schema (e.g., `nlr_flf.ami_hourly`, `nlr_flf.scada_hourly`, `nlr_flf.customers`, or a GDM/OpenDSS table):

```json
{
  "source_table": "ext_nlr_flf.raw_utility_ami",
  "target_schema": "nlr_flf.ami_hourly",
  "column_mappings": {
    "meter_id": "CAST(\"SP_ID\" AS VARCHAR)",
    "interval_start": "CAST(\"READ_DTTM_UTC\" AS TIMESTAMP)",
    "load_kw": "(COALESCE(\"KWH_DELIVERED\", 0.0) - COALESCE(\"KWH_RECEIVED\", 0.0))"
  },
  "notes": "Computes net load_kw preserving negative solar backfeed (delivered - received)."
}
```

### 6.3 Local Dry-Run & Execution
1. GridSight validates the proposed mapping **100% locally** on the full DuckDB connection (checking column types, null rates, and schema conformance).
2. The UI displays the proposed mapping diff + local validation metrics (e.g., `"0 type errors, 1.2M rows matched"`) to the human operator for one-click **Approve & Apply**.
3. Once approved, GridSight materializes the mapped DuckDB view or Hive-partitioned Parquet locally — unlocking downstream OpenDSS, GDM, and forecasting workflows while zero raw rows ever leave the machine.

---

## 7. UI & Transparency Requirements

1. **Data Catalog / Settings Sensitivity Panel:**
   - Lists all DuckDB tables grouped by extension with a tier selector (`Public`, `Schema-Only`, `Local AI Only`, `Human Only`) and a "Reset to Default" button.
2. **Atlas Chat Provider Indicator:**
   - When a **cloud** model is selected and sensitive tables exist, display a compact lock badge in the Chat header (e.g., `3 sensitive tables protected from cloud AI`).
   - Hovering shows which tables are `schema_only` vs. `local_only`.
3. **Audit Log:**
   - Log every blocked cloud query attempt (timestamp, provider/model, blocked table/function) to GridSight's server logger (never logging secrets).
4. **Mandatory Feature Walkthrough Story (`AGENTS.md`):**
   - When implemented, include `scripts/seed_table_sensitivity_story.py` and `examples/stories/table_sensitivity.gridsight-story.json` demonstrating: (1) default sensitivity badges, (2) toggling a table to `schema_only`, (3) blocked cloud SQL query with helpful guidance, and (4) cloud-safe schema mapping approval.

---

## 8. Phased Implementation Plan

| Phase | Scope | Deliverables |
| :--- | :--- | :--- |
| **Phase 1: Policy & Provider Classification** | `gridsight-sdk`, `server/models/orm.py`, `server/lib/ai/providers.py`, `server/routes/catalog.py` | `DuckDBTableInfo.sensitivity`, `ProviderLocality`, `TableSensitivityOverride` ORM + `GET/PUT/DELETE /api/catalog/sensitivity` |
| **Phase 2: SQL AST Guard & Cloud Isolation** | `server/lib/extensions/duckdb_engine.py`, `server/lib/tools/sql.py`, `server/lib/ai/chat.py` | `sqlglot` AST guard, blocked file-reading functions, isolated cloud view catalog, prompt/tool filtering |
| **Phase 3: Cloud-Safe Schema Mapping** | `server/lib/tools/schema_mapping.py`, `web/src/components/` | `inspect_table_schema`, `propose_schema_mapping`, local dry-run validator & Approve UI |
| **Phase 4: UI & Walkthrough Story** | `web/src/components/controllers/`, `scripts/seed_table_sensitivity_story.py` | Table sensitivity toggles, Chat lock badge, Vitest + pytest security suite, walkthrough story |

---

## 9. Security Test Matrix (Required Before Merge)

- **Locality classification:** `127.0.0.1` / `localhost` / `[::1]` → `LOCAL`; remote URLs, `0.0.0.0`, custom proxies, or missing URL → `CLOUD`.
- **Direct query block:** Cloud agent querying a `schema_only` or `local_only` table via `run_sql_query` or `create_chart` is rejected.
- **SQL bypass attempts:** Cloud agent attempting CTEs, subqueries, `UNION ALL`, `read_parquet(...)`, `read_csv_auto(...)`, `ATTACH`, `COPY`, `PRAGMA`, or `SELECT sql FROM duckdb_views()` is rejected.
- **Schema-only zero-leakage:** `inspect_table_schema` output contains zero row values, zero IDs, and zero local filesystem paths.
- **Local agent continuity:** Local Ollama agent retains full SQL access to `schema_only` and `local_only` tables.
- **User override persistence:** Changing a table's sensitivity via `PUT /api/catalog/sensitivity/{table}` takes effect immediately and survives server restart.
