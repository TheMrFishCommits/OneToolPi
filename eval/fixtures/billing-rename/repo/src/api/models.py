"""Request models for the checkout API."""

import warnings
from dataclasses import dataclass


@dataclass
class Order:
    customer_id: str
    total_cents: int

    @property
    def total(self) -> int:
        """Deprecated: use total_cents."""
        warnings.warn("use Order.total_cents", DeprecationWarning, stacklevel=2)
        return self.total_cents
