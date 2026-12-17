# Data Catalog, Artifact Taxonomy, Semantic Bulk Contract & Remote HPC Backends

This guide documents how GridSight tracks file locations across laptops, HPC Lustre filesystems (e.g., NLR **GILA** / **Kestrel**), and S3 object stores; how it orchestrates external modeling CLIs (`r2x`, `r2x-profiles`, `opflow`, `gat`) through declarative **Torc YAML recipes**; and how the **Remote HPC Backend** enables interactive visualization of multi-terabyte studies without copying data onto a laptop.

---

## 1. Three-Way Architecture Boundary (Flow · Pipe · Analytics)

GridSight keeps its core platform **domain-agnostic** and requires **zero GridSight extension code** inside external modeling libraries (`r2x`, `r2x-ssc`, `OpFlow`, `Sienna`, `PLEXOS`):

```mermaid
flowchart LR
    subgraph GS["GridSight (Flow Controller & Shared DuckDB Catalog)"]
        UI["Deck.gl GPU Map & Charts (Laptop Browser)"]
        CAT["gs_catalog.* & gs_bulk.scenarios (DuckDB)"]
        TORC["Torc Manager + Declarative YAML Recipes"]
    end

    subgraph CLI["Untouched External CLIs (Local or GILA Slurm)"]
        R2X["r2x / r2x-profiles (VRE Prep & Model Piping)"]
        SOLV["OpFlow / Sienna / PLEXOS (PCM Solvers)"]
        GAT_IN["GAT Native Readers (Sienna .h5 / PLEXOS .zip)"]
    end

    subgraph READ["Flexible Bulk Analytics Extension"]
        GAT["GAT Extension (Palette, Layers, Stage-Gated Charts)"]
    end

    TORC -- "Run YAML DAG (Local or Slurm)" --> R2X
    R2X -- "Pipe inputs" --> SOLV
    R2X -- "Register lossless tidy Parquet" --> CAT
    SOLV -- "Register dispatch & flows" --> CAT
    GAT_IN -- "Extract lossless Parquet" --> CAT
    CAT -- "Discover schemas & sign metadata" --> GAT
    GAT -- "Stream ~2 MB/day Arrow IPC + ~50 KB charts" --> UI
```

