from jobs.models import RetryJob
from jobs.retry_payment import retry_payment


def test_retry_charges_job_amount():
    result = retry_payment(RetryJob(customer_id="cus_3", amount_cents=900))
    assert result is not None
    assert result.amount_cents == 900


def test_retry_gives_up_after_max_attempts():
    assert retry_payment(RetryJob(customer_id="cus_3", amount_cents=900, attempt=4)) is None
