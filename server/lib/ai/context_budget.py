"""Context budget, stale tool-output pruning, and progressive tool disclosure.

Keeps LLM context lean for visualization & analytics sessions by retaining:
1. System prompt (index 0)
2. User intentions (`role == "user"`) and concise assistant replies
3. Only the most recent turn's tool feedback in full — older bulky `role == "tool"`
   payloads are replaced with 1-line stubs so multi-turn chats never accumulate
   tens of kilobytes of stale JSON.
"""
from __future__ import annotations

import json
import re
from typing import Any


def summarize_tool_payload(raw_content: str, *, tool_name: str = "", max_chars: int = 240) -> str:
    """Produce a compact 1-line JSON summary for a pruned tool message."""
    text = str(raw_content or "")
    if len(text) <= max_chars:
        return text
    byte_len = len(text.encode("utf-8"))
    try:
        parsed = json.loads(text)
    except Exception:
        return json.dumps({
            "pruned": True,
            "tool": tool_name or "tool",
            "bytes": byte_len,
            "preview": text[:120],
        })

    if isinstance(parsed, dict):
        if parsed.get("error"):
            return json.dumps({
                "pruned": True,
                "tool": tool_name or "tool",
                "error": str(parsed["error"])[:140],
            })
        summary: dict[str, Any] = {
            "pruned": True,
            "tool": tool_name or "tool",
            "bytes": byte_len,
        }
        for k in ("status", "target", "story_id", "name", "chapter_count", "row_count", "total_entities"):
            if k in parsed:
                summary[k] = parsed[k]
        if "applied" in parsed and isinstance(parsed["applied"], dict):
            summary["applied_keys"] = list(parsed["applied"].keys())
        return json.dumps(summary)
    if isinstance(parsed, list):
        return json.dumps({
            "pruned": True,
            "tool": tool_name or "tool",
            "items": len(parsed),
            "bytes": byte_len,
        })
    return json.dumps({"pruned": True, "tool": tool_name or "tool", "bytes": byte_len})


def compact_conversation_history(
    messages: list[dict[str, Any]],
    *,
    keep_recent_user_turns: int = 2,
    max_active_tool_chars: int = 4000,
    max_old_tool_chars: int = 260,
    max_history_messages: int = 28,
) -> list[dict[str, Any]]:
    """Return a compacted copy of `messages` preserving user intent and concise tool feedback.

    - Never mutates the caller's list or dicts in place.
    - Keeps system prompt (index 0) + all user messages in the sliding window.
    - Prunes bulky `role == "tool"` responses from turns older than
      `keep_recent_user_turns` down to a 1-line JSON stub.
    - Caps even active-turn tool outputs at `max_active_tool_chars`.
    """
    if not messages:
        return []

    system_prefix = [messages[0]] if messages[0].get("role") == "system" else []
    body = messages[1:] if system_prefix else list(messages)

    # Trim oldest turns if conversation exceeds max_history_messages, cutting cleanly on a user boundary
    if len(body) > max_history_messages:
        cut = len(body) - max_history_messages
        while cut < len(body) and body[cut].get("role") != "user":
            cut += 1
        if cut < len(body):
            body = body[cut:]

    # Identify index of the Nth most recent user message (boundary between "old" and "recent" turns)
    user_indices = [i for i, m in enumerate(body) if m.get("role") == "user"]
    recent_cutoff = (
        user_indices[-keep_recent_user_turns]
        if len(user_indices) >= keep_recent_user_turns
        else 0
    )

    compacted: list[dict[str, Any]] = list(system_prefix)
    for i, msg in enumerate(body):
        role = msg.get("role")
        if role == "tool":
            content = str(msg.get("content") or "")
            tname = str(msg.get("name") or msg.get("tool_call_id") or "")
            if i < recent_cutoff and len(content) > max_old_tool_chars:
                copy = dict(msg)
                copy["content"] = summarize_tool_payload(content, tool_name=tname, max_chars=max_old_tool_chars)
                compacted.append(copy)
            elif len(content) > max_active_tool_chars:
                copy = dict(msg)
                copy["content"] = (
                    content[:max_active_tool_chars]
                    + f"... [truncated {len(content) - max_active_tool_chars} chars]"
                )
                compacted.append(copy)
            else:
                compacted.append(msg)
        else:
            compacted.append(msg)
    return compacted


_INTENT_RULES: list[tuple[re.Pattern[str], set[str]]] = [
    (re.compile(r"\b(sql|select|query|table|column|bulk_|sum|count|max|min|curtailment|charging|negative)\b", re.I), {"analytics"}),
    (re.compile(r"\b(story|stories|chapter|walkthrough|narration|guiding_prompt)\b", re.I), {"stories", "map"}),
    (re.compile(r"\b(scorecard|delta|mover|stress|window|time\s*series|entity\s+series)\b", re.I), {"compare"}),
    (re.compile(r"\b(open\s+a\s+\d*-?tile|comparison|compare|side-by-side|tile-?\d+|slot)\b", re.I), {"compare_layout", "map"}),
    (re.compile(r"\b(map|basemap|camera|pan|zoom|street|highway|label|water|layer|radius|width)\b", re.I), {"map"}),
    (re.compile(r"\b(ext__|extension|feeder|custom)\b", re.I), {"extension"}),
]


