from sync import normalise_currency, to_usd_cents


def test_usd_is_unchanged():
    assert to_usd_cents(1234, 1_000_000) == 1234


def test_rounds_half_up():
    assert to_usd_cents(1, 1_500_000) == 2


def test_known_code_is_kept():
    assert normalise_currency("EUR") == "EUR"
