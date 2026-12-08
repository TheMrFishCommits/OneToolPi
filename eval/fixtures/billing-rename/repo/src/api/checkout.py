"""Checkout endpoint logic."""

from api.models import Order
from payments.client import ChargeResult
from services.billing import charge_customer


def complete_checkout(order: Order) -> ChargeResult:
    return charge_customer(order.customer_id, amount=order.total)
