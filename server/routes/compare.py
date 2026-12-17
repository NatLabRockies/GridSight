"""Cross-Scenario Comparison REST routes (/api/compare/*)."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from lib.auth import require_api_key
from lib.compare_engine import (
    ScenarioSlice,
    compute_entity_series,
    compute_scorecard,
    compute_spatial_delta,
    detect_stress_windows,
    format_scorecard_csv,
)
from lib.responses import make_response

logger = logging.getLogger("gridsight.compare")
router = APIRouter()


class SliceBody(BaseModel):
    slot_id: str | None = None
    project: str
    scenario: str
    label: str = ""
    window_preset: str = "full"
    start_ts: str | None = None
    end_ts: str | None = None


class ScorecardBody(BaseModel):
    slots: list[SliceBody] = Field(default_factory=list)
    baseline_slot_id: str | None = None
    format: str = "json"  # json | csv


class SpatialDeltaBody(BaseModel):
    baseline: SliceBody
    target: SliceBody
    layer_kind: str = "generators"  # generators | transmission
    metric: str | None = None       # generation | availability | curtailment | capacity_factor | loading_pct | signed_flow_mw | abs_flow_mw
    alignment: str = "summary"      # exact | day_of_year | sun_sat_window | summary
    agg_mode: str = "mean"          # timestamp | mean | peak | sum
    step_index: int = 0
    include_geometry: bool = True


class EntitySeriesBody(BaseModel):
    slots: list[SliceBody] = Field(default_factory=list)
    entity_id: str
    table_name: str = "generation"
    alignment: str = "sun_sat_window"
    baseline_slot_id: str | None = None


@router.get("/api/compare/windows/{project}/{scenario}")
async def getStressWindows(
    project: str,
    scenario: str,
    request: Request,
    _=Depends(require_api_key),
):
    duck = request.app.state.duckdb_engine
    try:
        result = detect_stress_windows(duck.conn, duck.lock, project, scenario)
        return make_response(result)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except Exception as e:
        logger.exception("Stress window detection failed for %s/%s", project, scenario)
        raise HTTPException(500, str(e))


@router.post("/api/compare/scorecard")
async def getComparisonScorecard(
    body: ScorecardBody,
    request: Request,
    _=Depends(require_api_key),
):
    duck = request.app.state.duckdb_engine
    try:
        slices = [ScenarioSlice.from_dict(s.model_dump(), idx) for idx, s in enumerate(body.slots)]
        result = compute_scorecard(
            duck.conn,
            duck.lock,
            slices,
            baseline_slot_id=body.baseline_slot_id,
        )
        if body.format == "csv":
            return Response(
                content=format_scorecard_csv(result),
                media_type="text/csv",
                headers={"Content-Disposition": 'attachment; filename="comparison_scorecard.csv"'},
            )
        return make_response(result)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        logger.exception("Scorecard computation failed")
        raise HTTPException(500, str(e))


@router.post("/api/compare/delta")
async def getComparisonSpatialDelta(
    body: SpatialDeltaBody,
    request: Request,
    _=Depends(require_api_key),
):
    duck = request.app.state.duckdb_engine
    try:
        base_slice = ScenarioSlice.from_dict(body.baseline.model_dump(), 0)
        tgt_slice = ScenarioSlice.from_dict(body.target.model_dump(), 1)
        result = compute_spatial_delta(
            duck.conn,
            duck.lock,
            base_slice,
            tgt_slice,
            layer_kind=body.layer_kind,
            metric=body.metric,
            alignment=body.alignment,
            agg_mode=body.agg_mode,
            step_index=body.step_index,
            include_geometry=body.include_geometry,
        )
        return make_response(result)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        logger.exception("Spatial delta computation failed")
        raise HTTPException(500, str(e))


@router.post("/api/compare/entity-series")
async def getComparisonEntitySeries(
    body: EntitySeriesBody,
    request: Request,
    _=Depends(require_api_key),
):
    duck = request.app.state.duckdb_engine
    try:
        slices = [ScenarioSlice.from_dict(s.model_dump(), idx) for idx, s in enumerate(body.slots)]
        result = compute_entity_series(
            duck.conn,
            duck.lock,
            slices,
            entity_id=body.entity_id,
            table_name=body.table_name,
            alignment=body.alignment,
            baseline_slot_id=body.baseline_slot_id,
        )
        return make_response(result)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        logger.exception("Multi-scenario entity series failed")
        raise HTTPException(500, str(e))
