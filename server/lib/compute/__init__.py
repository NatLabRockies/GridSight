"""Compute & workflow execution services (Torc integration)."""

from .torc_manager import TorcManager, is_compute_enabled

__all__ = ["TorcManager", "is_compute_enabled"]
