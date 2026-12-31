# APEX NSE paper terminal

APEX reads exchange observations, ranks option contracts and records paper trades in Google Sheets. It has no order routing. All session times use India Standard Time.

## Reading the workbook

| Tab | What to check |
| --- | --- |
| TERMINAL | Check exchange time and market status first. Row 4 shows the paper engine's decision or the last saved session. A directional score alone does not create an entry. |
| PERFORMANCE | Compare the gross closed result with drawdown and the result excluding the best day. The right-hand table supplies distinct exchange observations to the chart. |
| OPTION_CHAIN | Inspect the bid, ask, implied volatility, Greeks and open interest around the selected strike. |
| BUYER_RADAR | Review rankings and the 21-strike gamma estimate. Red indicates negative exposure, green positive and gold the at-the-money strike. The sign remains visible on the label. |
| FLOW_TAPE | The current session's original observations include legacy repeats. The displayed timeline skips invalid, repeated and out-of-order timestamps per symbol. |
| PAPER_TRADES | The journal shows the ask at entry, bid or last mark, exit reason and gross rupee result. |
| DAILY_LEARN | The archive retains daily totals across sessions. Historical text describes earlier decisions and can reflect older versions. |
| CONFIG | Keep the bridge and workflow credentials private. Confirm the symbol, expiry, lot size, spread, delta limits and paper settings before a session. |

## Reading exchange time and straddles

The polling interval is a request schedule. NSE can publish repeated or irregular snapshots. The terminal reports the real interval between distinct quotes and the age of the quote at sync. The sidebar also shows the age at its latest check. The feeder requests the primary chain after secondary scans. A later exchange tick is required for another observation.

