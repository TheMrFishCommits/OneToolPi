# Pricing rules

All amounts are whole cents.

1. **Subtotal.** Add up `quantity × unit_price_cents` over the order's items. Some files store `quantity` as text (`"3"`); treat it as the number. An order with no items has a subtotal of 0.
2. **Discount.** Decided by `discount_code`, compared without regard to upper or lower case:
   - `WELCOME10`: 10% of the subtotal, rounded down to a whole cent.
   - `STAFF25`: 25% of the subtotal, rounded down to a whole cent.
   - `BULK500`: 500 cents off when the subtotal is 10,000 cents or more, otherwise nothing.
   - Anything else (the field missing, `null`, empty, or a code not listed here): no discount.
3. **Net.** Subtotal minus discount.
4. **Tax.** The net multiplied by the region's rate, rounded to the nearest cent with halves rounded up. Tax is not charged on shipping.

   | Region | Rate |
   | ------ | ---- |
   | NORTH  | 8.25% |
   | SOUTH  | 6% |
   | EAST   | 0% |
   | WEST   | 9.5% |

5. **Shipping.** 499 cents. Free when the net is 5,000 cents or more.
6. **Total.** Net plus tax plus shipping.

## Worked example

Items: 3 × 1,250 and 1 × 899. Code `WELCOME10`. Region `NORTH`.

- Subtotal: 3,750 + 899 = 4,649
- Discount: 10% of 4,649 = 464.9, rounded down to 464
- Net: 4,649 − 464 = 4,185
- Tax: 4,185 × 8.25% = 345.2625, rounded to 345
- Shipping: 499, because the net is under 5,000
- Total: 4,185 + 345 + 499 = 5,029
