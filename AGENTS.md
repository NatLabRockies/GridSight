# GridSight Agent Development Rules

## Core Architecture Constraints
- Keep `server/` domain-agnostic: never import domain modeling packages (`r2x`, `gat`, `gdm`, `infrasys`) into GridSight core.
- Never mutate ingested dataset values; preserve lossless `load_sign` and negative-generation storage/flex-load metadata.
- Follow existing conventions in `CLAUDE.md` (Python 3.11+ with `from __future__ import annotations`, React functional components with MUI, `apiFetch` / `loaders.js`).

## Mandatory Feature Walkthrough Stories
Whenever implementing a new user-facing feature, workspace mode, visualization flavor, analytical drawer, or multi-step workflow in GridSight, **create or update a Feature Walkthrough Story** so a human operator or AI agent can step through and verify every capability directly in the UI.

### Required Artifacts
1. **Idempotent Seeder Script (`scripts/seed_<feature>_story.py`):**
   - Follow the pattern in `scripts/seed_compare_story.py` and `scripts/seed_demo_story.py`.
   - Use `/api/stories`, `/api/perspectives`, and `/api/stories/{id}/steps` (with `X-MyApp-ApiKey`), deleting any prior story of the same name so re-runs are idempotent.
   - Support `--export <path>` to emit a portable story bundle via `GET /api/stories/{id}/export`.
2. **Portable Bundle (`examples/stories/<feature>.gridsight-story.json`):**
   - Commit the exported `.gridsight-story.json` so any clean instance can import the walkthrough directly from the Story Editor.
3. **Seeded Dev Instance:**
   - Run the seeder against the local backend (`:5001`) as part of end-to-end verification so the Story is immediately selectable in the Story Picker.

### Chapter & State Standards
- **One capability per chapter:** Open with a baseline orientation chapter, then dedicate one chapter to each major layout, visual mode, alignment/filter control, drawer, or drilldown chart.
- **Full state replay via `viewState.js`:** Ensure any new workspace/drawer state is captured in `web/src/lib/viewState.js` (`captureViewState` / `applyViewState`) and covered by Vitest unit tests so stepping through chapters reproduces the exact view without manual clicks.
- **Agent- & presenter-ready metadata:** Always populate Story `description` + `guiding_prompt` and per-chapter `description`, `narration`, and `suggested_prompts`.
- **Keep playback accessible:** Any fullscreen or overlay workspace must sit below `ChartFrame` / `ChartDock` (`zIndex: 1400`, e.g., `zIndex: 1300`) so `StoryPlaybackPanel` (Prev/Next and `←`/`→` keyboard navigation) remains usable across every chapter.
