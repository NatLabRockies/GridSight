"""Unit tests for domain-agnostic extension default chart_theme resolution and merging."""
from __future__ import annotations

from gridsight.extensions import ExtensionManifest, GridSightExtensionBase
from routes.extensions import _merge_chart_options, _resolve_chart_theme


class _DummyThemedExtension(GridSightExtensionBase):
    def get_manifest(self) -> ExtensionManifest:
        return ExtensionManifest(
            name="dummy-themed",
            display_name="Dummy Themed",
            version="0.1.0",
            chart_theme={
                "series_colors": {
                    "Series A": "#c2410c",
                    "Series B": "#a855f7",
                },
                "series_styles": {
                    "Series A": {"width": 2.5},
                },
            },
        )


def test_resolve_chart_theme_from_manifest():
    ext = _DummyThemedExtension()
    theme = _resolve_chart_theme(ext)
    assert theme["series_colors"]["Series A"] == "#c2410c"
    assert theme["series_colors"]["Series B"] == "#a855f7"
    assert theme["series_styles"]["Series A"] == {"width": 2.5}


def test_merge_chart_options_preserves_siblings_and_allows_overrides():
    theme = {
        "series_colors": {"Series A": "#c2410c", "Series B": "#a855f7"},
        "series_styles": {"Series A": {"width": 2.5}},
    }
    chart_opts = {
        "time_axis": "timestamp",
        "series_colors": {"Series A": "#ea580c", "Series C": "#059669"},
    }
    merged = _merge_chart_options(theme, chart_opts)
    assert merged["time_axis"] == "timestamp"
    assert merged["series_colors"] == {
        "Series A": "#ea580c",
        "Series B": "#a855f7",
        "Series C": "#059669",
    }
    assert merged["series_styles"] == {"Series A": {"width": 2.5}}
