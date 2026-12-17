"""UnitArrow registry & WASM asset routes for client-side unit awareness."""

from __future__ import annotations

from fastapi import APIRouter, Response

from lib.units import WASM_PATH, get_merged_registry_toml

router = APIRouter()


@router.get("/api/units/wasm")
def get_unitarrow_wasm():
    if not WASM_PATH.is_file():
        return Response(content="unitarrow_wasm.wasm not found", status_code=404)
    return Response(
        content=WASM_PATH.read_bytes(),
        status_code=200,
        media_type="application/wasm",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/api/units/registry.toml")
def get_unitarrow_registry():
    toml_text = get_merged_registry_toml()
    if not toml_text:
        return Response(content="UnitArrow registry not configured", status_code=404)
    return Response(
        content=toml_text,
        status_code=200,
        media_type="text/plain; charset=utf-8",
        headers={"Cache-Control": "public, max-age=3600"},
    )
