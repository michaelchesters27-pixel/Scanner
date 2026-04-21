# EUR/USD Continuation Scanner

Background-running GitHub / Netlify / Supabase package built to the locked master spec.

## Locked build summary
- Pair: **EUR/USD only**
- Strategy: **H1 bias + M15 pullback into value + M5 sweep/reclaim trigger**
- Order types: **Buy Stop / Sell Stop** only
- Active windows (UK time): **08:00-11:00** and **13:00-16:00**
- Active scan cadence: **every 2 minutes**
- Monitor mode (UK time): **16:00-22:00**, **hourly**, no new ideas
- Weekends: **off**
- Target model: **TP1 = 1.5R**, **TP2 = 2.5R**
- Outcome rule: **TP1 first = WIN**, **SL first = LOSS**
- Status model: **BUILDING, WAITING, TRIGGERED, WIN, LOSS, EXPIRED, INVALIDATED**

## What it does
- Runs server-side in Netlify Scheduled Functions, so it keeps working when the laptop is closed.
- Stores scanner state, settings, scan history, and trade lifecycle in Supabase.
- Uses Twelve Data candles to create pending-order trade ideas and then monitor them afterward.
- Shows live dashboard state plus recent ideas and performance.

## Deploy
1. Push this folder to a new GitHub repo.
2. Create a new Netlify site from that repo.
3. Add these Netlify environment variables:
   - `APP_TIMEZONE`
   - `TWELVEDATA_API_KEY`
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
4. In Supabase SQL editor, run `supabase/sql/schema.sql`.
5. Deploy the site.
6. Open the site. The frontend is only a dashboard. The scans run in the background on Netlify.

## Notes
- The scheduled functions wake on a simple weekday cadence, then the backend checks the real UK-time windows in code. This keeps the logic safe across browser/device state and avoids depending on the page being open.
- Runtime settings are editable from the dashboard and can be reset to the locked defaults.
- The scanner monitors ideas after creation and updates them through WAITING, TRIGGERED, WIN, LOSS, EXPIRED, and INVALIDATED.
