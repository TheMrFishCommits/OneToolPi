"""Retry a failed payment."""

from jobs.models import RetryJob
from payments.client import ChargeResult
from services.billing import charge_customer

MAX_ATTEMPTS = 3


def retry_payment(job: RetryJob) -> ChargeResult | None:
    if job.attempt > MAX_ATTEMPTS:
        return None
    return charge_customer(job.customer_id, amount=job.amount)
