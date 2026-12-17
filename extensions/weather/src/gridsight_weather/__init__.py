"""GridSight generic weather extension and standalone pure-Python weather client."""

from __future__ import annotations

from .client import (
    STATION_CATALOG,
    WEATHER_PRESETS,
    aggregate_load_to_mesh,
    build_event_accumulation,
    fetch_hourly_weather,
    fetch_mesh_weather,
    generate_mesh_cells,
    list_weather_caches,
)
try:
    from .extension import WeatherExtension
except ImportError:  # standalone client usage outside GridSight server
    WeatherExtension = None  # type: ignore[assignment,misc]

__all__ = [
    "STATION_CATALOG",
    "WEATHER_PRESETS",
    "WeatherExtension",
    "aggregate_load_to_mesh",
    "build_event_accumulation",
    "fetch_hourly_weather",
    "fetch_mesh_weather",
    "generate_mesh_cells",
    "list_weather_caches",
]
