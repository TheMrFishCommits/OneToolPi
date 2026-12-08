"""A stand-in for the payment provider."""

from dataclasses import dataclass, field


@dataclass(frozen=True)
class ChargeResult:
    charge_id: str
    token: str
    amount_cents: int


@dataclass
class PaymentClient:
    charges: list[ChargeResult] = field(default_factory=list)

    def charge(self, token: str, amount_cents: int) -> ChargeResult:
        if amount_cents <= 0:
            raise ValueError("amount_cents must be positive")
        result = ChargeResult(f"ch_{len(self.charges) + 1}", token, amount_cents)
        self.charges.append(result)
        return result


def lookup_token(customer_id: str) -> str:
    return f"tok_{customer_id}"
