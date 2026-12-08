"""Shipping prices."""

# (upper weight limit in kg, price). Limits are inclusive.
TIERS: list[tuple[float, float]] = [(1, 2.50), (5, 5.00), (20, 12.00)]
# Anything heavier than the last limit.
OVER_LIMIT_PRICE = 25.00


def shipping_cost(weight_kg: float) -> float:
    """Price for a parcel of the given weight."""
    if weight_kg <= 0:
        raise ValueError("weight must be positive")
    for limit, price in TIERS:
        if weight_kg <= limit:
            return price
    return OVER_LIMIT_PRICE
