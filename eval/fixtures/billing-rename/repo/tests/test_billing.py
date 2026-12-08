import pytest

from services.billing import charge_customer


def test_charge_customer_uses_card_token():
    result = charge_customer("cus_1", amount=1200)
    assert result.token == "tok_cus_1"
    assert result.amount_cents == 1200


def test_charge_customer_rejects_zero():
    with pytest.raises(ValueError):
        charge_customer("cus_1", amount=0)
