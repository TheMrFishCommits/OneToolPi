"""Job payloads."""

import warnings
from dataclasses import dataclass


@dataclass
class RetryJob:
    customer_id: str
    amount_cents: int
    attempt: int = 1

    @property
    def amount(self) -> int:
        """Deprecated: use amount_cents."""
        warnings.warn("use RetryJob.amount_cents", DeprecationWarning, stacklevel=2)
        return self.amount_cents
