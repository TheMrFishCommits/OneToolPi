from api.checkout import complete_checkout
from api.models import Order


def test_checkout_charges_order_total():
    result = complete_checkout(Order(customer_id="cus_2", total_cents=4500))
    assert result.amount_cents == 4500
