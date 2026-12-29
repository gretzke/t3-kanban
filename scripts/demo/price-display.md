# Price display in the cart

The cart shows a price before the server confirms it. This doc says how the display stays calm.

## Decision

The row reserves the space for the price. The price appears **without** a movement of the button below it.

> A skeleton was also a candidate. It flickers when the price arrives in less than 100 ms.

## Order of the work

1. Reserve the height of the row
   - for the total
   - for each article
     - also with a gift card
     - also with a long name
2. Show the price
   1. from the cache, if it is younger than 5 minutes
   2. else from the server
3. Measure the layout shift

### State

- [x] Row height
- [x] Gift card
- [ ] Measurement on a slow connection

## Values

| Width | Row height | Font size | Longest price | Longest price with a gift card | Layout shift before | Layout shift after |
|---:|---:|---:|---|---|---:|---:|
| 320 px | 56 px | 15 px | 1,234.50 | 1,234.50 (-50.00) | 0.21 | 0.00 |
| 390 px | 56 px | 16 px | 12,345.50 | 12,345.50 (-50.00) | 0.18 | 0.00 |
| 1440 px | 48 px | 16 px | 123,456.50 | 123,456.50 (-50.00) | 0.04 | 0.00 |

## Code

The formatter has no state, so that the cart and the order mail share it. Use `formatPrice` and not `toFixed`.

```ts
export function formatPrice(cents: number, currency: string, locale = navigator.language): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)
}
```

---

The measurement follows the [layout shift guide](https://web.dev/articles/cls). An example with a & b < c stays as it is.
