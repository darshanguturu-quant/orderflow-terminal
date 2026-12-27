# Market holiday calendar

`NSE_CALENDAR` in [`src/market/hours.js`](../src/market/hours.js) holds NSE equity and equity-derivatives
trading holidays. The server and the browser page both use it.

## Where the current dates come from

| Year | Source | How far it was checked |
| :--- | :--- | :--- |
| 2026 | Carried over from the upstream repository | Not re-verified |
| 2027 | NSE/CMTR/78111, 22 December 2026 | Retrieved 27 December 2026. [Zerodha's calendar](https://zerodha.com/marketintel/holiday-calendar/) was read in full and matched a search extract of the circular. **The circular PDF was not opened** (the NSE archive timed out, BSE's notice returned 403). |

Please compare the 2027 list with the circular itself when you can reach it.

## Adding a year (each December)

1. Take the weekday holidays from the exchange circular. Weekend holidays are not listed.
2. Add an entry to `NSE_CALENDAR` with `source`, `verification` and `holidays`.
3. Run `npm test`: `test/calendar.test.js` rejects weekends, bad or unsorted dates and missing provenance.

The server warns at startup in December when next year is missing, and `/api/health` reports
`holidayCalendarCovered` for the current year. Dates are never derived or guessed.

## A change announced during the year

Set in `.env` and restart:

```
NSE_EXTRA_HOLIDAYS=2027-02-18
NSE_CANCELLED_HOLIDAYS=2027-05-17
```

Invalid dates are ignored with a warning.

## Not modelled

Special sessions (Muhurat trading, weekend sessions). Such a day counts as closed.