def select_tools_for_prompt(
    prompt: str,
    registry: Any,
    *,
    include_extensions: bool = True,
) -> list[dict[str, Any]]:
    """Progressive tool disclosure: select only the tool categories relevant to `prompt`.

    Dramatically reduces prompt tokens and local-model wall time by omitting
    unrelated tool schemas. Falls back to the full registry when intent is broad
    or ambiguous.
    """
    text = str(prompt or "")
    matched_categories: set[str] = set()
    for pat, cats in _INTENT_RULES:
        if pat.search(text):
            matched_categories.update(cats)

    if not matched_categories:
        return registry.to_openai_declarations(include_extensions=include_extensions)

    selected: list[dict[str, Any]] = []
    for name in registry.names(include_extensions=include_extensions):
        spec = registry.get(name)
        if spec is None:
            continue
        if spec.category in matched_categories:
            selected.append(spec.to_openai_declaration())
    return selected or registry.to_openai_declarations(include_extensions=include_extensions)


_COMPLEX_REASONING_PATTERNS: list[re.Pattern[str]] = [
    re.compile(r"\b(join|curtailment|charging|negative|value_mw\s*<|subquery|with\s+\w+\s+as)\b", re.I),
    re.compile(r"\b(stress\s+window|time\s*series|entity\s+series|scorecard|delta|mover|compare\b.*\band\b)\b", re.I),
    re.compile(r"\b(then\s+in\s+one|first\s+call\b.*\bthen\s+call|compare\s+.*\bthen\b)\b", re.I),
]

SET_REASONING_EFFORT_DECL: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "set_reasoning_effort",
        "description": (
            "Adjust your own reasoning/thinking effort for the next turn. "
            "Call with level='medium' or 'high' when a task requires multi-step "
            "planning, SQL joins, or error recovery."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "level": {
                    "type": "string",
                    "enum": ["none", "low", "medium", "high"],
                    "description": "Target reasoning effort for subsequent turns.",
                },
                "reason": {
                    "type": "string",
                    "description": "Optional brief reason for changing effort.",
                },
            },
            "required": ["level"],
        },
    },
}


def select_reasoning_effort(prompt: str) -> str:
    """Choose initial reasoning effort ('none' vs 'medium') from user intent.

    Simple single-step map/story/extension/aggregate requests start fast at
    'none' (~5x lower wall time); multi-step compare analytics and SQL joins
    start at 'medium' for maximum accuracy.
    """
    text = str(prompt or "")
    for pat in _COMPLEX_REASONING_PATTERNS:
        if pat.search(text):
            return "medium"
    return "none"


_CHAT_CORE_ALWAYS = {
    "update_map_view",
    "list_layers",
    "list_scenarios",
    "set_scenario",
    "query_data",
    "run_sql_query",
}

_CHAT_GROUP_RULES: list[tuple[re.Pattern[str], set[str]]] = [
    (
        re.compile(r"\b(compare|tile|slot|scorecard|delta|mover|stress|window|series|side-by-side)\b", re.I),
        {
            "configure_compare_tiles",
            "detect_stress_windows",
            "get_comparison_scorecard",
            "get_comparison_delta",
            "get_comparison_entity_series",
        },
    ),
    (
        re.compile(r"\b(story|stories|chapter|perspective|walkthrough|narration|guiding_prompt)\b", re.I),
        {
            "create_story",
            "list_stories",
            "apply_story",
            "list_perspectives",
            "apply_perspective",
            "create_perspective",
        },
    ),
    (
        re.compile(r"\b(map|basemap|camera|pan|zoom|street|highway|label|water|layer|style|color|radius|width|legend|clock|year)\b", re.I),
        {
            "pan_map",
            "zoom_map",
            "fit_map_to_bounds",
            "set_basemap",
            "set_basemap_detail",
            "set_layer_visibility",
            "style_layer",
            "update_layer_style",
            "set_category_colors",
            "set_clock_year",
        },
    ),
    (
        re.compile(r"\b(chart|plot|histogram|timeseries|graph|hover)\b", re.I),
        {"list_charts", "open_chart", "close_charts", "arrange_charts", "create_hover_chart"},
    ),
    (
        re.compile(r"\b(extension|ext__|workflow|torc|run|hpc|compute|tool)\b", re.I),
        {
            "list_extension_tools",
            "call_extension_tool",
            "refresh_extension",
            "list_workflow_templates",
            "submit_workflow",
            "get_workflow_run",
        },
    ),
]


def select_chat_tools(
    prompt: str,
    all_tool_defs: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Progressive disclosure for the full in-app chat `TOOL_DEFINITIONS` list.

    Keeps core map/SQL tools + matched intent groups (and any namespaced `ext__*`
    tools when extensions are mentioned). Falls back to `all_tool_defs` when no
    specific intent matches so broad exploratory prompts never lose capability.
    """
    text = str(prompt or "")
    allowed: set[str] = set()
    matched_any = False
    for pat, names in _CHAT_GROUP_RULES:
        if pat.search(text):
            matched_any = True
            allowed.update(names)

    if not matched_any:
        return all_tool_defs

    allowed.update(_CHAT_CORE_ALWAYS)
    include_ext_prefix = bool(re.search(r"\b(extension|ext__|feeder|custom)\b", text, re.I))
    filtered = [
        d for d in all_tool_defs
        if (d.get("function", {}).get("name") in allowed)
        or (include_ext_prefix and str(d.get("function", {}).get("name") or "").startswith("ext__"))
    ]
    return filtered or all_tool_defs