| Layer | Responsibility | Key Principle |
|---|---|---|
| **GridSight + Torc YAML** | Owns `Project → System → Scenario`, declarative Torc YAML workflow recipes, lineage, and the shared `gs_catalog.*` / `gs_bulk.scenarios` DuckDB catalog. | Pure YAML recipes control external CLIs; identical local and HPC/Slurm execution. |
| **External CLIs (`R2X`, `OpFlow`, etc.)** | Pipe and transform power-system data (`r2x-profiles`, `r2x pipe`, `opflow solve`) or read vendor binaries (GAT's Sienna `.h5` / PLEXOS `.zip` readers). | Zero GridSight dependency or extension code required inside `r2x` / `r2x-ssc`. |
| **GAT (`gridsight-gat`)** | Flexible table-driven Bulk analytics & visualization reader. | Discovers any scenario registered in `gs_bulk.scenarios` (alongside native `gat_db`), applies GAT's palette, and degrades layers & charts cleanly by stage. |

---

## 2. Portable Data Location & Artifact Data Model (`gs_catalog.*`)

Hardcoded `/Users/...` or `/projects/...` paths break across machines, HPC clusters, and teammates. GridSight separates **what an artifact is** (`gs_catalog.artifacts`) from **where physical replicas live** (`gs_catalog.storage_roots` + `gs_catalog.artifact_locations`):

```mermaid
erDiagram
    STORAGE_ROOTS ||--o{ ARTIFACT_LOCATIONS : hosts
    SYSTEMS ||--o{ SCENARIOS : has
    SYSTEMS ||--o{ ARTIFACTS : owns_static
    SCENARIOS ||--o{ ARTIFACTS : owns_timeseries
    ARTIFACTS ||--o{ ARTIFACT_LOCATIONS : stored_at

    STORAGE_ROOTS {
        string location_id PK "e.g. gila_cats_alloc, local_data, nrel_s3"
        string kind "hpc_lustre | local_fs | s3 | nfs"
        string host "gila | localhost | s3.internal"
        string root_uri "/projects/cats_alloc/gridsight"
        string slurm_account "cats_alloc (nullable)"
        string access_mode "rw | ro"
        string source_file "locations.yaml provenance"
    }

    SYSTEMS {
        string system_id PK "cats-california | epud-feeder-12"
        string project_id "CATS-TEST | lane-county"
        string domain "bulk | distribution"
        string display_name "CATS California (73.2 GW)"
        string base_scenario_id "cats-base-system"
        string qa_status "verified | draft"
        string summary_json "source_format, asset counts"
    }

    SCENARIOS {
        string scenario_id PK "CATS-TEST::weather-2012-opflow"
        string project_id
        string system_id FK
        string domain "bulk | distribution"
        string scenario "weather-2012-opflow"
        string schema_name "bulk_cats_test__weather_2012_opflow"
        string stage "system | prep | solved"
        string producer "r2x | opflow | sienna | plexos | gat | nlr-flf | opendss"
        string source_format "infrasys | sienna_h5 | plexos_zip | opflow | r2x_ssc | geoparquet | gdm"
        string series_kind "simulation | historical | forecast | backtest"
        string approach "nullable (e.g. statistical_ml | bottom_up_ev)"
        string quantile "deterministic | p10 | p50 | p90"
        int weather_year "2012"
        int planning_year "2030 (nullable)"
        int load_sign "-1 | +1 (metadata only)"
        bool storage_in_generation "true"
        string timezone "America/Los_Angeles"
        string parent_scenario "lineage"
        string torc_run_id "nullable"
    }

    ARTIFACTS {
        string artifact_id PK "owner_type::owner_id::role"
        string owner_type "system | scenario | project"
        string owner_id "system_id or scenario_id"
        string role "table:generation | model:infrasys_db | raw:sienna_h5 ..."
        string format "parquet | geoparquet | parquet_hive | infrasys_sqlite | sienna_h5 | plexos_zip | json | csv"
        string partition_scheme "null | hive_date | hive_month"
        string sha256 "content hash (dedup & immutability)"
        bigint size_bytes
        bigint row_count
        string derived_from_json "upstream artifact_ids (lossless lineage)"
    }

    ARTIFACT_LOCATIONS {
        string artifact_id FK
        string location_id FK "logical root ID (no hardcoded user paths)"
        string rel_path "runs/wy2012/line_flow/**/*.parquet"
        string state "present | partial_cache | archived | evicted | missing"
        string cached_partitions_json "optional YYYY-MM-DD subset"
        string last_verified_at
    }
```

### 2.1 Standardized Artifact `role` Taxonomy

> **Unified Bulk & Distribution Metadata:** Including `domain` (`"bulk"` | `"distribution"`) on `gs_catalog.systems` and `gs_catalog.scenarios` — alongside `series_kind` (`"simulation"` | `"historical"` | `"forecast"` | `"backtest"`), `approach`, and `quantile` (`"deterministic"` | `"p10"` | `"p50"` | `"p90"`) in scenario metadata or table columns — keeps Bulk and Distribution studies cleanly unified in one catalog and directly enables cross-scenario comparison across both domains.

Every tracked file or table carries a prefixed `role` string so downstream tools, GAT, and AI agents can discover data semantically without guessing filenames:

| Prefix | Standard Roles | Description |
|---|---|---|
| `table:*` | `table:buses`, `table:generators`, `table:branches`, `table:load`, `table:availability`, `table:generation`, `table:line_flow`, `table:charging`, `table:lmp`, `table:unserved_energy`, `table:soc`, `table:system_hourly`, `table:gen_by_tech_hourly` | Queryable DuckDB / Parquet tables conforming to the Semantic Bulk Contract (v1). Shared Stage-0 tables (`buses`, `generators`, `branches`) are owned by the `system` and reused across all scenarios without duplication. |
| `model:*` | `model:infrasys_db`, `model:sienna_json`, `model:gdm_json`, `model:opendss_master` | Canonical engineering system models (Infrasys SQLite/JSON, PowerSystems.jl JSON, GDM, OpenDSS). |
| `raw:*` | `raw:sienna_h5`, `raw:plexos_zip`, `raw:r2x_ssc_csv`, `raw:opflow_fixture`, `raw:opflow_solution` | Untouched raw solver/tool inputs and outputs. Derived `table:*` Parquet artifacts link back to these via `derived_from_json`. |
| `meta:*` | `meta:torc_yaml`, `meta:run_manifest`, `meta:config` | Rendered Torc workflow specs, run manifests, and solver configuration snapshots. |
| `qa:*` | `qa:failed_sites`, `qa:feasibility_report` | Pre-solve QA reports (e.g., `r2x-ssc` failed weather fetches or feasibility checks). |

### 2.2 Artifact `format`, `partition_scheme`, and Replica `state` Enums

- **`format`**: `parquet` | `geoparquet` | `parquet_hive` | `infrasys_sqlite` | `sienna_h5` | `plexos_zip` | `json` | `csv` | `arrow`
- **`partition_scheme`**: `null` (single file) | `hive_date` (`year=YYYY/month=MM/day=DD/*.parquet`) | `hive_month` (`year=YYYY/month=MM/*.parquet`)
- **Replica `state`**:
  - `present` — complete copy available at `(location_id, rel_path)`
  - `partial_cache` — subset of partitions cached locally (listed in `cached_partitions_json`)
  - `archived` — moved to cold/tape storage (e.g. HPC Mass Storage)
  - `evicted` — previously cached locally and evicted by LRU disk policy
  - `missing` — expected path was not found during last verification

---

## 3. Team-Shared `locations.yaml` (`storage_roots`)

Because shared HPC Lustre directories (like `/projects/<alloc>/gridsight`) and S3 buckets are identical across every researcher on a project, **`locations.yaml` is designed to be checked into the project's GitHub/GHE repository** (e.g., `project_context/locations.yaml`):

```yaml
storage_roots:
  local_data:
    kind: local_fs
    host: localhost
    root_uri: "${GRIDSIGHT_DATA_DIR}"
    access_mode: rw

  gila_cats_alloc:
    kind: hpc_lustre
    host: gila
    root_uri: "/projects/${GRIDSIGHT_GILA_ALLOC:-cats}/gridsight"
    slurm_account: "${GRIDSIGHT_GILA_ALLOC:-cats}"
    access_mode: rw

  gila_scratch:
    kind: hpc_lustre
    host: gila
    root_uri: "/scratch/${USER}/gridsight_runs"
    access_mode: rw
```

### Load Precedence (later overrides earlier)
1. Built-in default `local_data` (`${GRIDSIGHT_DATA_DIR}`)
2. `$DATA_DIR/locations.yaml`
3. Project repo files: `$DATA_DIR/projects/*/project_context/locations.yaml`
4. Optional env file: `$GRIDSIGHT_LOCATIONS_FILE`
5. Optional per-user personal override: `~/.gridsight/locations.yaml`

`${VAR}` and POSIX `${VAR:-default}` expressions expand automatically at runtime.

### Host-Aware Runtime Resolution Order

Each GridSight backend identifies its host via `GRIDSIGHT_HOST_ID` (defaults to `localhost`; set to `gila` by the GILA Slurm launcher). When mounting DuckDB views for an artifact:

```mermaid
flowchart TD
    REQ["Resolve (scenario, role) on active host"] --> P1{"Replica with host == GRIDSIGHT_HOST_ID\nand state == present?"}
    P1 -- Yes --> LOCAL["Mount direct local POSIX / Lustre Parquet view\n(10+ GB/s on HPC, 0 copies)"]
    P1 -- No --> P2{"Replica with kind == s3\nand state == present?"}
    P2 -- Yes --> S3["Mount DuckDB httpfs s3:// view\n(byte-range pushdown)"]
    P2 -- No --> P3["Mark remote_only (no crash)\nSurface exact host & URI to user/agent"]
```

---

## 4. Semantic Bulk DuckDB Contract (v1)

All Bulk scenarios registered in `gs_catalog.scenarios` are also exposed in `gs_bulk.scenarios` with per-scenario DuckDB views under `bulk_<project>__<scenario>.*`.

### 4.1 Strict Lossless Ingest Rule
**Never mutate or sign-flip data values during ingest.**
- Storage charging and flexible load remain verbatim as **negative values in `generation`**.
- Raw solver load signs (e.g., Sienna's negative consumption convention) remain verbatim in `load`.
- Sign conventions are stored strictly as scenario metadata (`load_sign: -1 | +1`, `storage_in_generation: true | false`, `timezone`) and interpreted at **query/chart time** by GAT.

### 4.2 Progressive Stage Tables (Long / Tidy Format)

- **Stage 0 (`system`)** — static physical grid assets (projected from GeoParquet, Infrasys DB, or Sienna JSON):
  - `buses(bus_id, base_kv, lon, lat, ...)`
  - `generators(entity_id, bus_id, display_group, capacity_mw, is_vre, status, lon, lat, ...)` *(includes `status = 'failed'` for pre-solve QA filtering)*
  - `branches(entity_id, from_bus_id, to_bus_id, voltage_kv, voltage_class, rating_mw, geometry, ...)`
- **Stage 1 (`prep`)** — pre-solve weather/VRE availability & demand:
  - `load(entity_id VARCHAR, timestamp TIMESTAMP, value_mw DOUBLE)`
  - `availability(entity_id VARCHAR, timestamp TIMESTAMP, value_mw DOUBLE)`
- **Stage 2 (`solved`)** — PCM dispatch, flows, and optional duals/prices:
  - `generation(entity_id VARCHAR, timestamp TIMESTAMP, value_mw DOUBLE)` *(negative values = storage charging / flexible load)*
  - `line_flow(entity_id VARCHAR, timestamp TIMESTAMP, value_mw DOUBLE)` *(signed MW `from_bus → to_bus`)*
  - Optional: `charging`, `lmp(entity_id, timestamp, value_usd_mwh)`, `unserved_energy`, `soc`

### 4.3 Stage-Gated Layers & Default GAT Charts

| Stage | `Transmission Network` Chips | `Generators` Chips | GAT Default Charts Enabled |
|---|---|---|---|
| **Stage 0 (`system`)** | `kV`, `C` | `C` | *(Static System inspection)* |
| **Stage 1 (`prep`)** | `kV`, `C` | `A`, `C`, `Failed (N)` | `Load vs. Solar & Wind Availability`, `System Demand` |
| **Stage 2 (`solved`)** | `F`, `kV`, `C` | `G`, `A`, `X`, `Failed (N)` | All 5: `Load vs. Solar & Wind Availability`, `System Demand` *(with Charging / Flex Load)*, `System Generation by Tech`, `Curtailment`, `Avg Transmission Loading` |

---

## 5. Remote HPC Backend (GILA / Slurm)

Multi-scenario CONUS or WECC PCM studies routinely exceed laptop SSD capacity (500 GB – 20 TB). Because **Deck.gl runs on the laptop browser's GPU** while **DuckDB runs on the server**, GridSight runs its headless backend directly on an HPC Slurm compute/visualization node (never the shared login node) and streams only compact slices to the laptop:

```mermaid
sequenceDiagram
    actor User as Researcher (Laptop Browser + GPU)
    participant Bun as Local GridSight Proxy (:3001)
    participant SSH as SSH ProxyJump Tunnel (:5002 -> Node:5001)
    participant HPC as Slurm Compute/Vis Node (FastAPI + DuckDB + GAT)
    participant Lustre as Lustre (/projects/<alloc>/gridsight)

    User->>HPC: sbatch scripts/hpc/launch_gridsight_slurm.sh --host-id gila
    HPC->>Lustre: Mount gs_catalog.* + bulk_* views (0 GB copied)
    HPC-->>User: Writes hpc_session.json (node, port, ssh_tunnel_cmd)
    User->>SSH: ssh -N -L 5002:<gila-node>:5001 gila
    User->>Bun: Sidebar -> Backend Switcher -> Connect http://127.0.0.1:5002
    Bun->>SSH: GET /api/extensions & /api/extensions/gat/geometry/... (~10 MB once)
    User->>Bun: Scrub clock to 2012-07-15
    Bun->>SSH: GET /api/extensions/gat/dataset/.../stream/2012-07-15
    SSH->>HPC: DuckDB reads ONLY 2012-07-15 Parquet row groups from Lustre
    HPC-->>User: Streams ~2 MB Arrow IPC + ~50 KB chart JSON
```

### Quick Start on GILA

1. **Launch headless backend on a GILA Slurm node** (never on the login node):
   ```bash
   sbatch --account=<alloc> --time=04:00:00 --cpus-per-task=8 --mem=64G \
     scripts/hpc/launch_gridsight_slurm.sh \
     --data-dir /projects/<alloc>/gridsight \
     --host-id gila
   ```
   Check `/projects/<alloc>/gridsight/hpc_session.json` for the allocated `<gila-node>` and port.

2. **Open the SSH tunnel from your laptop:**
   ```bash
   ssh -N -L 5002:<gila-node>:5001 gila
   ```

3. **Switch backends in GridSight (zero restart):**
   Click the **Backend Switcher** badge in the sidebar header, select **GILA HPC (SSH Tunnel)** (`http://127.0.0.1:5002`), and click **Connect & Reload**. Use **Reset to Local** at any time to return to your laptop backend.

---

## 6. Declarative Torc YAML Workflow Recipes

GridSight discovers declarative YAML workflow recipes from:
- `$DATA_DIR/workflows/*.yaml`
- `$GRIDSIGHT_WORKFLOW_RECIPES_DIR/*.yaml` (optional)

Built-in Bulk starter recipes live in `data/workflows/`:
- `r2x_vre_prep.yaml` — invokes `r2x-profiles` CLI and registers a Stage-1 `prep` scenario
- `r2x_vre_prep_opflow.yaml` — runs `r2x-profiles` → `r2x pipe` → `opflow solve` → registers a Stage-2 `solved` scenario
- `gat_ingest_pcm.yaml` — uses GAT's native Sienna `.h5` / PLEXOS `.zip` reader to extract lossless tidy Parquet
- `cats_multi_weather_gila.yaml` — sweeps CATS California across weather years (`2012`, `2018`, `2019`) on GILA under a shared `gila_cats_alloc` storage root

### Runtime Template Variables
Every YAML recipe can interpolate user-supplied `parameters` plus built-in runtime context:
`{{work_dir}}`, `{{data_dir}}`, `{{run_id}}`, `{{target}}`, `{{gridsight_python}}`, `{{server_dir}}`.

---

## 7. API Reference Summary

| Endpoint | Hosted By | Purpose |
|---|---|---|
| `GET /api/catalog/locations` | FastAPI | Active `host_id` + merged `storage_roots` from `locations.yaml` |
| `POST /api/catalog/locations` | FastAPI | Add/update a `storage_root` in `locations.yaml` |
| `GET /api/catalog/artifacts` | FastAPI | List artifacts (`table:*`, `model:*`, `raw:*`, ...) with host-aware resolution status |
| `GET /api/bulk/scenarios` | FastAPI | List registered Semantic Bulk scenarios |
| `POST /api/bulk/scenarios/register` | FastAPI | Register/update a scenario + hot-mount DuckDB views & refresh GAT |
| `POST /api/bulk/scenarios/reload` | FastAPI | Reload `locations.yaml` + `catalog.json` and remount DuckDB |
| `GET /api/workflows/templates` | FastAPI | List extension templates + declarative Torc YAML recipes |
| `POST /api/workflows/recipes/{name}/preview` | FastAPI | Render a Torc YAML recipe without submitting |
| `POST /api/workflows/submit` | FastAPI | Submit an extension or YAML recipe (`extension: "recipes"`) to Torc |
| `GET /api/backend/status` | Bun Proxy | Probe active backend health, `host_id`, and `storage_roots` |
| `POST /api/backend/select` | Bun Proxy | Dynamically switch proxy to a Remote HPC Backend (e.g. GILA SSH tunnel) |
| `POST /api/backend/reset` | Bun Proxy | Reset proxy back to the default Local Backend |
