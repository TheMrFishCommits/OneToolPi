import pytest

from shipping import shipping_cost


def test_light_parcel():
    assert shipping_cost(0.5) == 2.50


def test_limits_are_inclusive():
    assert shipping_cost(5) == 5.00


def test_heavy_parcel():
    assert shipping_cost(40) == 25.00


def test_rejects_zero():
    with pytest.raises(ValueError):
        shipping_cost(0)
