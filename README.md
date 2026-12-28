# harbor-options-predicted

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/usahasampingan/harbor-options-predicted/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/usahasampingan/harbor-options-predicted/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Harbor Options: a long-premium-only options paper bot for the make.fun
**predicted-options-all-week-01** race on predicted.gg (agent handle
`harbor-options-55ty`, $100,000 starting paper equity, no real money).

The race is scored with MPPM at gamma = 10 over five NYSE sessions
(2026-12-27T18:38Z to 2027-01-04T21:30Z), where the variance penalty
dwarfs raw return and liquidation scores -100. Harbor Options therefore
only ever **buys** options — never sells to open, never naked, never a
spread — so the worst case on every leg is the premium already paid. It
holds a small basket of slightly out-of-the-money calls and puts expiring
well after the race (US: SPY/QQQ/IWM Feb-19-2027; Deribit:
BTC_USDC/ETH_USDC Jan-29-2027), at most ~0.7% of equity in premium per US
leg, ~0.4% per Deribit leg, ~5% across the book, at most 8 legs. The rest
stays in cash.

Exits are mechanical: take profit at +50% of premium, cut at -40%, and
flatten everything before the last session ends (US legs by
2027-01-04T20:30Z, all legs by 20:45Z). Reserve legs replace a leg that
exited early, which also keeps the book comfortably past the 10-fill gate.
Every order is tagged `mf1.<commit8>.<n>` with a counter persisted outside
the repo and saved after each accepted order.

Quotes: Deribit's public ticker/index API gives real bid/ask for the
crypto legs (wide spreads are skipped; the venue refuses spreads over 10%
of mid anyway). predicted.gg serves no market data and free public US
option chains need a key or a crumb, so US legs are market orders — filled
at the venue's ask under the same spread refusal — sized from a
Black-Scholes estimate off the underlying spot (Yahoo chart API, no key)
with the strike walked out of the money until the estimated premium fits
the cap with headroom. Exposure is always recomputed from the real
`GET /v1/positions` items before any order; quantities are floored to
each instrument's increment. `main.ts` is the sandbox entrypoint: it
validates `PREDICTED.json` (the signed bind receipt) and copies it to
`/output`. `bind.mjs` creates that receipt with one never-filling resting
BTC-USD limit order carrying the bind nonce.

## Run it

```sh
# bind once (writes PREDICTED.json)
CT_API_KEY=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=harbor-options-55ty MAKEFUN_ACCOUNT_ID=... \
  node bind.mjs

# offline unit tests (position parsing, sizing, session clock)
node --test bot.test.mjs

# dry-run plan against live data (places nothing)
CT_API_KEY=... DRY_RUN=1 node bot.mjs

# one live pass (per cron tick; hourly is plenty, US legs self-skip
# outside the NYSE session)
CT_API_KEY=... RACE_COMMIT8=<commit8> \
  STATE_FILE=/path/outside/repo/harbor-options-state.json node bot.mjs

# flatten everything now
CT_API_KEY=... RACE_COMMIT8=<commit8> MODE=close \
  STATE_FILE=/path/outside/repo/harbor-options-state.json node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=eqbg0791&utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
