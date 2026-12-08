"""Charging customers."""

from payments.client import ChargeResult, PaymentClient, lookup_token

client = PaymentClient()


def charge_customer(customer_id: str, amount: int) -> ChargeResult:
    """Charge a stored card. `amount` is in cents."""
    token = lookup_token(customer_id)
    return client.charge(token, amount)