The [NSE derivatives schedule, Q13](https://nsearchives.nseindia.com/web/mediaattachment/2026-11/FAQs_for_CM_and_FO_FOR_CAS_2.0_20261109152618.pdf#page=5) runs from 09:15 to 15:45 IST. Expiring index contracts stop at 15:30. The longer data window does not extend paper entry times. The chart opening range covers 09:15 inclusive to 09:30 exclusive.

Both feeders preserve the full selected expiry. The bridge checks unique strikes, contract identity and both open interest and volume totals before scoring. Each quoted leg must agree with the chain spot and its option side when NSE provides those fields. Two requests can carry the same second and different spot readings. Each accepted observation retains its own spot and premiums. For NIFTY, the feeder also retains the low and high of the NSE NIFTY 50 index prints at the chain second. New paper entries require that the entire observed range selects the same unambiguous ATM strike. Missing prints, a midpoint tie or a disagreement resets entry confirmation. The terminal still records the original chain spot and both premiums, and open positions retain their normal exit logic. The visible ladder stays centered on ATM. The option chain anchors intraday inputs. A secondary observation must be from the same session, at most 180 seconds old and no later than the primary tick. A minute-only stamp is eligible after its final second. Contract OI spurts and the underlying OI aggregate have separate clocks. Spurt counts use the selected symbol and expiry. A missing mapped future or an unconfirmed F&O session blocks new paper entries. The state records the accepted source clocks and totals in inputAudit. Prior-session institutional reports cannot supply a current-session signal. Daily volatility and position limits keep their own publication dates.

The Python feeder requests a fresh option chain on each poll. If the first response fails validation or its quote is at least 25 seconds old, the feeder checks the other NSE host once. It keeps the newest complete, validated response and keeps the first receipt on a tie. It records both available publication times and never combines prices across responses. Before calculation, it captures the NSE timestamp, spot, contract, both ATM premiums, total and receipt time. Apps Script checks these against the submitted chain before accepting a tick. The header separates age on receipt from age at sync. NSE publication time and network latency still affect both ages. The sync time precedes the final sheet render. The live verifier compares the original observation with the same recorded cycle and prints the elapsed times. A separate NSE fetch tests connectivity and can have a different timestamp.

- FLOW_TAPE columns E and J hold the spot and the spot-ATM call plus put last prices. T and U show the changes since the preceding comparable tick. X and Y show the exchange gap and sync age in seconds. A blank change means there is no comparable reference.
- The first update of a legacy session preserves the old forward-based changes in Z and recalculates U from the recorded J values at their stored precision. The previous day’s archive and trade journal remain independent.
- A roll label means the ATM strike changed. Strategy comparisons use the same strike at both timestamps and omit a premium comparison if either leg is missing. The five- and fifteen-minute lookbacks select actual observations by exchange time. The velocity component reduces the weight of moves spanning more than 30 seconds. This creates no extra observations.
- Run `python verify_live.py` to reconcile the latest ATM legs, changes and intervals. To replay recorded data offline, pipe a JSON array of genuine NSE feeder bundles for one session to `node checks/ticks.js`. Keep data and credentials out of version control.

## From quote to paper entry

- The bridge checks instrument, expiry, timestamp order and freshness. The normal age limit is three minutes. The closing window allows five. A poll can produce no new observation.
- The six score weights are 25% covering, 20% momentum, 15% order book and volume, 15% gamma and walls, 15% volatility and time decay, and 10% breadth and related context. Weak momentum can cap the directional score. The scores are heuristic, with no probability calibration.
- Participant positions, institutional cash, participant volume and block data each need a matching session date to affect the score. A ban or unresolved choppy market can suppress a directional signal. A breakout must clear the wall for the chosen direction.
- New paper positions require fresh quotes, a confirmed open market, 09:16 through 15:19 and more than 18 minutes to expiry. Normal eligibility uses the configured score and a gap of 14. High positive gamma above 18,000 raises the base by five and requires a gap of 18. Tight conditions require at least 84 and a gap of 18. Up to five archived sessions from 30 December 2026 onward can add up to three points and tighten the delta cap.
- From 14:35, at least 85 points, a breakout and directional five-minute open-interest confirmation are required. Liquidity, cooldown, trend, exhaustion and contract checks still apply.
- New paper entries require two consecutive qualifying exchange ticks for the same symbol, expiry, side and strike, at most 75 seconds apart. Each must be at most 30 seconds old when checked. The second bid must exceed the first ask, with higher traded volume, a rising premium and an underlying move in the same direction. A high score or wall break cannot skip confirmation. A delayed quote may still update the tape and manage an open paper position.
- NIFTY needs agreement from the one- and five-minute index moves and unambiguous ATM confirmation at each chain second. The two index ranges must move past each other in the direction of the trade. A separate index reading within 10 seconds of the decision can veto an entry if the market has reversed. It cannot add points or change the option timestamp. Missing evidence or a failed check leaves the terminal waiting. These filters can skip valid trades and cannot guarantee a profit.
- The engine marks one paper lot at the bid. It checks trailing protection, reversals, stalled moves, time and loss limits on updates. Quotes can gap between observations. A last-mark close uses a saved bid and is labelled in the journal.

## Interpreting history

Each session date contributes once. A journal with at least as many closed trades as the archive supersedes that day's archived total. Open positions stay outside the performance table. Drawdown is the largest fall from a prior session-close high, starting at zero. Best-day share divides the best session by positive total gross P&L and can exceed 100%. Fees, taxes, market impact and actual fills are outside the calculation. Historical results span releases and cannot validate new rules.

## Deploy and verify

1. Save `Code.gs` and `Sidebar.html` in the spreadsheet-bound Apps Script project. For a release, update `BUILD_ID`, create a version on the existing web app deployment and keep its URL. A GitHub push alone does not update Apps Script.
2. For an existing terminal, use **APEX Option Buyer → Refresh Charts & Column Layout (Keep Data)** outside market hours. Leave the journal and tape intact. The action checks source values before and after rebuilding the derived view. Avoid initialization and reset actions on a populated workbook.
3. Configure the ignored `bridge_config.json` locally using the example file. With Python, the feeder dependencies and Node.js installed, run `python verify_live.py`. It checks the deployed revision, chart sources, sheet totals and a real NSE snapshot. It does not submit the snapshot or create a trade. The GitHub Actions `smoke_test` mode checks exchange access separately.
4. During the next open session confirm the exchange timestamp advances, the status strip explains eligibility, and distinct tick counts track new observations. If the feed stalls, inspect the feeder run and Apps Script executions. Keep the original session records for reconciliation.
