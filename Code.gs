/**
 * ============================================================================
 * APEX NSE LIVE OPTION BUYER TERMINAL (NSE v3 + CHROME DEBUGGING CDP ENGINE)
 * ============================================================================
 * Architecture:
 *   1. Receives live 30-second snapshots from Chrome Debugging CDP Bridge via
 *      Web App doPost(e), OR fetches directly via UrlFetchApp / Sidebar loop.
 *   2. Computes exact Black-Scholes-Merton Greeks (Delta, Gamma, Theta, Vega),
 *      Gamma/Theta Efficiency, Dealer Net GEX, Gamma Flip, Max Pain, tick/5m/15m
 *      velocities, Short-Covering Squeezes, Orderbook Imbalance, and 6-Pillar
 *      Composite Option Buyer Conviction Scores (CE vs PE).
 *   3. Sheet views, paper journal, session archive, performance report and sidebar.
 * ============================================================================
 */

const SHEET_NAMES = {
  TERMINAL: 'TERMINAL',
  CHAIN: 'OPTION_CHAIN',
  RADAR: 'BUYER_RADAR',
  TAPE: 'FLOW_TAPE',
  PAPER: 'PAPER_TRADES',
  LEARN: 'DAILY_LEARN',
  PERF: 'PERFORMANCE',
  CONFIG: 'CONFIG',
};

const PROP_KEYS = {
  TOKEN: 'APEX_BRIDGE_TOKEN',
  WEBAPP_URL: 'APEX_WEBAPP_URL',
  CYCLE: 'APEX_CYCLE_COUNT',
  LAST_STATE: 'APEX_LAST_UI_STATE',
  PAPER_OPEN: 'APEX_PAPER_OPEN_POS',
  FUT_BASE_OI: 'APEX_FUT_BASE_OI',
  EXPIRIES: 'APEX_AVAILABLE_EXPIRIES',
  LAST_WALLS: 'APEX_LAST_OI_WALLS',
  SIGNAL_STREAK: 'APEX_SIGNAL_STREAK',
  HOLIDAYS_MAP: 'APEX_FO_HOLIDAYS_MAP',
  GH_PAT: 'APEX_GH_PAT',
  GH_REPO: 'APEX_GH_REPO',
  GH_WAKE_MS: 'APEX_GH_WAKE_MS',
  LAYOUT_VER: 'APEX_LAYOUT_VER',
  LAST_EXIT: 'APEX_PAPER_LAST_EXIT',
  LAST_CHOP_MS: 'APEX_LAST_CHOP_MS',
  ACTIVE_SESSION_DAY: 'APEX_ACTIVE_SESSION_DAY',
  DAY_OPEN_SPOT: 'APEX_DAY_OPEN_SPOT',
  ADAPTIVE_PARAMS: 'APEX_ADAPTIVE_PARAMS',
  MIDDAY_HANDOFF_DAY: 'APEX_MIDDAY_HANDOFF_DAY',
};

const CACHE_KEY_HISTORY = 'APEX_SNAP_HISTORY_V1';
// Allow a full session at the minimum 10 s interval, including the closing tick.
const MAX_TAPE_ROWS = 2400;
const CHAIN_WINDOW_HALF = 20; // ATM +- 20 strikes => 41 rows max
const BUILD_ID = '2026.12.31-r7';
const MAX_ENTRY_AGE_MS = 30000;
const MAX_INDEX_AGE_MS = 10000;
const MAX_CONFIRMATION_GAP_MS = 75000;
const TERMINAL_COL_WIDTHS = [161, 107, 79, 75, 92, 90, 78, 122, 88, 94, 97, 101, 81, 138];
const PAPER_TITLE = 'APEX   /   PAPER JOURNAL     •     Entry at ask, exit at bid     •     Trailing, reversal, time and loss limits     •     Before costs';
const PERF_TITLE = 'APEX   /   PAPER PERFORMANCE';
const GEX_COLORS = ['#f05252', '#10b981', '#fbbf24'];
const GEX_KEY = 'Negative  /  red     •     Positive  /  green     •     ATM  /  gold     •     Signed values in BUYER_RADAR';
const RADAR_COL_WIDTHS = [165, 82, 88, 86, 88, 86, 86, 98, 88, 90, 168, 240];

const DEFAULT_LOT_SIZES = {
  NIFTY: 65,
  BANKNIFTY: 30,
  FINNIFTY: 60,
  MIDCPNIFTY: 120,
  NIFTYNXT50: 25,
  NIFTYFPI: 1100,
};

const FUT_INDEX_MAP = {
  NIFTY: 'nse50_fut',
  BANKNIFTY: 'nifty_bank_fut',
  FINNIFTY: 'finnifty_fut',
  MIDCPNIFTY: 'niftymidcap_fut',
  NIFTYNXT50: 'niftynxt50_fut',
};

const INDEX_SYMBOLS = new Set([
  'NIFTY',
  'BANKNIFTY',
  'FINNIFTY',
  'MIDCPNIFTY',
  'NIFTYNXT50',
  'NIFTYFPI',
]);

// Official NSE FO Trading Holidays (2026) synced from /api/holiday-master?type=trading
const NSE_FO_HOLIDAYS = {
  '2026-01-15': 'Municipal Corporation Election - Maharashtra',
  '2026-01-26': 'Republic Day',
  '2026-02-15': 'Mahashivratri',
  '2026-03-03': 'Holi',
  '2026-03-21': 'Id-Ul-Fitr (Ramadan Eid)',
  '2026-03-26': 'Shri Ram Navami',
  '2026-03-31': 'Shri Mahavir Jayanti',
  '2026-04-03': 'Good Friday',
  '2026-04-14': 'Dr. Baba Saheb Ambedkar Jayanti',
  '2026-05-01': 'Maharashtra Day',
  '2026-05-28': 'Bakri Id',
  '2026-06-26': 'Muharram',
  '2026-08-15': 'Independence Day',
  '2026-09-14': 'Ganesh Chaturthi',
  '2026-10-02': 'Mahatma Gandhi Jayanti',
  '2026-10-20': 'Dussehra',
  '2026-11-08': 'Diwali Laxmi Pujan*',
  '2026-11-10': 'Diwali-Balipratipada',
  '2026-11-24': 'Prakash Gurpurb Sri Guru Nanak Dev',
  '2026-12-25': 'Christmas',
};

/* ========================================================================== */
/* 1. MENU, INITIALIZATION & SETUP                                            */
/* ========================================================================== */

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('⚡ APEX Option Buyer')
    .addItem('🎛️ Open Live Terminal Sidebar', 'showTerminalSidebar')
    .addItem('🔄 Refresh Now (Direct GAS Fetch)', 'runManualRefresh')
    .addSeparator()
    .addItem('⏱️ Enable 1-Min Background Trigger', 'enableBackgroundTrigger')
    .addItem('🛑 Disable Background Trigger', 'disableBackgroundTrigger')
    .addItem('☁️ Setup GitHub Cloud Auto-Wake', 'configureCloudAutoWakeDialog')
    .addSeparator()
    .addItem('🔑 Show Feeder Bridge Config', 'showBridgeInfoDialog')
    .addItem('🎨 Refresh Charts & Column Layout (Keep Data)', 'upgradeTerminalVisuals')
    .addItem('🧠 Archive Session to DAILY_LEARN Now', 'archiveCurrentDayLearning')
    .addItem('🧹 Clear Old Paper Trades (Start Fresh)', 'resetPaperJournal')
    .addItem('🌅 Start Fresh Day Session (Reset All Tabs)', 'resetFullDaySession')
    .addItem('♻️ Initialize / Rebuild All Sheets', 'initializeTerminal')
    .addToUi();
}

function configureGitHubAutoWake(pat, repoSlug) {
  const props = PropertiesService.getScriptProperties();
  const cleanPat = String(pat || '').trim();
  if (cleanPat) {
    props.setProperty(PROP_KEYS.GH_PAT, cleanPat);
  }
  const cleanRepo = String(repoSlug || 'avinashdet-debug/apex-option-buyer-terminal').trim();
  if (cleanRepo) {
    props.setProperty(PROP_KEYS.GH_REPO, cleanRepo);
  }
  props.deleteProperty(PROP_KEYS.GH_WAKE_MS);
  enableBackgroundTrigger(true);
  return { ok: true, hasPat: Boolean(props.getProperty(PROP_KEYS.GH_PAT)), repo: cleanRepo };
}

function configureCloudAutoWakeDialog() {
  const ui = SpreadsheetApp.getUi();
  const props = PropertiesService.getScriptProperties();
  const currRepo = props.getProperty(PROP_KEYS.GH_REPO) || 'avinashdet-debug/apex-option-buyer-terminal';
  const resp = ui.prompt(
    'Setup GitHub Cloud Auto-Wake',
    'Enter GitHub Classic PAT (with repo + workflow scopes) to let Google Apps Script auto-start the GitHub Actions live feeder every market morning at 09:05 IST (repo: ' + currRepo + '):',
    ui.ButtonSet.OK_CANCEL
  );
  if (resp.getSelectedButton() !== ui.Button.OK) return;
  const pat = String(resp.getResponseText() || '').trim();
  if (!pat) {
    ui.alert('No token entered. Existing settings unchanged.');
    return;
  }
  configureGitHubAutoWake(pat, currRepo);
  ui.alert('GitHub Cloud Auto-Wake configured and 1-Minute Trigger enabled!');
}

function resetPaperJournal() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  const paperSh = ss.getSheetByName(SHEET_NAMES.PAPER);
  if (paperSh) {
    const lastRow = paperSh.getLastRow();
    if (lastRow >= 4) {
      paperSh.getRange(4, 1, lastRow - 3, 14).clearContent().setBackground(null);
    }
    recomputePaperHeader_(paperSh, null);
  }
  [PROP_KEYS.PAPER_OPEN, PROP_KEYS.LAST_EXIT, PROP_KEYS.SIGNAL_STREAK, PROP_KEYS.LAST_CHOP_MS].forEach((k) => {
    props.deleteProperty(k);
  });
  try {
    const rawLast = props.getProperty(PROP_KEYS.LAST_STATE);
    if (rawLast) {
      const parsedLast = JSON.parse(rawLast);
      parsedLast.paper = { status: 'FLAT', contract: '--', entryAsk: 0, currBid: 0, mtmRs: 0 };
      props.setProperty(PROP_KEYS.LAST_STATE, JSON.stringify(parsedLast));
    }
  } catch (e) {}
  SpreadsheetApp.flush();
  refreshPerformance_(ss);
  return { ok: true, cleared: true };
}

function ensureDailyLearnSheet_(ss) {
  let sh = ss.getSheetByName(SHEET_NAMES.LEARN);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAMES.LEARN, ss.getSheets().length);
    buildDailyLearnSheet_(sh);
  }
  return sh;
}

function buildDailyLearnSheet_(sh) {
  sh.clear();
  sh.setTabColor('#7c3aed');
  sh.getRange('A1:N1')
    .merge()
    .setValue('🧠 DAILY SELF-LEARNING & POST-MORTEM STRATEGY ENGINE (AUTO-ARCHIVED BEFORE RESET)')
    .setBackground('#0f172a')
    .setFontColor('#f8fafc')
    .setFontWeight('bold')
    .setFontSize(11);
  const headers = [
    'Session Date', 'Symbol', 'Cycles', 'Spot Open', 'Spot High', 'Spot Low', 'Spot Close',
    'Range (Pts)', 'Trades', 'Wins', 'Win Rate%', 'Gross P&L', 'Trade / Loss Attribution',
    'Auto-Learning Insight & Next-Day Calibration',
  ];
  sh.getRange(2, 1, 1, headers.length)
    .setValues([headers])
    .setBackground('#1e293b')
    .setFontColor('#e2e8f0')
    .setFontWeight('bold')
    .setFontSize(9)
    .setWrap(true)
    .setHorizontalAlignment('center');
  sh.setFrozenRows(2);
  [105, 82, 70, 88, 88, 88, 88, 88, 68, 68, 82, 95, 290, 340].forEach((w, idx) => sh.setColumnWidth(idx + 1, w));
}

function getAdaptiveParams_(props) {
  const defaults = { scoreBoost: 0, deltaCap: 0.68, note: 'Baseline calibrated', sessions: 0, trailingWrPct: 0 };
  try {
    const raw = props && props.getProperty(PROP_KEYS.ADAPTIVE_PARAMS);
    if (!raw) return defaults;
    const p = JSON.parse(raw);
    if (p.since !== '2026-12-30') return defaults;
    return {
      scoreBoost: clamp_(Math.round(Number(p.scoreBoost) || 0), 0, 4),
      deltaCap: clamp_(Number(p.deltaCap) || 0.68, 0.62, 0.70),
      note: String(p.note || defaults.note),
      sessions: Number(p.sessions) || 0,
      trailingWrPct: Number(p.trailingWrPct) || 0,
    };
  } catch (e) {
    return defaults;
  }
}

function archiveAndLearnDaySession_(ss, props) {
  const tapeSh = ss.getSheetByName(SHEET_NAMES.TAPE);
  const paperSh = ss.getSheetByName(SHEET_NAMES.PAPER);
  const tapeLast = tapeSh ? tapeSh.getLastRow() : 0;
  const paperLast = paperSh ? paperSh.getLastRow() : 0;
  if (tapeLast < 3 && paperLast < 4) return { ok: false, skipped: 'No session data to archive' };

  let sym = 'NIFTY';
  let spotOpen = 0, spotHigh = 0, spotLow = Infinity, spotClose = 0, cycles = 0, chopCount = 0;
  let sessionDate = (props && props.getProperty(PROP_KEYS.ACTIVE_SESSION_DAY)) || Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');

  if (tapeLast >= 3) {
    const tRows = distinctTicks_(tapeSh.getRange(3, 1, tapeLast - 2, 23).getValues());
    tRows.forEach((r) => {
      const sp = Number(r[4]) || 0;
      if (sp <= 0) return;
      cycles++;
      if (!spotOpen) {
        spotOpen = sp;
        sym = String(r[3] || sym).toUpperCase();
        sessionDate = sessionDate_(r[2]) || sessionDate;
      }
      spotHigh = Math.max(spotHigh, sp);
      spotLow = Math.min(spotLow, sp);
      spotClose = sp;
      if (String(r[22] || '').indexOf('CHOPPY') >= 0) chopCount++;
    });
  }
  if (!spotOpen && paperLast < 4) return { ok: false, skipped: 'No valid ticks to archive' };
  if (spotLow === Infinity) spotLow = spotOpen;

  let trades = 0, wins = 0, netPnl = 0;
  let counterTrendLosses = 0, lateDayLosses = 0, stallLosses = 0, invalidatedLosses = 0;
  const tagParts = [];
  if (paperLast >= 4) {
    const pRows = paperSh.getRange(4, 1, paperLast - 3, 14).getValues();
    pRows.forEach((r) => {
      const st = String(r[11] || '');
      if (st.indexOf('CLOSED') < 0) return;
      trades++;
      const tid = String(r[0] || '');
      const side = String(r[3] || '');
      const entryT = String(r[1] || '').replace(/^'/, '');
      const rsn = String(r[12] || '');
      if (!Number.isFinite(r[13])) throw Error('Missing closed P&L for ' + tid + '. Session preserved.');
      const pnl = Math.round(r[13]);
      netPnl += pnl;
      if (pnl > 0) {
        wins++;
        tagParts.push(tid + ':' + side + '(+' + pnl + ')');
      } else {
        tagParts.push(tid + ':' + side + '(' + pnl + ')');
        if (rsn.indexOf('STALLED') >= 0) stallLosses++;
        if (rsn.indexOf('INVALIDATED') >= 0) invalidatedLosses++;
        const hhmm = Number(entryT.slice(0, 5).replace(':', '')) || 0;
        if (hhmm >= 1435) lateDayLosses++;
        if (spotClose > spotOpen && side === 'PE') counterTrendLosses++;
        else if (spotClose < spotOpen && side === 'CE') counterTrendLosses++;
      }
    });
  }

  const learnSh = ensureDailyLearnSheet_(ss);
  const wrPct = trades > 0 ? Number(((wins / trades) * 100).toFixed(1)) : 0;
  const chopPct = cycles > 0 ? Math.round((chopCount / cycles) * 100) : 0;
  const insights = [];
  if (counterTrendLosses) insights.push(counterTrendLosses + ' losses against the closing direction');
  if (lateDayLosses) insights.push(lateDayLosses + ' losses after 14:35');
  if (stallLosses) insights.push(stallLosses + ' stalled exits');
  if (invalidatedLosses) insights.push(invalidatedLosses + ' invalidated setups');
  insights.push((trades ? 'Closed trades ' + trades : 'No closed trades') + ' · ' + chopPct + '% chop labels');

  const rowVals = [
    "'" + sessionDate,
    sym,
    cycles,
    Number(spotOpen.toFixed(1)),
    Number(spotHigh.toFixed(1)),
    Number(spotLow.toFixed(1)),
    Number(spotClose.toFixed(1)),
    Number(Math.max(0, spotHigh - spotLow).toFixed(1)),
    trades,
    wins,
    wrPct + '%',
    Math.round(netPnl),
    tagParts.join(' | ') || 'FLAT (No closed trades)',
    insights.join('; '),
  ];

  let targetRow = Math.max(3, learnSh.getLastRow() + 1);
  if (learnSh.getLastRow() >= 3) {
    const existingDates = learnSh.getRange(3, 1, learnSh.getLastRow() - 2, 1).getDisplayValues();
    for (let i = 0; i < existingDates.length; i++) {
      if (String(existingDates[i][0]).replace(/^'/, '').trim() === sessionDate) {
        targetRow = 3 + i;
        break;
      }
    }
  }
  learnSh.getRange(targetRow, 1, 1, rowVals.length).setValues([rowVals]).setWrap(true).setFontSize(9).setVerticalAlignment('middle');
  learnSh.getRange(targetRow, 12).setBackground(netPnl > 0 ? '#dcfce7' : netPnl < 0 ? '#fee2e2' : '#f8fafc').setFontWeight('bold');

  // Recompute rolling 5-day bounded self-calibration parameters
  if (props) {
    const allRows = learnSh.getLastRow() >= 3 ? learnSh.getRange(3, 1, learnSh.getLastRow() - 2, 14).getValues() : [];
    const recent = allRows.filter(r => sessionDate_(r[0]) >= '2026-12-30').slice(-5);
    let rTrades = 0, rWins = 0, rLossDays = 0, rNetPnl = 0;
    recent.forEach((rr) => {
      rTrades += Number(rr[8]) || 0;
      rWins += Number(rr[9]) || 0;
      const dPnl = Number(rr[11]) || 0;
      rNetPnl += dPnl;
      if (dPnl < 0) rLossDays++;
    });
    const trailWr = rTrades > 0 ? Math.round((rWins / rTrades) * 100) : 50;
    // Only tighten selectivity during negative net expectancy / multi-day drawdown (never punish profitable trend days!)
    const scoreBoost = (rNetPnl < 0 && rTrades >= 3 && trailWr < 45) ? 3 : (rLossDays >= 2 ? 2 : 0);
    const deltaCap = (rNetPnl < 0 && trailWr < 45 && rTrades >= 3) ? 0.64 : 0.68;
    props.setProperty(PROP_KEYS.ADAPTIVE_PARAMS, JSON.stringify({
      scoreBoost: scoreBoost,
      deltaCap: deltaCap,
      sessions: recent.length, since:'2026-12-30',
      trailingWrPct: trailWr,
      trailingNetPnl: Math.round(rNetPnl),
      note: 'Trail ' + recent.length + 'd WR=' + trailWr + '% Net=Rs ' + Math.round(rNetPnl) + ' -> Boost+' + scoreBoost + ', dCap=' + deltaCap,
    }));
  }
  return { ok: true, sessionDate: sessionDate, trades: trades, netPnl: Math.round(netPnl) };
}

function archiveCurrentDayLearning() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const res = archiveAndLearnDaySession_(ss, PropertiesService.getScriptProperties());
    if (res.ok) refreshPerformance_(ss);
    SpreadsheetApp.flush();
    return res;
  } finally {
    lock.releaseLock();
  }
}

function startFreshDaySession_(targetYmd) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  const tapeSh = ss.getSheetByName(SHEET_NAMES.TAPE);
  const paperSh = ss.getSheetByName(SHEET_NAMES.PAPER);
  // A lost closing push must not silently discard the last open paper position.
  const open = JSON.parse(props.getProperty(PROP_KEYS.PAPER_OPEN) || 'null');
  if (open) {
    if (!paperSh || !(open.rowIdx >= 4) || paperSh.getRange(open.rowIdx, 1).getValue() !== open.tradeId) {
      throw new Error('Open paper position does not match the journal. Session preserved.');
    }
    if (!(open.lastBid > 0)) throw new Error('No verified closing mark. Session preserved.');
    const mark = open.lastBid;
    updatePaperRow_(paperSh, open.rowIdx, mark, open.peakBid || mark, open.ratchetSl || 0,
      open.entryScore || 0, 'CLOSED', 'SESSION RESET (LAST MARK)', (mark - open.entryAsk) * open.lotSize);
  }
  // Let write failures abort rollover. The next trigger can retry the date-keyed archive.
  const archived = archiveAndLearnDaySession_(ss, props);
  if (!archived.ok && (open || (tapeSh && tapeSh.getLastRow() >= 3) || (paperSh && paperSh.getLastRow() >= 4))) {
    throw new Error('Session preserved. ' + archived.skipped);
  }
  SpreadsheetApp.flush();
  if (tapeSh) {
    const lastR = tapeSh.getLastRow();
    if (lastR >= 3) {
      tapeSh.getRange(3, 1, lastR - 2, tapeSh.getMaxColumns() >= 26 && tapeSh.getRange('X2').getValue() === TICK_HEADERS[0] ? 26 : 23).clearContent().setBackground(null);
    }
  }
  if (paperSh) {
    const lastR = paperSh.getLastRow();
    if (lastR >= 4) {
      paperSh.getRange(4, 1, lastR - 3, 14).clearContent().setBackground(null);
    }
    recomputePaperHeader_(paperSh, null);
  }
  const termSh = ss.getSheetByName(SHEET_NAMES.TERMINAL);
  if (termSh) {
    setStatusLine_(termSh, 'PAPER   /   Waiting for the first verified exchange quote', false);
    termSh.getRange('B2').setValue('READY');
    ['D2', 'F2', 'H2', 'J2', 'N2'].forEach((cell) => termSh.getRange(cell).clearContent());
    termSh.getRange('L2').setValue('#0');
    termSh.getRange('A3:E3').setValue('⏳ WAITING FOR 09:15 IST OPEN').setBackground('#1e293b').setFontColor('#fde047');
    termSh.getRange('F3:N3').setWrap(true).setValue('Fresh session ready — feeder auto-wakes before 09:15 IST market open.');
    termSh.getRange('A6:G10').setValues([
      ['Spot LTP (Chg%)', '--', 'Futures LTP', '--', 'Basis (Fut-Spot)', '--', '--'],
      ['India VIX (Chg%)', '--', 'Futures OI', '--', 'Fut Volume', '--', '--'],
      ['ATM Strike', '--', 'ATM Straddle', '--', 'Implied Move', '--', '--'],
      ['Synthetic Spot', '--', 'PCR (Total OI)', '--', 'PCR (ChgOI)', '--', '--'],
      ['Market Breadth', '--', 'GIFT Nifty', '--', 'Lot Size / Mins', '--', '--'],
    ]);
    termSh.getRange('I6:N10').setValues([
      ['CE Conviction', '', 'PE Conviction', '', 'Bias Edge', ''],
      ['Dealer Net GEX', '--', 'Gamma Regime', '--', 'Gamma Flip', '--'],
      ['Call Wall (OI)', '--', 'Put Wall (OI)', '--', 'Max Pain', '--'],
      ['Call Wall (+ChgOI)', '--', 'Put Wall (+ChgOI)', '--', 'Wall Runway', '--'],
      ['Paper Pos', 'FLAT', 'Paper Entry/Bid', '0 / 0', 'Paper MTM', 'Rs 0'],
    ]);
    const resetPillars = [
      ['1. Short-Covering & Squeeze Fuel', '25%', '', '', '', '', 'Waiting for live 09:15 IST snapshot'],
      ['2. Spot & futures momentum', '20%', '', '', '', '', '--'],
      ['3. Orderbook Imbalance & Vol Burst', '15%', '', '', '', '', '--'],
      ['4. Dealer GEX & OI Wall Clearance', '15%', '', '', '', '', '--'],
      ['5. IV Skew & Gamma/Theta Efficiency', '15%', '', '', '', '', '--'],
      ['6. Market Breadth & Multi-Index Cue', '10%', '', '', '', '', '--'],
    ];
    termSh.getRange('A14:G19').setValues(resetPillars);
    const emptyPicks = [];
    for (let i = 0; i < 6; i++) {
      emptyPicks.push([i < 3 ? 'CE' : 'PE', '#' + ((i % 3) + 1), ...Array(12).fill('')]);
    }
    termSh.getRange('A23:N28').setValues(emptyPicks);
    termSh.getRange('A29:N29').setValue('💼 PAPER ENGINE: FLAT | Contract: -- | Entry: 0 | Bid: 0 | Live MTM: Rs 0');
    const r30 = termSh.getRange('A30:N30');
    if (!termSh.getRange('A30').isPartOfMerge()) r30.merge();
    r30.setWrap(true).setVerticalAlignment('middle').setValue('🔎 LIVE TICK DECODER | Fresh session ready — waiting for 09:15 IST open...\n🧠 DEEP NSE INTEL | D-1 EOD FII/DII baseline & live flows will load on first tick');
    termSh.setRowHeight(30, 72);
  }
  const chainSh = ss.getSheetByName(SHEET_NAMES.CHAIN);
  if (chainSh) {
    const lastR = chainSh.getLastRow();
    if (lastR >= 3) {
      chainSh.getRange(3, 1, lastR - 2, 37).clearContent().setBackground(null);
    }
  }
  const radarSh = ss.getSheetByName(SHEET_NAMES.RADAR);
  if (radarSh) {
    radarSh.getRange(4, 1, 12, 12).clearContent();
    radarSh.getRange(19, 1, 8, 12).clearContent();
    radarSh.getRange(31, 1, 21, 7).clearContent();
    radarSh.getRange('H29').clearContent();
    radarSh.getRange('H31:L51').clearContent();
    renderRadarSectionD_(radarSh, buildDefaultSectionDRows_(), props, true);
  }
  [
    PROP_KEYS.PAPER_OPEN,
    PROP_KEYS.LAST_EXIT,
    PROP_KEYS.SIGNAL_STREAK,
    PROP_KEYS.LAST_CHOP_MS,
    PROP_KEYS.LAST_WALLS,
    PROP_KEYS.FUT_BASE_OI,
    PROP_KEYS.LAST_STATE,
    PROP_KEYS.DAY_OPEN_SPOT,
    PROP_KEYS.EXPIRIES,
    PROP_KEYS.MIDDAY_HANDOFF_DAY,
    'APEX_CLOUD_EOD_DAY',
  ].forEach((k) => props.deleteProperty(k));
  props.setProperty(PROP_KEYS.CYCLE, '0');
  const syms = Object.keys(DEFAULT_LOT_SIZES);
  try {
    const cfg = readConfig_(ss);
    if (cfg && cfg.symbol && syms.indexOf(cfg.symbol) < 0) syms.push(cfg.symbol);
  } catch (e) {}
  try {
    const cache = CacheService.getScriptCache();
    syms.forEach((s) => cache.remove(CACHE_KEY_HISTORY + '_' + s));
  } catch (e) {}
  const sessionYmd = targetYmd ? String(targetYmd) : Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
  props.setProperty(PROP_KEYS.ACTIVE_SESSION_DAY, sessionYmd);
  if (ss.getSheetByName(SHEET_NAMES.PERF)) {
    rebuildTimeline_(ss, []);
    refreshPerformance_(ss);
  }
  SpreadsheetApp.flush();
  return { ok: true, cleared: true, sessionDay: sessionYmd };
}

function resetFullDaySession() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return startFreshDaySession_(Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd'));
  } finally {
    lock.releaseLock();
  }
}

function runManualRefresh() {
  return runDirectGasRefresh(true);
}

function showTerminalSidebar() {
  const html = HtmlService.createHtmlOutputFromFile('Sidebar')
    .setTitle('⚡ APEX Option Buyer Terminal')
    .setWidth(390);
  SpreadsheetApp.getUi().showSidebar(html);
}

function showBridgeInfoDialog() {
  const props = PropertiesService.getScriptProperties();
  const token = ensureToken_();
  const url = props.getProperty(PROP_KEYS.WEBAPP_URL) || getPublishedWebAppUrl_() || '(Deploy as Web App first)';
  const html = HtmlService.createHtmlOutput(
    '<div style="font-family:Inter,Arial,sans-serif;font-size:13px;line-height:1.5;color:#111">' +
      '<h3 style="margin-top:0;color:#0f172a">Chrome Debugging 30s Live Feeder Config</h3>' +
      '<p><b>Web App URL:</b><br><code style="background:#f1f5f9;padding:4px 6px;display:block;word-break:break-all">' +
      escapeHtml_(url) +
      '</code></p>' +
      '<p><b>Secret Token:</b><br><code style="background:#f1f5f9;padding:4px 6px;display:block;word-break:break-all">' +
      escapeHtml_(token) +
      '</code></p>' +
      '<p style="color:#475569;font-size:12px">Run <b>apex_cdp_feeder.py</b> with these values (saved automatically in CONFIG sheet cells B15:B16) while Chrome has <code>https://www.nseindia.in/option-chain</code> open.</p>' +
      '</div>'
  )
    .setWidth(460)
    .setHeight(260);
  SpreadsheetApp.getUi().showModalDialog(html, 'Chrome Debugging Bridge Settings');
}

function getPublishedWebAppUrl_() {
  try {
    return ScriptApp.getService().getUrl() || '';
  } catch (err) {
    return '';
  }
}

function ensureToken_() {
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty(PROP_KEYS.TOKEN);
  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '');
    props.setProperty(PROP_KEYS.TOKEN, token);
  }
  return token;
}

/**
 * Builds or resets all 6 tabs, styling, number formats, headers, and charts.
 */
function initializeTerminal() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  const token = ensureToken_();
  let webAppUrl = getPublishedWebAppUrl_() || props.getProperty(PROP_KEYS.WEBAPP_URL) || '';
  if (!webAppUrl) {
    const existingCfg = ss.getSheetByName(SHEET_NAMES.CONFIG);
    if (existingCfg) {
      const cellUrl = String(existingCfg.getRange('B16').getValue() || '').trim();
      if (cellUrl.indexOf('https://') === 0) webAppUrl = cellUrl;
    }
  }
  if (webAppUrl) {
    props.setProperty(PROP_KEYS.WEBAPP_URL, webAppUrl);
  }
  props.setProperty(PROP_KEYS.CYCLE, '0');
  props.deleteProperty(PROP_KEYS.PAPER_OPEN);
  props.setProperty(PROP_KEYS.ACTIVE_SESSION_DAY, Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd'));

  // Create/clear sheets in clean tab order
  const order = [
    SHEET_NAMES.TERMINAL,
    SHEET_NAMES.CHAIN,
    SHEET_NAMES.RADAR,
    SHEET_NAMES.TAPE,
    SHEET_NAMES.PAPER,
    SHEET_NAMES.LEARN,
    SHEET_NAMES.CONFIG,
  ];

  const sheets = {};
  order.forEach((name, idx) => {
    let sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name, idx);
    }
    sheets[name] = sh;
  });

  // Remove default Sheet1 if empty and not part of terminal
  const defaultSheet = ss.getSheetByName('Sheet1');
  if (defaultSheet && defaultSheet.getLastRow() === 0 && ss.getSheets().length > order.length) {
    ss.deleteSheet(defaultSheet);
  }

  // Reorder tabs cleanly
  order.forEach((name, idx) => {
    ss.setActiveSheet(sheets[name]);
    ss.moveActiveSheet(idx + 1);
  });

  buildConfigSheet_(sheets[SHEET_NAMES.CONFIG], token, webAppUrl);
  if (!sheets[SHEET_NAMES.LEARN].getLastRow()) buildDailyLearnSheet_(sheets[SHEET_NAMES.LEARN]);
  buildTapeSheet_(sheets[SHEET_NAMES.TAPE]);
  buildPaperSheet_(sheets[SHEET_NAMES.PAPER]);
  buildRadarSheet_(sheets[SHEET_NAMES.RADAR]);
  buildChainSheet_(sheets[SHEET_NAMES.CHAIN]);
  buildTerminalSheet_(sheets[SHEET_NAMES.TERMINAL], sheets[SHEET_NAMES.RADAR], sheets[SHEET_NAMES.TAPE]);

  ss.setActiveSheet(sheets[SHEET_NAMES.TERMINAL]);
  SpreadsheetApp.flush();
  return { ok: true, spreadsheetId: ss.getId(), spreadsheetUrl: ss.getUrl(), token: token, webAppUrl: webAppUrl };
}

/* ========================================================================== */
/* 2. SHEET LAYOUT BUILDERS                                                   */
/* ========================================================================== */

function buildConfigSheet_(sh, token, webAppUrl) {
  sh.clear();
  sh.setTabColor('#475569');
  const rows = [
    ['PARAMETER', 'VALUE', 'DESCRIPTION / OPTIONS'],
    ['Symbol', 'NIFTY', 'NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, NIFTYNXT50, or F&O Equity e.g. RELIANCE'],
    ['Asset Type', 'Indices', 'Indices or Equity'],
    ['Expiry Mode', 'AUTO_NEAREST', 'AUTO_NEAREST or exact DD-MMM-YYYY e.g. 08-Dec-2026'],
    ['Multi-Index Scan', 'NIFTY,BANKNIFTY,FINNIFTY,MIDCPNIFTY', 'Comma-separated symbols for BUYER_RADAR cross-market scanner'],
    ['Refresh Interval (sec)', 30, 'Target live cycle seconds (default 30)'],
    ['Strikes Around ATM', 20, 'Half-window around ATM (20 => 41 rows in OPTION_CHAIN)'],
    ['Lot Size Override', 0, '0 = Auto-detect from NSE Futures/symbol table, or enter fixed lot size'],
    ['Risk-Free Rate (%)', 6.5, 'Annualized rate % for Black-Scholes Greeks'],
    ['Conviction Entry Threshold', 75, 'Minimum Buyer Conviction Score (0-100) for auto paper entry'],
    ['Max Spread Allowed (%)', 1.75, 'Max bid-ask spread % allowed for top strike recommendation & paper entry'],
    ['Min |Delta| Filter', 0.25, 'Minimum absolute Delta for top buyer strike picks'],
    ['Max |Delta| Filter', 0.72, 'Maximum absolute Delta for top buyer strike picks'],
    ['Paper Trading Enabled', 'YES', 'YES or NO — automated 1-lot buyer signal journal'],
    ['Bridge Secret Token', token, 'Auto-generated token required by Chrome CDP feeder POST requests'],
    ['Web App URL', webAppUrl || '(Deploy Web App -> copy URL here)', 'Published Apps Script Web App /exec URL'],
    ['NSE Cookie Header (Optional)', '', 'Optional fallback cookie string for direct UrlFetchApp mode'],
    ['Available Expiries (Live)', '--', 'Auto-populated from NSE contract-info'],
    ['Auto Market Schedule', '09:15-15:45 IST (expiring index 15:30)', 'Managed automatically by curl_cffi / Cloud Trigger using NSE Holiday Master'],
    ['Next NSE FO Holiday', '--', 'Auto-synced from /api/holiday-master?type=trading'],
    ['Cloud Relay URL (curl_cffi)', '', 'Optional zero-laptop https://.../bundle URL from apex_curl_cffi_feeder.py --server'],
  ];
  sh.getRange(1, 1, rows.length, 3).setValues(rows);
  sh.getRange('A1:C1')
    .setBackground('#0f172a')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10);
  sh.getRange('A2:A21').setBackground('#f8fafc').setFontWeight('bold').setFontColor('#1e293b');
  sh.getRange('B2:B17').setBackground('#eff6ff').setFontColor('#1d4ed8').setFontWeight('bold');
  sh.getRange('B21').setBackground('#eff6ff').setFontColor('#1d4ed8').setFontWeight('bold');
  sh.getRange('C2:C21').setFontColor('#475569');
  sh.setColumnWidth(1, 220);
  sh.setColumnWidth(2, 340);
  sh.setColumnWidth(3, 470);
  sh.setFrozenRows(1);
}

function readConfig_(ss) {
  const sh = ss.getSheetByName(SHEET_NAMES.CONFIG);
  if (!sh) return defaultConfig_();
  const numRows = Math.min(25, Math.max(18, sh.getLastRow()));
  const vals = sh.getRange(1, 1, numRows, 2).getValues();
  const map = {};
  for (let i = 1; i < vals.length; i++) {
    map[String(vals[i][0]).trim()] = vals[i][1];
  }
  const sym = String(map['Symbol'] || 'NIFTY').trim().toUpperCase();
  const rawType = String(map['Asset Type'] || '').trim();
  const assetType = rawType ? rawType : INDEX_SYMBOLS.has(sym) ? 'Indices' : 'Equity';
  return {
    symbol: sym,
    assetType: assetType,
    expiryMode: map['Expiry Mode'] instanceof Date
      ? Utilities.formatDate(map['Expiry Mode'], 'Asia/Kolkata', 'dd-MMM-yyyy')
      : String(map['Expiry Mode'] || 'AUTO_NEAREST').trim(),
    scanSymbols: String(map['Multi-Index Scan'] || 'NIFTY,BANKNIFTY,FINNIFTY,MIDCPNIFTY')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
    intervalSec: Math.max(10, Number(map['Refresh Interval (sec)']) || 30),
    windowHalf: Math.min(25, Math.max(8, Number(map['Strikes Around ATM']) || CHAIN_WINDOW_HALF)),
    lotSizeOverride: Number(map['Lot Size Override']) || 0,
    riskFreeRate: (Number(map['Risk-Free Rate (%)']) || 6.5) / 100,
    entryThreshold: Number(map['Conviction Entry Threshold']) || 75,
    maxSpreadPct: Number(map['Max Spread Allowed (%)']) || 1.75,
    minDelta: Number(map['Min |Delta| Filter']) || 0.25,
    maxDelta: Number(map['Max |Delta| Filter']) || 0.72,
    paperEnabled: String(map['Paper Trading Enabled'] || 'YES').toUpperCase() === 'YES',
    token: ensureToken_(),
    cookieHeader: String(map['NSE Cookie Header (Optional)'] || '').trim(),
    cloudRelayUrl: String(map['Cloud Relay URL (curl_cffi)'] || '').trim(),
  };
}

function defaultConfig_() {
  return {
    symbol: 'NIFTY',
    assetType: 'Indices',
    expiryMode: 'AUTO_NEAREST',
    scanSymbols: ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY'],
    intervalSec: 30,
    windowHalf: CHAIN_WINDOW_HALF,
    lotSizeOverride: 0,
    riskFreeRate: 0.065,
    entryThreshold: 75,
    maxSpreadPct: 1.75,
    minDelta: 0.25,
    maxDelta: 0.72,
    paperEnabled: true,
    token: ensureToken_(),
    cookieHeader: '',
    cloudRelayUrl: '',
  };
}

function buildTapeSheet_(sh) {
  sh.clear();
  ensureTapeCapacity_(sh);
  sh.setTabColor('#0284c7');
  sh.getRange('A1:W1')
    .merge()
    .setValue('📈 APEX FLOW TAPE   /   Changes since previous NSE observation')
    .setBackground('#0f172a')
    .setFontColor('#f8fafc')
    .setFontWeight('bold')
    .setFontSize(11);
  const headers = [
    'Cycle',
    'IST Time',
    'NSE Tick',
    'Symbol',
    'Spot',
    'Fut LTP',
    'Basis',
    'India VIX',
    'ATM Strike',
    'ATM Straddle',
    'Total CE OI',
    'Total PE OI',
    'Net ChgOI (PE-CE)',
    'PCR (OI)',
    'PCR (ChgOI)',
    'Net GEX (Cr)',
    'Max Pain',
    'CE Score',
    'PE Score',
    'Spot Δ',
    'ATM Δ',
    'Net ChgOI Δ',
    'Verdict / Signal',
  ];
  sh.getRange(2, 1, 1, headers.length)
    .setValues([headers])
    .setBackground('#1e293b')
    .setFontColor('#e2e8f0')
    .setFontWeight('bold')
    .setFontSize(9)
    .setHorizontalAlignment('center');
  sh.setFrozenRows(2);
  sh.setColumnWidths(1, headers.length, 95);
  sh.setColumnWidth(2, 105);
  sh.setColumnWidth(3, 145);
  sh.setColumnWidth(23, 220);
  if (sh.getMaxColumns() < 26) sh.insertColumnsAfter(sh.getMaxColumns(),26-sh.getMaxColumns());
  sh.getRange('X2:Z2').setValues([TICK_HEADERS]).setBackground('#1e293b').setFontColor('#e2e8f0').setFontWeight('bold').setFontSize(9);
  sh.setColumnWidths(24,3,112);
}

function buildPaperSheet_(sh) {
  sh.clear();
  sh.setTabColor('#16a34a');
  sh.getRange('A1:N1')
    .merge()
    .setValue(PAPER_TITLE)
    .setBackground('#0f172a')
    .setFontColor('#f8fafc')
    .setFontWeight('bold')
    .setFontSize(11);

  sh.getRange('A2:N2').setValues([[
    'Total Trades', 0,
    'Open Pos', 'NONE',
    'Wins', 0,
    'Win Rate', '0.0%',
    'Realized MTM (Rs)', 0,
    'Open MTM (Rs)', 0,
    'Gross P&L (Rs)', 0,
  ]]);
  sh.getRange('A2:N2').setBackground('#f1f5f9').setFontWeight('bold').setFontSize(9);

  const headers = [
    'Trade ID',
    'Entry Time (IST)',
    'Symbol',
    'Side',
    'Contract',
    'Lot Size',
    'Entry Ask',
    'Current Bid',
    'Peak Bid',
    'Ratchet SL',
    'Entry Score',
    'Exit Time / Status',
    'Exit Reason',
    'Gross P&L (Rs)',
  ];
  sh.getRange(3, 1, 1, headers.length)
    .setValues([headers])
    .setBackground('#1e293b')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(9)
    .setHorizontalAlignment('center');
  sh.setFrozenRows(3);
  sh.setColumnWidths(1, headers.length, 105);
  sh.setColumnWidth(5, 210);
  sh.setColumnWidth(13, 210);
}

function buildRadarSheet_(sh) {
  sh.clear();
  sh.setTabColor('#9333ea');
  sh.getRange('A1:L1')
    .merge()
    .setValue('🎯 OPTION BUYER RADAR — SQUEEZES, GAMMA ROCKETS, MULTI-INDEX & CHART ENGINE')
    .setBackground('#0f172a')
    .setFontColor('#f8fafc')
    .setFontWeight('bold')
    .setFontSize(11);

  // Section A: Top 12 Individual Strike Opportunities (rows 3-15)
  sh.getRange('A2:L2')
    .merge()
    .setValue('A. CONTRACT RANKINGS   /   Relative scores only    •    See TERMINAL for paper eligibility')
    .setBackground('#312e81')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10);

  const radarHeaders = [
    'Rank', 'Side', 'Strike', 'LTP', 'Spread%', 'IV%', 'Delta', 'Gamma', 'Theta/hr', 'Γ/|Θ|', 'Tick Δ', 'Buyer Score & Catalyst',
  ];
  sh.getRange(3, 1, 1, 12)
    .setValues([radarHeaders])
    .setBackground('#1e293b')
    .setFontColor('#e2e8f0')
    .setFontWeight('bold')
    .setFontSize(9);

  // Section B: Multi-Index Live Momentum Scanner (rows 17-25)
  sh.getRange('A17:L17')
    .merge()
    .setValue('B. MULTI-INDEX MARKET BREADTH & ROTATION SCANNER (FROM LIVE NSE INDICES + CDP)')
    .setBackground('#312e81')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10);

  const idxHeaders = [
    'Index / Symbol', 'Last', 'Change', 'Chg %', 'Open', 'High', 'Low', 'Day Range Pos%', 'PCR (OI)', 'Net GEX', 'Buyer Bias', 'Notes',
  ];
  sh.getRange(18, 1, 1, 12)
    .setValues([idxHeaders])
    .setBackground('#1e293b')
    .setFontColor('#e2e8f0')
    .setFontWeight('bold')
    .setFontSize(9);

  // Section C: Fixed 21-Row Chart Data Matrix (rows 30-51) + Institutional GEX Ladder (H30:L51)
  sh.getRange('A29:G29')
    .merge()
    .setValue('C. FIXED CHART DATA MIRROR (ATM ± 10 STRIKES — POWERS TERMINAL CHARTS)')
    .setBackground('#334155')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(9);

  sh.getRange('H29:L29')
    .merge()
    .setValue('SPOTGAMMA LADDER: HIGH → LOW (RED = SHORT Γ | GREEN = LONG Γ | GOLD = ATM)')
    .setBackground('#0f172a')
    .setFontColor('#38bdf8')
    .setFontWeight('bold')
    .setFontSize(8);

  sh.getRange('A30:L30')
    .setValues([['Strike', 'CE OI', 'PE OI', 'CE ChgOI', 'PE ChgOI', 'Net GEX (Cr)', 'Straddle LTP', 'GEX Label', 'Short Γ (-)', 'Long Γ (+)', '★ ATM Spot', 'Cum. GEX']])
    .setBackground('#1e293b')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(9);

  // Seed 21 empty numeric rows so chart series bind immediately
  const seedRows = [];
  for (let i = 0; i < 21; i++) {
    seedRows.push([0, 0, 0, 0, 0, 0, 0, '', '', '', '', 0]);
  }
  sh.getRange(31, 1, 21, 12).setValues(seedRows);

  try { sh.setRowHeight(2, 28); } catch (e) {}
  RADAR_COL_WIDTHS.forEach((w, idx) => sh.setColumnWidth(idx + 1, w));
  sh.getRange(3, 1, 1, 12).setWrap(true);
  sh.getRange(4, 1, 23, 12).setWrap(true);
  sh.getRange(18, 1, 1, 12).setWrap(true);
  try {
    sh.setRowHeight(3, 26);
    sh.setRowHeight(18, 28);
  } catch (e) {}
  try {
    renderRadarSectionD_(sh, buildDefaultSectionDRows_(), PropertiesService.getScriptProperties(), true);
  } catch (sdErr) {}
  sh.setFrozenRows(1);
}

function buildChainSheet_(sh) {
  const cols = sh.getMaxColumns();
  if (cols < 37) sh.insertColumnsAfter(cols, 37 - cols);
  sh.clear();
  sh.setTabColor('#0d9488');
  sh.getRange('A1:AK1')
    .merge()
    .setValue('📊 LIVE INSTITUTIONAL OPTION CHAIN MATRIX (ATM ± 20 STRIKES | GREEKS + GEX + TICK DELTA + BUYER SCORE)')
    .setBackground('#0f172a')
    .setFontColor('#f8fafc')
    .setFontWeight('bold')
    .setFontSize(11);

  const headers = [
    // CALLS (16 cols: A..P)
    'CE Regime', 'CE Score', 'CE Tick Δ', 'CE Spread%', 'CE Bid/Ask Qty', 'CE Γ/|Θ|',
    'CE Theta/d', 'CE Gamma', 'CE Delta', 'CE IV%', 'CE Vol/OI', 'CE Volume',
    'CE ChgOI', 'CE OI', 'CE LTP', 'CE Chg%',
    // CENTER (5 cols: Q..U)
    'STRIKE', 'Straddle', 'Net GEX(Cr)', 'Strike PCR', 'Wall Tag',
    // PUTS (16 cols: V..AK)
    'PE Chg%', 'PE LTP', 'PE OI', 'PE ChgOI', 'PE Volume', 'PE Vol/OI',
    'PE IV%', 'PE Delta', 'PE Gamma', 'PE Theta/d', 'PE Γ/|Θ|',
    'PE Bid/Ask Qty', 'PE Spread%', 'PE Tick Δ', 'PE Score', 'PE Regime',
  ];

  sh.getRange(2, 1, 1, headers.length)
    .setValues([headers])
    .setFontWeight('bold')
    .setFontSize(9)
    .setHorizontalAlignment('center');

  sh.getRange('A2:P2').setBackground('#064e3b').setFontColor('#ecfdf5');
  sh.getRange('Q2:U2').setBackground('#1e293b').setFontColor('#fde047');
  sh.getRange('V2:AK2').setBackground('#7f1d1d').setFontColor('#fef2f2');

  sh.setFrozenRows(2);
  sh.setColumnWidths(1, headers.length, 76);
  sh.setColumnWidth(1, 118);
  sh.setColumnWidth(5, 96);
  sh.setColumnWidth(7, 82);
  sh.setColumnWidth(17, 82);
  sh.setColumnWidth(21, 112);
  sh.setColumnWidth(31, 82);
  sh.setColumnWidth(33, 96);
  sh.setColumnWidth(37, 118);
}

function buildTerminalSheet_(sh, radarSh, tapeSh) {
  sh.clear();
  sh.getCharts().forEach((c) => sh.removeChart(c));
  sh.setTabColor('#f59e0b');

  // Row 1: Main Title
  sh.getRange('A1:N1')
    .merge()
    .setValue('⚡ APEX NSE LIVE OPTION BUYER TERMINAL — GREEKS, DEALER GEX, SQUEEZE & TICK FLOW ENGINE')
    .setBackground('#090d16')
    .setFontColor('#f8fafc')
    .setFontWeight('bold')
    .setFontSize(13)
    .setHorizontalAlignment('center')
    .setVerticalAlignment('middle');
  sh.setRowHeight(1, 34);

  // Row 2: Live Status Strip
  sh.getRange('A2:N2').setValues([[
    'STATUS', 'READY', 'SYMBOL', 'NIFTY', 'EXPIRY / DTE', '--',
    'NSE TICK', '--', 'LAST SYNC (IST)', '--', 'CYCLE / LATENCY', '#0',
    'FEED MODE', 'WAITING',
  ]]);
  sh.getRange('A2:N2').setFontSize(9).setVerticalAlignment('middle');
  ['A2', 'C2', 'E2', 'G2', 'I2', 'K2', 'M2'].forEach((c) => {
    sh.getRange(c).setBackground('#1e293b').setFontColor('#94a3b8').setFontWeight('bold');
  });
  ['B2', 'D2', 'F2', 'H2', 'J2', 'L2', 'N2'].forEach((c) => {
    sh.getRange(c).setBackground('#0f172a').setFontColor('#38bdf8').setFontWeight('bold');
  });
  sh.setRowHeight(2, 28);

  // Row 3: Master Verdict Banner
  sh.getRange('A3:E3')
    .merge()
    .setValue('⏳ WAITING FOR LIVE NSE SNAPSHOT')
    .setBackground('#1e293b')
    .setFontColor('#fde047')
    .setFontWeight('bold')
    .setFontSize(12)
    .setHorizontalAlignment('center')
    .setVerticalAlignment('middle');
  sh.getRange('F3:N3')
    .merge()
    .setValue('Start the Chrome Debugging 30s Feeder or click Refresh Now from ⚡ APEX Option Buyer menu.')
    .setBackground('#0f172a')
    .setFontColor('#e2e8f0')
    .setFontSize(10)
    .setVerticalAlignment('middle');
  sh.setRowHeight(3, 30);
  sh.setRowHeight(4, 8);

  // Rows 5-10: Dual KPI Cards (A5:G10 and I5:N10)
  sh.getRange('A5:G5')
    .merge()
    .setValue('1. SPOT, FUTURES, VOLATILITY & STRADDLE PULSE')
    .setBackground('#1e3a8a')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10);
  sh.getRange('I5:N5')
    .merge()
    .setValue('2. DEALER GAMMA (GEX), OI WALLS & BUYER CONVICTION')
    .setBackground('#4c1d95')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10);

  const leftLabels = [
    ['Spot LTP (Chg%)', '--', 'Futures LTP', '--', 'Basis (Fut-Spot)', '--', '--'],
    ['India VIX (Chg%)', '--', 'Futures OI', '--', 'Fut Volume', '--', '--'],
    ['ATM Strike', '--', 'ATM Straddle', '--', 'Implied Move', '--', '--'],
    ['Synthetic Spot', '--', 'PCR (Total OI)', '--', 'PCR (ChgOI)', '--', '--'],
    ['Market Breadth', '--', 'GIFT Nifty', '--', 'Lot Size / Mins', '--', '--'],
  ];
  sh.getRange('A6:G10').setValues(leftLabels);

  const rightLabels = [
    ['CE Conviction', '--', 'PE Conviction', '--', 'Bias Edge', '--'],
    ['Dealer Net GEX', '--', 'Gamma Regime', '--', 'Gamma Flip', '--'],
    ['Call Wall (OI)', '--', 'Put Wall (OI)', '--', 'Max Pain', '--'],
    ['Call Wall (+ChgOI)', '--', 'Put Wall (+ChgOI)', '--', 'Wall Runway', '--'],
    ['Paper Pos', '--', 'Paper Entry/LTP', '--', 'Paper MTM', '--'],
  ];
  sh.getRange('I6:N10').setValues(rightLabels);

  sh.getRange('A6:A10').setBackground('#f1f5f9').setFontWeight('bold').setFontSize(9);
  sh.getRange('C6:C10').setBackground('#f1f5f9').setFontWeight('bold').setFontSize(9);
  sh.getRange('E6:E10').setBackground('#f1f5f9').setFontWeight('bold').setFontSize(9);
  sh.getRange('I6:I10').setBackground('#f1f5f9').setFontWeight('bold').setFontSize(9);
  sh.getRange('K6:K10').setBackground('#f1f5f9').setFontWeight('bold').setFontSize(9);
  sh.getRange('M6:M10').setBackground('#f1f5f9').setFontWeight('bold').setFontSize(9);
  sh.getRange('B6:B10').setFontWeight('bold').setFontSize(9);
  sh.getRange('D6:D10').setFontWeight('bold').setFontSize(9);
  sh.getRange('F6:G10').setFontWeight('bold').setFontSize(9);
  sh.getRange('J6:J10').setFontWeight('bold').setFontSize(9);
  sh.getRange('L6:L10').setFontWeight('bold').setFontSize(9);
  sh.getRange('N6:N10').setFontWeight('bold').setFontSize(9);
  sh.getRange('A5:G10').setBorder(true, true, true, true, true, true, '#cbd5e1', SpreadsheetApp.BorderStyle.SOLID);
  sh.getRange('I5:N10').setBorder(true, true, true, true, true, true, '#cbd5e1', SpreadsheetApp.BorderStyle.SOLID);
  sh.setRowHeight(11, 8);

  // Rows 12-19: 6-Pillar Conviction Matrix
  sh.getRange('A12:N12')
    .merge()
    .setValue('3. SIX-PILLAR OPTION BUYER CONVICTION MATRIX (0–100 INSTITUTIONAL SCORING)')
    .setBackground('#0f172a')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10);

  sh.getRange('A13:N13').setValues([[
    'Pillar', 'Weight', 'CE Score', 'PE Score', 'Winner', 'Edge Δ',
    'Live Institutional Diagnostic Telemetry', '', '', '', '', '', '', '',
  ]]);
  sh.getRange('G13:N13').merge();
  sh.getRange('A13:N13').setBackground('#1e293b').setFontColor('#e2e8f0').setFontWeight('bold').setFontSize(9);

  for (let r = 14; r <= 19; r++) {
    sh.getRange(r, 7, 1, 8).merge();
    try { sh.setRowHeight(r, 26); } catch (rhErr) {}
  }
  sh.getRange('F3:N3').setWrap(true);
  sh.getRange('G14:N19').setWrap(true).setVerticalAlignment('middle');
  const pillarNames = [
    ['1. Short-Covering & Squeeze Fuel', '25%', '', '', '', '', '--'],
    ['2. Spot & futures momentum', '20%', '', '', '', '', '--'],
    ['3. Orderbook Imbalance & Vol Burst', '15%', '', '', '', '', '--'],
    ['4. Dealer GEX & OI Wall Clearance', '15%', '', '', '', '', '--'],
    ['5. IV Skew & Gamma/Theta Efficiency', '15%', '', '', '', '', '--'],
    ['6. Market Breadth & Multi-Index Cue', '10%', '', '', '', '', '--'],
  ];
  for (let i = 0; i < pillarNames.length; i++) {
    sh.getRange(14 + i, 1, 1, 7).setValues([pillarNames[i]]);
  }
  sh.getRange('A12:N19').setBorder(true, true, true, true, true, true, '#cbd5e1', SpreadsheetApp.BorderStyle.SOLID);
  sh.setRowHeight(20, 8);

  // Rows 21-29: Top Ranked Option Buyer Contracts
  sh.getRange('A21:N21')
    .merge()
    .setValue('4. BEST OPTION BUYER CONTRACTS (TOP 3 CE & TOP 3 PE — SPREAD, GREEKS, Γ/|Θ| & SQUEEZE RANKED)')
    .setBackground('#065f46')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10);

  sh.getRange('A22:N22').setValues([[
    'Side', 'Rank', 'Strike', 'LTP', 'Bid / Ask', 'Spread%', 'IV%', 'Delta',
    'Gamma', 'Theta/hr', 'Γ/|Θ|', 'Tick Δ', '1-Lot Cost', 'Score & Signal',
  ]]).setBackground('#1e293b').setFontColor('#ffffff').setFontWeight('bold').setFontSize(9);

  const emptyPicks = [];
  for (let i = 0; i < 6; i++) {
    emptyPicks.push([i < 3 ? 'CE' : 'PE', '#' + ((i % 3) + 1), '--', 0, '--', 0, 0, 0, 0, 0, 0, 0, 0, '--']);
  }
  sh.getRange('A23:N28').setValues(emptyPicks);
  sh.getRange('A29:N29')
    .merge()
    .setValue('💼 PAPER ENGINE: Waiting for Conviction >= Threshold with tight spread and clear OI wall runway.')
    .setBackground('#0f172a')
    .setFontColor('#cbd5e1')
    .setFontWeight('bold')
    .setFontSize(9);
  sh.getRange('A30:N30')
    .merge()
    .setValue('🔎 LIVE TICK DECODER | Waiting for 09:15 IST live snapshot...\n🧠 DEEP NSE INTEL | Institutional baseline, ORB, IV-VWAP & live flows appear here')
    .setBackground('#0f172a')
    .setFontColor('#38bdf8')
    .setFontWeight('bold')
    .setFontSize(9)
    .setWrap(true)
    .setVerticalAlignment('middle');
  try { sh.setRowHeight(30, 40); } catch (r30H) {}
  sh.getRange('A21:N29').setBorder(true, true, true, true, true, true, '#cbd5e1', SpreadsheetApp.BorderStyle.SOLID);

  // Keep both chart panels inside the terminal columns at normal zoom.
  TERMINAL_COL_WIDTHS.forEach((w, idx) => sh.setColumnWidth(idx + 1, w));
  sh.getRange('A2:N2').setWrap(true);
  sh.getRange('A6:N10').setWrap(true);
  sh.getRange('A14:A19').setWrap(true);
  sh.getRange('A23:N28').setWrap(true).setVerticalAlignment('middle');
  sh.getRange('N23:N28').setHorizontalAlignment('left');
  for (let pr = 23; pr <= 28; pr++) {
    try { sh.setRowHeight(pr, 24); } catch (e) {}
  }

  styleTerminal_(sh);
  const ss = sh.getParent();
  styleJournal_(ss.getSheetByName(SHEET_NAMES.PAPER));
  renderPerformance_(ss, reportFromSheets_(ss), true);
  rebuildTimeline_(ss, readRows_(tapeSh,3,23));
  rebuildTerminalCharts_(sh, radarSh, ss.getSheetByName(SHEET_NAMES.PERF));
}

function buildGexLadderMatrix_(ascStrikeGex, meta) {
  // ascStrikeGex: [{ strike, gex }] ascending by strike (ATM +- 10)
  // Returns { rows (21 x 5, DESCENDING high->low strike for trader price-ladder), subtitle }
  const valid = (ascStrikeGex || []).filter((x) => x && Number(x.strike) > 0);
  const spot = meta && Number(meta.spot) > 0 ? Number(meta.spot) : 0;
  let atmStrike = meta && Number(meta.atmStrike) > 0 ? Number(meta.atmStrike) : 0;
  if (!atmStrike && spot > 0 && valid.length) {
    let bestD = Infinity;
    valid.forEach((x) => {
      const d = Math.abs(x.strike - spot);
      if (d < bestD) { bestD = d; atmStrike = x.strike; }
    });
  }
  let cwStrike = meta && Number(meta.callWall) > 0 ? Number(meta.callWall) : 0;
  let pwStrike = meta && Number(meta.putWall) > 0 ? Number(meta.putWall) : 0;
  if (!cwStrike && valid.length) {
    let maxG = 0;
    valid.forEach((x) => { if (x.gex > maxG) { maxG = x.gex; cwStrike = x.strike; } });
  }
  if (!pwStrike && valid.length) {
    let minG = 0;
    valid.forEach((x) => { if (x.gex < minG) { minG = x.gex; pwStrike = x.strike; } });
  }
  let flipStrike = meta && Number(meta.gammaFlip) > 0 ? Number(meta.gammaFlip) : 0;
  let flipNearest = 0;
  if (valid.length) {
    if (flipStrike > 0) {
      let bestFd = Infinity;
      valid.forEach((x) => {
        const d = Math.abs(x.strike - flipStrike);
        if (d < bestFd) { bestFd = d; flipNearest = x.strike; }
      });
    } else {
      for (let i = 1; i < valid.length; i++) {
        const a = valid[i - 1], b = valid[i];
        if ((a.gex <= 0 && b.gex >= 0) || (a.gex >= 0 && b.gex <= 0)) {
          flipNearest = Math.abs(a.gex) <= Math.abs(b.gex) ? a.strike : b.strike;
          if (!flipStrike) flipStrike = flipNearest;
          break;
        }
      }
    }
  }
  let netTotal = meta && meta.totalNetGex != null && !isNaN(Number(meta.totalNetGex))
    ? Number(meta.totalNetGex)
    : valid.reduce((s, x) => s + (Number(x.gex) || 0), 0);

  // Build running cumulative GEX ascending, then reverse to DESCENDING (ceiling on top, floor on bottom)
  let cum = 0;
  const enrichedAsc = valid.map((x) => {
    cum += Number(x.gex) || 0;
    return { strike: Number(x.strike), gex: Number(Number(x.gex).toFixed(2)), cum: Number(cum.toFixed(2)) };
  });
  const desc = enrichedAsc.slice().reverse();
  const rows = [];
  for (let i = 0; i < 21; i++) {
    const it = desc[i];
    if (!it) {
      rows.push(['', '', '', '', '']);
      continue;
    }
    const isAtm = atmStrike > 0 && it.strike === atmStrike;
    const isFlip = flipNearest > 0 && it.strike === flipNearest;
    const isCw = cwStrike > 0 && it.strike === cwStrike;
    const isPw = pwStrike > 0 && it.strike === pwStrike;
    const tags = [];
    if (isAtm) tags.push('★ATM');
    if (isFlip && !isAtm) tags.push('⚡FLIP');
    if (isCw) tags.push('[CW]');
    if (isPw) tags.push('[PW]');
    const label = (it.gex > 0 ? '+ ' : it.gex < 0 ? '− ' : '') + String(it.strike) + (tags.length ? ' ' + tags.join(' ') : '');
    const shortVal = !isAtm && it.gex < 0 ? it.gex : '';
    const longVal = !isAtm && it.gex > 0 ? it.gex : '';
    const atmVal = isAtm ? it.gex : '';
    rows.push([label, shortVal, longVal, atmVal, it.cum]);
  }

  const regimeTag = netTotal < 0 ? 'SHORT Γ (TREND)' : 'LONG Γ (PIN)';
  const parts = [];
  if (spot > 0) parts.push('Spot ' + Math.round(spot));
  if (flipStrike > 0) parts.push('Flip ' + Math.round(flipStrike));
  parts.push('Net ' + (netTotal >= 0 ? '+' : '') + netTotal.toFixed(0) + ' Cr · ' + regimeTag);
  if (cwStrike > 0) parts.push('CW ' + cwStrike);
  if (pwStrike > 0) parts.push('PW ' + pwStrike);
  return { rows: rows, subtitle: parts.join('  |  ') };
}

function rebuildTerminalCharts_(sh, radarSh, perf) {
    const previous = sh.getCharts().filter(c =>
      /^(OI & Change-in-OI Wall Profile|⚡ Dealer Net Gamma|Dealer Net Gamma|30s Intraday Buyer Conviction Timeline|Buyer Conviction Timeline)/.test(String(c.getOptions().get('title') || '')));
    const darkBg = '#0f172a';
    const gridCol = '#1e293b';
    const darkLegend = { position: 'top', alignment: 'center', textStyle: { color: '#cbd5e1', fontSize: 10, bold: true } };

    // 1. Dark Institutional OI & Change-in-OI Wall Profile (Left)
    const oiChart = sh.newChart()
      .setChartType(Charts.ChartType.COLUMN)
      .addRange(radarSh.getRange('A30:E51'))
      .setNumHeaders(1)
      .setOption('title', 'OI & Change-in-OI Wall Profile (ATM ± 10 Strikes)')
      .setOption('titleTextStyle', { color: '#f8fafc', fontSize: 12, bold: true })
      .setOption('subtitle', 'Call Resistance (Green) vs Put Support (Red) · Light Bars = Today ChgOI')
      .setOption('subtitleTextStyle', { color: '#94a3b8', fontSize: 9 })
      .setOption('backgroundColor', darkBg)
      .setOption('chartArea', { left: '11%', top: '20%', width: '85%', height: '62%', backgroundColor: darkBg })
      .setOption('legend', darkLegend)
      .setOption('colors', ['#10b981', '#ef4444', '#6ee7b7', '#fda4af'])
      .setOption('hAxis', { textStyle: { color: '#cbd5e1', fontSize: 9 }, slantedText: true, slantedTextAngle: 45, gridlines: { color: 'transparent' } })
      .setOption('vAxis', { textStyle: { color: '#94a3b8', fontSize: 9 }, gridlines: { color: gridCol }, minorGridlines: { color: darkBg }, baselineColor: '#475569', format: 'short' })
      .setOption('bar', { groupWidth: '78%' })
      .setPosition(31, 1, 0, 0)
      .setOption('width', 660)
      .setOption('height', 350)
      .build();

    // 2. Upgraded SpotGamma-Style Dealer Net Gamma Exposure Chart (Right)
    const gexChart = sh.newChart()
      .setChartType(Charts.ChartType.BAR)
      .addRange(radarSh.getRange('H30:K51'))
      .setNumHeaders(1)
      .setOption('title', '⚡ Dealer Net Gamma Estimate (GEX ₹ Cr / 1% Move)')
      .setOption('titleTextStyle', { color: '#f8fafc', fontSize: 12, bold: true })
      .setOption('subtitle', GEX_KEY)
      .setOption('subtitleTextStyle', { color: '#38bdf8', fontSize: 9, bold: true })
      .setOption('backgroundColor', darkBg)
      .setOption('chartArea', { left: '22%', top: '20%', width: '74%', height: '68%', backgroundColor: darkBg })
      .setOption('legend', darkLegend)
      .setOption('isStacked', true)
      .setOption('bar', { groupWidth: '74%' })
      .setOption('dataOpacity', 0.96)
      .setOption('colors', GEX_COLORS)
      .setOption('hAxis', {
        viewWindowMode: 'pretty',
        format: '#,##0',
        textStyle: { color: '#cbd5e1', fontSize: 9 },
        gridlines: { color: gridCol, count: 6 },
        minorGridlines: { color: darkBg },
        baselineColor: '#94a3b8',
      })
      .setOption('vAxis', {
        textStyle: { color: '#f1f5f9', fontSize: 9, bold: true },
        gridlines: { color: 'transparent' },
      })
      .setPosition(31, 8, 0, 0)
      .setOption('width', 716)
      .setOption('height', 350)
      .build();

    // 3. Dark Institutional Tick Buyer Conviction Timeline (Bottom)
    const tapeChart = sh.newChart()
      .setChartType(Charts.ChartType.LINE)
      .addRange(perf.getRange('K2:M' + (MAX_TAPE_ROWS + 2)))
      .setNumHeaders(1)
      .setOption('title', 'Buyer Conviction Timeline   /   Exchange time IST')
      .setOption('titleTextStyle', { color: '#f8fafc', fontSize: 12, bold: true })
      .setOption('subtitle', 'Distinct NSE observations   •   Green = calls   /   Red = puts   •   Paper thresholds vary with market conditions')
      .setOption('subtitleTextStyle', { color: '#94a3b8', fontSize: 9 })
      .setOption('backgroundColor', darkBg)
      .setOption('chartArea', { left: '5%', top: '20%', width: '92%', height: '62%', backgroundColor: darkBg })
      .setOption('legend', darkLegend)
      .setOption('colors', ['#22c55e', '#ef4444'])
      .setOption('lineWidth', 2.5)
      .setOption('treatLabelsAsText', true)
      .setOption('hAxis', { textStyle: { color: '#94a3b8', fontSize: 8 }, slantedText: true, slantedTextAngle: 45, gridlines: { color: 'transparent' } })
      .setOption('vAxis', { viewWindow: { min: 0, max: 100 }, textStyle: { color: '#cbd5e1', fontSize: 9 }, gridlines: { color: gridCol, count: 5 }, minorGridlines: { color: darkBg }, baselineColor: '#475569' })
      .setPosition(50, 1, 0, 0)
      .setOption('width', 1398)
      .setOption('height', 300)
      .build();
    // Stage replacements before removing any of the managed charts.
    [oiChart,gexChart,tapeChart].forEach(c => sh.insertChart(c));
    SpreadsheetApp.flush();
    previous.forEach(c => sh.removeChart(c));
}

// The archive and journal are source records. PERFORMANCE is a rebuildable view.
function sessionDate_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return Utilities.formatDate(value, 'Asia/Kolkata', 'yyyy-MM-dd');
  let str = String(value || '').trim().replace(/^'/, '');
  const english = str.match(/^([A-Za-z]{3})[A-Za-z]*\s+(\d{1,2})(?:,\s*|\s+)(\d{4})$/);
  if (english) str = english[2] + '-' + english[1] + '-' + english[3];
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const mon = str.match(/^(\d{1,2})-([A-Za-z]{3}|\d{2})-(\d{4})(?:\s|$)/);
  if (!mon) return '';
  const tick = parseNseTimestamp_(mon[0].trim() + ' 12:00:00');
  return tick ? new Date(tick + 19800000).toISOString().slice(0, 10) : '';
}

function distinctTicks_(rows) {
  const last = new Map();
  return rows.filter((r) => {
    const symbol = String(r[3] || '').trim();
    const ms = r[2] instanceof Date ? r[2].getTime() : parseNseTimestamp_(r[2]);
    if (!symbol || !ms || !(Number(r[4]) > 0) || ms <= (last.get(symbol) || 0)) return false;
    last.set(symbol, ms);
    return true;
  });
}

function paperReport_(archive, trades, activeDay) {
  const days = new Map();
  archive.forEach((r) => {
    const day = sessionDate_(r[0]);
    if (!day || ![r[8], r[9], r[11]].every((x) => typeof x === 'number' && Number.isFinite(x))) return;
    days.set(day, { day, trades: r[8], wins: r[9], pnl: r[11], kind: 'Archive' });
  });
  const closed = trades.filter((r) => /\bCLOSED\b/.test(String(r[11])) && typeof r[13] === 'number' && Number.isFinite(r[13]));
  if (activeDay && closed.length) {
    // On manual archive, the journal and DAILY_LEARN may describe the same day.
    const old = days.get(activeDay);
    if (!old || closed.length >= old.trades) {
      days.set(activeDay, { day: activeDay, trades: closed.length, wins: closed.filter(r => r[13] > 0).length,
        pnl: Math.round(closed.reduce((s, r) => s + r[13], 0)), kind: 'Journal' });
    }
  }
  const daily = Array.from(days.values()).sort((a, b) => a.day.localeCompare(b.day));
  let pnl = 0, wins = 0, count = 0, peak = 0, drawdown = 0, best = null;
  daily.forEach((d) => {
    pnl += d.pnl;
    count += d.trades;
    wins += d.wins;
    peak = Math.max(pnl, peak);
    d.total = pnl;
    d.drawdown = pnl - peak;
    drawdown = Math.min(drawdown, d.drawdown);
    if (!best || best.pnl < d.pnl) best = d;
  });
  return { daily, count, wins, pnl, drawdown, best, share: best && pnl > 0 ? best.pnl / pnl : null };
}

function readRows_(sh, first, width) {
  const n = sh ? sh.getLastRow() - first + 1 : 0;
  return n > 0 ? sh.getRange(first, 1, n, width).getValues() : [];
}

function reportFromSheets_(ss) {
  const last = JSON.parse(PropertiesService.getScriptProperties().getProperty(PROP_KEYS.LAST_STATE) || '{}');
  const day = sessionDate_(last.nseTimestamp) ||
    sessionDate_(PropertiesService.getScriptProperties().getProperty(PROP_KEYS.ACTIVE_SESSION_DAY));
  return paperReport_(readRows_(ss.getSheetByName(SHEET_NAMES.LEARN), 3, 14),
    readRows_(ss.getSheetByName(SHEET_NAMES.PAPER), 4, 14), day);
}

function renderPerformance_(ss, report, install) {
  let sh = ss.getSheetByName(SHEET_NAMES.PERF);
  if (!sh && install) sh = ss.insertSheet(SHEET_NAMES.PERF);
  if (!sh) return;
  if (sh.getLastRow() && sh.getRange('A1').getValue() !== PERF_TITLE) throw Error('PERFORMANCE already contains other data');
  const n = report.daily.length;
  const minRows = Math.max(MAX_TAPE_ROWS + 10, n + 12);
  if (sh.getMaxRows() < minRows) sh.insertRowsAfter(sh.getMaxRows(), minRows - sh.getMaxRows());
  if (install) {
    sh.setTabColor('#0f766e').setHiddenGridlines(true);
    [127,88,78,74,94,105,115,104,152,22,101,78,78].forEach((w,i) => sh.setColumnWidth(i+1,w));
    sh.getRange('A1:I1').merge().setValue(PERF_TITLE).setFontSize(14);
    sh.getRange('K1:M1').merge().setValue('NSE  /  DISTINCT TICKS');
    sh.getRange('K2:M2').setValues([['IST','CE score','PE score']]);
    sh.getRange('A2:I2').merge().setValue('Closed paper trades in rupees before fees and taxes   •   Open positions excluded   •   Archive and journal reconciled by date');
    sh.getRange('A7:I7').merge();
    sh.getRange('A8:I8').merge();
    sh.getRange('A9:I9').setValues([['Session','Source','Trades','Wins','Win rate','Day P&L','Running P&L','Drawdown','Day magnitude']]);
    sh.getRange('A1:I9').setVerticalAlignment('middle');
    ['A1:I1','K1:M1','A9:I9','K2:M2'].forEach(a => sh.getRange(a).setBackground('#10293c').setFontColor('#ffffff').setFontWeight('bold'));
    ['A2:I2','A7:I7','A8:I8'].forEach(a => sh.getRange(a).setBackground('#eef4f7').setFontColor('#24445a').setFontSize(9).setWrap(true));
    sh.getRange('K3:M' + sh.getMaxRows()).setFontSize(9).setHorizontalAlignment('center');
    sh.getRange('K3:K' + sh.getMaxRows()).setNumberFormat('@');
    sh.getRange('L3:L' + sh.getMaxRows()).setFontColor('#047857');
    sh.getRange('M3:M' + sh.getMaxRows()).setFontColor('#b42335');
    sh.setRowHeights(1,9,28);
    sh.setRowHeight(1,38);
    sh.setFrozenRows(2);
  }
  const r = report;
  const pct = x => x == null ? '—' : (x * 100).toFixed(1) + '%';
  const cash = x => (x < 0 ? '−' : '') + '₹' + Math.abs(x).toLocaleString('en-IN');
  const items = [['Sessions', n], ['Trades', r.count], ['Win rate', pct(r.count ? r.wins / r.count : null)],
    ['Gross P&L', n ? cash(r.pnl) : '—'], ['Peak drawdown', n ? cash(r.drawdown) : '—'],
    ['Best day share', pct(r.share)], ['Without best day', n > 1 ? cash(r.pnl - r.best.pnl) : '—'], ['Wins', r.wins]];
  items.forEach(([label,value],i) => {
    const col = [1,3,5,7][i % 4], row = i < 4 ? 3 : 5;
    const cell = sh.getRange(row, col, 2, col === 7 ? 3 : 2);
    if (install) cell.merge().setHorizontalAlignment('center').setVerticalAlignment('middle')
      .setFontWeight('bold').setFontSize(11).setBackground(i % 2 ? '#e1f4f0' : '#f4f8fa').setFontColor('#123647');
    cell.getCell(1,1).setValue(label + '\n' + value);
  });
  sh.getRange('A7').setValue(r.best ? 'Best day   ' + r.best.day + '   /   ' + cash(r.best.pnl) +
    '     •     Share uses total P&L when positive. Drawdown is measured at session close.' : 'Waiting for recorded trades or an archived session.');
  sh.getRange('A8').setValue('Historical paper outcomes span engine revisions. A high best-day share means results depend heavily on one session.');
  const last = sh.getRange(sh.getMaxRows(), 1).getNextDataCell(SpreadsheetApp.Direction.UP).getRow();
  if (last > 9 + n) sh.getRange(10 + n, 1, last - 9 - n, 9).clearContent().setBackground(null);
  if (n) {
    const scale = Math.max(1,...r.daily.map(d => Math.abs(d.pnl)));
    const data = r.daily.map(d => [d.day, d.kind, d.trades, d.wins, d.trades ? d.wins/d.trades : '',
      d.pnl, d.total, d.drawdown, d.pnl ? '▰'.repeat(Math.max(1,Math.round(Math.abs(d.pnl)*10/scale))) : '']);
    sh.getRange(10,1,n,1).setNumberFormat('@');
    const grid = sh.getRange(10,1,n,9);
    grid.setValues(data).setFontSize(10).setVerticalAlignment('middle').setHorizontalAlignment('center')
      .setBackgrounds(r.daily.map((d,i) => Array(9).fill(d.kind === 'Journal' ? '#daf5ee' : i%2 ? '#f1f5f9' : '#ffffff')));
    sh.getRange(10,5,n,1).setNumberFormat('0.0%');
    sh.getRange(10,6,n,3).setNumberFormat('#,##0;[Red](#,##0);0');
    sh.getRange(10,9,n,1).setHorizontalAlignment('left').setFontSize(9)
      .setFontColors(r.daily.map(d => [d.pnl < 0 ? '#be3945' : '#047857']));
    sh.setRowHeights(10,n,26);
  }
}

function refreshPerformance_(ss) {
  try { renderPerformance_(ss, reportFromSheets_(ss), false); }
  catch (e) { console.error('Performance report: ' + e.message); }
}

function tickClock_(v) {
  return v instanceof Date ? Utilities.formatDate(v, 'Asia/Kolkata', 'HH:mm:ss') : String(v).trim().split(/\s+/).pop();
}

function rebuildTimeline_(ss, rows) {
  const sh = ss.getSheetByName(SHEET_NAMES.PERF);
  const timeline = distinctTicks_(rows).map(r => [tickClock_(r[2]), r[17], r[18]]);
  if (sh.getMaxRows() < timeline.length + 10) sh.insertRowsAfter(sh.getMaxRows(), timeline.length + 10 - sh.getMaxRows());
  const old = sh.getLastRow();
  if (old > 2) sh.getRange(3,11,old-2,3).clearContent();
  if (timeline.length) sh.getRange(3,11,timeline.length,3).setValues(timeline);
  PropertiesService.getScriptProperties().setProperty('APEX_TAPE_EXCLUDED', String(rows.length - timeline.length));
}

function journalCheck_(ss) {
  const tape = ss.getSheetByName(SHEET_NAMES.TAPE);
  const raw = readRows_(tape, 3, tape.getMaxColumns() >= 26 && tape.getRange('X2').getValue() === TICK_HEADERS[0] ? 26 : 23);
  const trades = readRows_(ss.getSheetByName(SHEET_NAMES.PAPER), 4, 14);
  const archive = readRows_(ss.getSheetByName(SHEET_NAMES.LEARN), 3, 14);
  const body = JSON.stringify([raw, trades, archive]);
  const checksum = Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, body, Utilities.Charset.UTF_8));
  let mismatches = 0, priorDeltas = 0;
  if (raw.length && raw[0].length >= 26) {
    const changes = tapeTiming_(raw);
    raw.forEach((row,i) => {
      if (row[25] !== '') priorDeltas++;
      if (row[23] !== '' && (row[23] !== changes[i][1] || row[20] !== changes[i][0] || row[24] !== changes[i][2])) mismatches++;
    });
  }
  return { checksum, mismatches, priorDeltas, raw: raw.length, distinct: distinctTicks_(raw).length, paper: trades.length, archived: archive.length };
}

// Return only operational metadata. Do not return settings or ledger contents.
function layoutStatus_(ss) {
  const terminal = ss.getSheetByName(SHEET_NAMES.TERMINAL);
  const perf = ss.getSheetByName(SHEET_NAMES.PERF);
  const report = reportFromSheets_(ss);
  const tape = ss.getSheetByName(SHEET_NAMES.TAPE);
  const count = Math.min(2,Math.max(0,tape.getLastRow()-2));
  const state = JSON.parse(PropertiesService.getScriptProperties().getProperty(PROP_KEYS.LAST_STATE) || '{}');
  const tail = count && tape.getRange('X2').getValue() === TICK_HEADERS[0]
    ? tape.getRange(tape.getLastRow()-count+1,1,count,25).getValues().map(r=>({
        cycle:r[0], time:tickClock_(r[2]), symbol:r[3], spot:r[4], strike:r[8], atm:r[9],
        callOi:r[10],putOi:r[11],netChange:r[12],ce:r[17],pe:r[18],spotDelta:r[19],atmDelta:r[20],gap:r[23],age:r[24]
      })) : [];
  const charts = terminal.getCharts().map(c => ({
    title: c.getOptions().get('title'),
    subtitle: c.getOptions().get('subtitle'),
    ranges: c.getRanges().map(r => r.getSheet().getName() + '!' + r.getA1Notation()),
    column: c.getContainerInfo().getAnchorColumn(), row: c.getContainerInfo().getAnchorRow()
  }));
  const info = journalCheck_(ss);
  const ready = perf && perf.getRange('A1').getValue() === PERF_TITLE;
  let timeline = 0;
  if (ready && perf.getLastRow() >= 3) timeline = perf.getRange(3,11,perf.getLastRow()-2,1).getValues().filter(r => r[0] !== '').length;
  return {ok:true, revision:BUILD_ID, info, charts, timeline, installed:!!ready,
    alignment:{tail, quote:{cycle:state.cycle, nse:state.nseTimestamp, sync:state.istNowStr,
      strike:state.atmStrike, call:state.atmCallLtp, put:state.atmPutLtp, atm:state.atmStraddle,
      delta:state.dAtmTick, gap:state.tickSeconds, age:state.ageAtSync, revision:state.revision,
      symbol:state.symbol, expiry:state.expiry, syncMs:state.syncMs, source:state.source, sourceQuote:state.sourceQuote, inputAudit:state.inputAudit},
      spot:terminal.getRange('B6').getDisplayValue(), atm:terminal.getRange('D8').getDisplayValue(),
      sync:terminal.getRange('L2').getDisplayValue(), tapeHeaders:tape.getRange('T2:Z2').getDisplayValues()[0]},
    performance: { days:report.daily.length, trades:report.count, wins:report.wins, pnl:report.pnl, drawdown:report.drawdown, share:report.share },
    labels: ready ? ['A3','C3','E3','G3','A5','C5','E5','G5'].map(a => perf.getRange(a).getDisplayValue()) : [],
    widths: TERMINAL_COL_WIDTHS.map((w,i) => terminal.getColumnWidth(i+1)),
    paperTitle: ss.getSheetByName(SHEET_NAMES.PAPER).getRange('A1').getDisplayValue(),
    radarSource: ss.getSheetByName(SHEET_NAMES.RADAR).getRange('A58').getDisplayValue(),
    warning: terminal.getRange('A4').getDisplayValue(), performanceId: ready ? perf.getSheetId() : null };
}

function setStatusLine_(sh, text, active) {
  sh.getRange('A4').setValue(text);
  sh.getRange('A4:N4').setBackground(active ? '#d7f4eb' : '#fff1d6').setFontColor(active ? '#065f46' : '#794410');
}

function styleTerminal_(term) {
  const strip = term.getRange('A4:N4');
  if (!term.getRange('A4').isPartOfMerge()) {
    if (!strip.isBlank()) throw Error('The reserved status row is occupied. Nothing was merged.');
    strip.merge();
  }
  strip.setVerticalAlignment('middle').setHorizontalAlignment('center').setFontWeight('bold').setFontSize(9).setWrap(true);
  term.setRowHeight(4,30);
  term.setFrozenRows(4);
  term.setHiddenGridlines(true);
  term.getRange('A1').setValue('APEX    /    OPTIONS DESK      •      NSE    /    INDIA      •      PAPER TRADING');
  term.getRange('A2:N3').setWrap(true).setVerticalAlignment('middle');
  term.setRowHeights(2,2,39);
  term.getRange('A5').setValue('01     MARKET   /   Spot, futures and volatility');
  term.getRange('I5').setValue('02     EXPOSURE   /   GEX, walls and direction');
  term.getRange('A12').setValue('03     DIRECTION   /   Six weighted inputs    •    Score out of 100');
  term.getRange('A21').setValue('04     CONTRACTS   /   Watchlist rankings    •    Paper entry filters apply separately');
  ['A5:G5','I5:N5','A12:N12','A21:N21'].forEach(a => term.getRange(a).setBackground('#173952').setFontColor('#ffffff').setFontWeight('bold').setVerticalAlignment('middle'));
  term.getRange('A6:N10').setVerticalAlignment('middle').setFontSize(9).setWrap(true);
  term.setRowHeights(6,5,34);
  term.getRange('J6').setBackground('#cff5e7').setFontColor('#065f46');
  term.getRange('L6').setBackground('#fee2e2').setFontColor('#9f1239');
  term.getRange('A14:N19').setWrap(true).setFontSize(9);
  term.getRange('A23:N28').setWrap(true).setFontSize(9);
  ['A14:N14','A16:N16','A18:N18','A23:N23','A25:N25','A27:N27'].forEach(a => term.getRange(a).setBackground('#f0f5f8'));
  term.getRange('C14:C19').setFontWeight('bold').setFontColor('#047857');
  term.getRange('D14:D19').setFontWeight('bold').setFontColor('#be123c');
  term.getRange('A23:A25').setBackground('#d1fae5').setFontColor('#065f46').setFontWeight('bold');
  term.getRange('A26:A28').setBackground('#ffe4e6').setFontColor('#9f1239').setFontWeight('bold');
  term.setRowHeights(14,6,36);
  term.setRowHeights(23,6,32);
  term.getRange('A29:N30').setWrap(true).setVerticalAlignment('middle');
  term.setRowHeight(29,34);
  term.setRowHeight(30,72);
  term.setRowHeights(31,19,20);
}

function styleJournal_(paper) {
  [90,95,85,58,204,61,70,75,70,76,70,128,180,94].forEach((w,i) => paper.setColumnWidth(i+1,w));
  paper.getRange('A1').setValue(PAPER_TITLE);
  paper.getRange('M2').setValue('Gross P&L (Rs)');
  paper.getRange('N3').setValue('Gross P&L (Rs)');
  paper.getRange('H3').setValue('Bid / exit');
  paper.getRange('A2:N3').setFontSize(9).setWrap(true).setVerticalAlignment('middle');
  paper.getRange('A4:N' + paper.getMaxRows()).setFontSize(9).setWrap(true).setVerticalAlignment('middle');
  paper.setRowHeights(2,2,36);
  if (paper.getLastRow() >= 4) paper.setRowHeights(4,paper.getLastRow()-3,38);
  paper.setHiddenGridlines(true);
}

function classifyBlocks_(flow, timestamp) {
  const raw = flow && flow.asOnDate;
  const day = sessionDate_(raw);
  const sameDay = !!day && day === sessionDate_(timestamp);
  const available = flow && Number(flow.blockCount) > 0 && typeof flow.blockNetCr === 'number' && Number.isFinite(flow.blockNetCr);
  return { eligible: !!(sameDay && available), day, label: !day ? 'Block date unknown' :
    !sameDay ? 'Prior or unmatched blocks ' + day : available ? 'Blocks ' + day : 'No block observations ' + day };
}

// Each NSE report has its own publication date. Keep older reports visible
// as context but exclude them from the current session's six-way score.
function sessionFlows_(sm, timestamp) {
  const day = sessionDate_(timestamp);
  const matches = value => !!day && sessionDate_(value) === day;
  const part = matches(sm.partDate), cash = matches(sm.cashDate), volume = matches(sm.volAsOf);
  return { part, cash, volume, smartBias: part ? sm.smartBias : '',
    options: part ? sm.fiiCallNet - sm.fiiPutNet : 0,
    cashNet: cash ? sm.fiiCashNet + sm.diiCashNet : 0,
    futuresVolume: volume ? sm.fiiFutIdxVolNet : 0 };
}

function paperGate_(threshold, boost, net, tight, hhmm) {
  const late = hhmm >= 1435;
  const highGamma = net > 18000;
  const base = tight ? Math.max(84, threshold) : threshold + (highGamma ? 5 : 0);
  return { score: Math.max(base + boost, late ? 85 : 0), edge: tight || highGamma ? 18 : 14,
    regime: (tight ? 'Tight market' : highGamma ? 'High GEX' : 'Standard') + (late ? ' · late breakout required' : '') };
}

function upgradeTerminalVisuals() {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return installLayout_(); }
  finally { lock.releaseLock(); }
}

function installLayout_(expected) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const term = ss.getSheetByName(SHEET_NAMES.TERMINAL);
  const chain = ss.getSheetByName(SHEET_NAMES.CHAIN);
  const radar = ss.getSheetByName(SHEET_NAMES.RADAR);
  const tape = ss.getSheetByName(SHEET_NAMES.TAPE);
  const paper = ss.getSheetByName(SHEET_NAMES.PAPER);

  if (!(term && chain && radar && tape && paper)) throw Error('Missing source tabs');
  const before = journalCheck_(ss);
  if (before.raw && !before.distinct) throw Error('No dated exchange ticks found in the tape');
  if (!term.getRange('A4').isPartOfMerge() && !term.getRange('A4:N4').isBlank()) throw Error('Status row in use');
  if (expected && expected !== before.checksum) throw Error('Session changed during the review');
  const report = reportFromSheets_(ss);
  renderPerformance_(ss, report, true);
  rebuildTimeline_(ss, readRows_(tape,3,23));
  if (term) {
    TERMINAL_COL_WIDTHS.forEach((w, idx) => term.setColumnWidth(idx + 1, w));
    term.getRange('N23:N28').setHorizontalAlignment('left');
    const r30 = term.getRange('A30:N30');
    if (!term.getRange('A30').isPartOfMerge()) r30.merge();
    r30.setWrap(true).setVerticalAlignment('middle');
    styleTerminal_(term);
    const cfg = readConfig_(ss);
    setStatusLine_(term, 'PAPER   /   ' + (cfg.paperEnabled ? 'Enabled' : 'Disabled') + '    •    Base score ' +
      cfg.entryThreshold + '    •    Max spread ' + cfg.maxSpreadPct + '%    •    ' + before.distinct +
      ' distinct ticks   /   ' + before.raw + ' records    •    Last session snapshot', false);
  }
  ensureDailyLearnSheet_(ss);
  if (chain) {
    chain.setColumnWidth(5, 125);
    chain.setColumnWidth(33, 125);
  }
  if (radar) {
    renderRadarSectionD_(radar, null, PropertiesService.getScriptProperties(), true);
    const source = radar.getRange('A58');
    const label = source.getDisplayValue();
    if (/^Live Inst Flow/i.test(label)) source.setValue(label.replace(/^Live Inst Flow/i,'Last block report'));
    const original = term.getRange('A30').getDisplayValue();
    if (original.includes('LIVE DECODER')) term.getRange('A30').setValue(original.replace('LIVE DECODER','SAVED DECODER').replace('DEEP NSE INTEL','SAVED NSE CONTEXT'));
    radar.getRange('A2').setValue('A. CONTRACT RANKINGS   /   Relative scores only    •    See TERMINAL for paper eligibility');
    radar.getRange('A4:L15').setVerticalAlignment('middle');
    radar.setRowHeights(4,12,29);
    try {
      // Backfill H29:L51 SpotGamma ladder directly from existing live A31:G51 + TERMINAL metrics (no data reset!)
      radar.getRange('H29:L29').merge().setBackground('#0f172a').setFontColor('#38bdf8').setFontWeight('bold').setFontSize(8);
      radar.getRange('H30:L30')
        .setValues([['GEX Label', 'Short Γ (-)', 'Long Γ (+)', '★ ATM Spot', 'Cum. GEX']])
        .setBackground('#1e293b')
        .setFontColor('#ffffff')
        .setFontWeight('bold')
        .setFontSize(9);
      const rawAG = radar.getRange(31, 1, 21, 7).getValues();
      const ascPairs = rawAG.map((r) => ({ strike: Number(r[0]) || 0, gex: Number(r[5]) || 0 }));
      const parseNum = (v) => {
        const m = String(v || '').replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
        return m ? Number(m[0]) : 0;
      };
      const meta = {};
      if (term) {
        meta.spot = parseNum(term.getRange('B6').getValue());
        meta.atmStrike = parseNum(term.getRange('B8').getValue());
        meta.totalNetGex = parseNum(term.getRange('J7').getValue());
        meta.gammaFlip = parseNum(term.getRange('N7').getValue());
        meta.callWall = parseNum(term.getRange('J8').getValue());
        meta.putWall = parseNum(term.getRange('L8').getValue());
      }
      const ladder = buildGexLadderMatrix_(ascPairs, meta);
      radar.getRange(31, 8, 21, 5).setValues(ladder.rows);
      radar.getRange('H29').setValue(ladder.subtitle);
    } catch (ldErr) {
      throw Error('GEX ladder backfill failed: ' + ldErr);
    }
  }
  styleJournal_(paper);
  ensureTapeCapacity_(tape);
  tape.getRange('A1').setValue('APEX   /   RAW FLOW TAPE     •     Legacy repeats retained for audit     •     Distinct observations on PERFORMANCE');
  const learn = ss.getSheetByName(SHEET_NAMES.LEARN);
  learn.getRange('A1').setValue('APEX   /   SESSION ARCHIVE     •     Rolling five-session calibration     •     P&L before costs');
  learn.getRange('L2').setValue('Gross P&L');
  learn.getRange('N2').setValue('Session notes');
  [105,78,60,75,75,75,75,82,56,51,67,82,212,245].forEach((w,i) => learn.setColumnWidth(i+1,w));
  learn.getRange('A2:N' + Math.max(3,learn.getLastRow())).setWrap(true).setVerticalAlignment('middle');
  if (learn.getLastRow() > 2) learn.setRowHeights(3,learn.getLastRow()-2,56);
  rebuildTerminalCharts_(term, radar, ss.getSheetByName(SHEET_NAMES.PERF));
  SpreadsheetApp.flush();
  const status = layoutStatus_(ss);
  if (status.info.checksum !== before.checksum || status.timeline !== before.distinct) throw Error('Layout integrity check failed');
  return status;
}

/* ========================================================================== */
/* 3. WEB APP ENDPOINTS (CHROME DEBUGGING CDP PUSH + CONFIG SYNC)             */
/* ========================================================================== */

function syncWebAppUrl_(ss) {
  try {
    const url = ScriptApp.getService().getUrl();
    if (!url) return '';
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty(PROP_KEYS.WEBAPP_URL) !== url) {
      props.setProperty(PROP_KEYS.WEBAPP_URL, url);
      const sh = ss.getSheetByName(SHEET_NAMES.CONFIG);
      if (sh) sh.getRange('B16').setValue(url);
    }
    return url;
  } catch (e) {
    return '';
  }
}

function doGet(e) {
  const params = (e && e.parameter) || {};
  const token = String(params.token || '').trim();
  if (!params.action) {
    return jsonResponse_({ ok: true, service: 'APEX NSE Live Option Buyer Terminal', status: 'READY', bridgeVersion: 2, revision: BUILD_ID });
  }
  if (!token || token !== ensureToken_()) {
    return jsonResponse_({ ok: false, error: 'Unauthorized: invalid token' });
  }
  return bridgeRead_(params.action);
}

function bridgeRead_(action) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  syncWebAppUrl_(ss);

  if (action === 'config') {
    const cfg = readConfig_(ss);
    return jsonResponse_({
      ok: true,
      bridgeVersion: 2,
      symbol: cfg.symbol,
      assetType: cfg.assetType,
      expiryMode: cfg.expiryMode,
      lotSizeOverride: cfg.lotSizeOverride,
      scanSymbols: cfg.scanSymbols,
      intervalSec: cfg.intervalSec,
      futIndex: FUT_INDEX_MAP[cfg.symbol] || '',
      spreadsheetUrl: ss.getUrl(),
    });
  }

  if (action === 'state') {
    const state = getSidebarState();
    delete state.config.token;
    return jsonResponse_(state);
  }

  if (action === 'paper') {
    const pSh = ss.getSheetByName(SHEET_NAMES.PAPER);
    const lastR = pSh ? pSh.getLastRow() : 0;
    const summaryRow = pSh ? pSh.getRange('A2:N2').getValues()[0] : [];
    const trades = lastR >= 4 ? pSh.getRange(4, 1, lastR - 3, 14).getValues() : [];
    return jsonResponse_({ ok: true, summary: summaryRow, trades: trades });
  }

  return jsonResponse_({ ok: false, error: 'Unknown action' });
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return jsonResponse_({ ok: false, error: 'Invalid JSON' });
  }
  if (!body || !body.token || body.token !== ensureToken_()) {
    return jsonResponse_({ ok: false, error: 'Unauthorized: invalid token' });
  }
  if (['config', 'state', 'paper'].includes(body.action)) return bridgeRead_(body.action);
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return jsonResponse_({ ok: false, error: 'Lock busy, skipped tick' });
  }

  try {
    if (body.action === 'layoutStatus') return jsonResponse_(layoutStatus_(SpreadsheetApp.getActiveSpreadsheet()));
    if (body.action === 'upgradeCharts') {
      if (body.revision !== BUILD_ID || !body.checksum) return jsonResponse_({ok:false,error:'Review the current layout first'});
      return jsonResponse_(installLayout_(body.checksum));
    }
    if (body.action && body.action !== 'status_heartbeat' && !body.optionChain) {
      return jsonResponse_({ok:false,error:'Unknown action'});
    }
    syncWebAppUrl_(SpreadsheetApp.getActiveSpreadsheet());

    if (body.action === 'status_heartbeat') {
      return jsonResponse_(handleStatusHeartbeat_(body));
    }

    const result = ingestSnapshot_(body, body.source || 'CHROME-CDP');
    if (result.ok && !result.skipped) {
      try { CacheService.getScriptCache().put('APEX_LAST_CDP_MS', String(Date.now()), 300); } catch (ce) {}
    }
    return jsonResponse_(result);
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    lock.releaseLock();
  }
}

function handleStatusHeartbeat_(body) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const term = ss.getSheetByName(SHEET_NAMES.TERMINAL);
  const cfgSh = ss.getSheetByName(SHEET_NAMES.CONFIG);
  const istNowStr = formatIstTime_(new Date());
  if (term) {
    term.getRange('B2').setValue(String(body.statusLabel || 'SLEEPING')).setFontColor('#fbbf24');
    term.getRange('M2:N2').setValues([['FEED MODE',String(body.source || 'AUTO-SCHEDULER')]]);
    term.getRange('A3:E3').setValue(String(body.bannerTitle || '🌙 MARKET CLOSED / AUTO-STANDBY')).setBackground('#1e293b').setFontColor('#fde047');
    term.getRange('F3:N3').setValue(String(body.message || 'Auto-resumes at next NSE session open.'));
  }
  if (cfgSh && body.nextHoliday) {
    cfgSh.getRange('B20').setValue(String(body.nextHoliday));
  }
  if (cfgSh && body.scheduleText) {
    cfgSh.getRange('B19').setValue(String(body.scheduleText));
  }
  try {
    const props = PropertiesService.getScriptProperties();
    const rawLast = props.getProperty(PROP_KEYS.LAST_STATE);
    const parsedLast = rawLast ? JSON.parse(rawLast) : { ok: true, cycle: Number(props.getProperty(PROP_KEYS.CYCLE)) || 0 };
    parsedLast.entryStatus = 'Standby · no new paper entries';
    if (term) setStatusLine_(term, 'PAPER    /    Standby     •     ' + (parsedLast.nseTimestamp ? 'Last verified NSE quote   ' + parsedLast.nseTimestamp : 'Awaiting a verified NSE quote') + '     •     See PERFORMANCE for closed trades', false);
    parsedLast.statusLabel = String(body.statusLabel || 'SLEEPING (OFF)');
    parsedLast.isMarketOpen = false;
    parsedLast.verdict = String(body.bannerTitle || '🌙 MARKET CLOSED — AUTO-OFF');
    parsedLast.verdictReason = String(body.message || 'Auto-resumes at next NSE session open.');
    parsedLast.verdictTone = 'neutral';
    parsedLast.heartbeatAt = istNowStr;
    if (!parsedLast.nseTimestamp) parsedLast.istNowStr = istNowStr;
    parsedLast.source = String(body.source || 'AUTO-SCHEDULER');
    props.setProperty(PROP_KEYS.LAST_STATE, JSON.stringify(parsedLast));
  } catch (stErr) {}
  SpreadsheetApp.flush();
  return { ok: true, heartbeat: true, istNowStr: istNowStr };
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ========================================================================== */
/* 4. DIRECT GAS FETCH (FALLBACK / SIDEBAR / 1-MIN TRIGGER)                   */
/* ========================================================================== */

function getHolidayMap_() {
  const merged = Object.assign({}, NSE_FO_HOLIDAYS);
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(PROP_KEYS.HOLIDAYS_MAP);
    if (raw) {
      const parsed = JSON.parse(raw);
      Object.keys(parsed).forEach((k) => {
        merged[k] = String(parsed[k]);
      });
    }
  } catch (e) {}
  return merged;
}

function saveDynamicHolidays_(holMap) {
  if (!holMap || typeof holMap !== 'object') return;
  try {
    const clean = {};
    Object.keys(holMap).forEach((k) => {
      if (/^\d{4}-\d{2}-\d{2}$/.test(k)) clean[k] = String(holMap[k]);
    });
    if (Object.keys(clean).length) {
      PropertiesService.getScriptProperties().setProperty(PROP_KEYS.HOLIDAYS_MAP, JSON.stringify(clean));
    }
  } catch (e) {}
}

function isMarketOpenStatus_(statusStr) {
  const st = String(statusStr || '').toUpperCase().trim();
  return st === 'OPEN' || st === 'LIVE';
}

function evaluateCloudScheduleIst_(nowDate) {
  const d = nowDate || new Date();
  const ymd = Utilities.formatDate(d, 'Asia/Kolkata', 'yyyy-MM-dd');
  const hhmmss = Number(Utilities.formatDate(d, 'Asia/Kolkata', 'HHmmss'));
  const dow = Number(Utilities.formatDate(d, 'Asia/Kolkata', 'u')); // 1=Mon..7=Sun
  const isWeekend = dow >= 6;
  const holMap = getHolidayMap_();
  const holidayDesc = holMap[ymd] || '';
  const upcoming = Object.keys(holMap).sort().find((k) => k >= ymd);
  const nextHoliday = upcoming ? upcoming + ' (' + holMap[upcoming] + ')' : 'None listed';
  const ghWakeWindow = !holidayDesc && !isWeekend && hhmmss >= 90000 && hhmmss <= 152500;
  const middayHandoff = !holidayDesc && !isWeekend && hhmmss >= 122330 && hhmmss <= 122630;

  if (holidayDesc) {
    return { open: false, eodWindow: false, ghWakeWindow: false, middayHandoff: false, stateKey: 'HOL:' + ymd, statusLabel: 'HOLIDAY OFF', bannerTitle: '🏖️ NSE FO HOLIDAY: ' + holidayDesc, message: 'Cloud trigger sleeping cleanly for NSE holiday.', nextHoliday: nextHoliday };
  }
  if (isWeekend) {
    return { open: false, eodWindow: false, ghWakeWindow: false, middayHandoff: false, stateKey: 'WKND:' + ymd, statusLabel: 'WEEKEND OFF', bannerTitle: '🌙 WEEKEND — AUTO STANDBY', message: 'Cloud trigger sleeping cleanly over weekend.', nextHoliday: nextHoliday };
  }
  if (hhmmss >= 91500 && hhmmss <= 154530) {
    return { open: true, eodWindow: false, ghWakeWindow: ghWakeWindow, middayHandoff: middayHandoff, stateKey: 'LIVE', ymd: ymd, nextHoliday: nextHoliday };
  }
  if (hhmmss > 154530 && hhmmss <= 154730) {
    return { open: true, eodWindow: true, ghWakeWindow: false, middayHandoff: false, stateKey: 'EOD:' + ymd, ymd: ymd, nextHoliday: nextHoliday };
  }
  return { open: false, ymd: ymd, eodWindow: false, ghWakeWindow: ghWakeWindow, middayHandoff: false, stateKey: 'CLOSED:' + ymd + ':' + (hhmmss > 154530), statusLabel: 'SLEEPING (OFF)', bannerTitle: '🌙 MARKET CLOSED — AUTO-OFF', message: 'Auto-resumes 09:15 IST next trading day. Next NSE Holiday: ' + nextHoliday, nextHoliday: nextHoliday };
}

function maybeWakeGitHubStream_(props, queueHandoff) {
  const pat = String(props.getProperty(PROP_KEYS.GH_PAT) || '').trim();
  if (!pat) return { attempted: false, reason: 'no_pat' };
  const lastWakeMs = Number(props.getProperty(PROP_KEYS.GH_WAKE_MS) || 0);
  if (!queueHandoff && lastWakeMs && Date.now() - lastWakeMs < 360000) {
    return { attempted: false, reason: 'cooldown' };
  }
  const repo = String(props.getProperty(PROP_KEYS.GH_REPO) || 'avinashdet-debug/apex-option-buyer-terminal').trim();
  const hdrs = {
    Authorization: 'token ' + pat,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'apex-gas-autowake',
  };
  try {
    const runsResp = UrlFetchApp.fetch(
      'https://api.github.com/repos/' + repo + '/actions/workflows/apex_live_market.yml/runs?branch=main&per_page=20',
      { method: 'get', headers: hdrs, muteHttpExceptions: true }
    );
    if (runsResp.getResponseCode() === 200) {
      const runs = JSON.parse(runsResp.getContentText()).workflow_runs || [];
      const activeRun = runs.find(
        (r) =>
          r.name === 'APEX Live NSE 30s Market Automation (curl_cffi)' &&
          (queueHandoff
            ? (r.status === 'queued' || r.status === 'waiting')
            : (r.status === 'in_progress' || r.status === 'queued' || r.status === 'waiting'))
      );
      if (activeRun) {
        props.setProperty(PROP_KEYS.GH_WAKE_MS, String(Date.now()));
        return { attempted: true, dispatched: false, reason: 'already_active', runId: activeRun.id };
      }
    }
    const dispResp = UrlFetchApp.fetch(
      'https://api.github.com/repos/' + repo + '/actions/workflows/apex_live_market.yml/dispatches',
      {
        method: 'post',
        contentType: 'application/json',
        headers: hdrs,
        payload: JSON.stringify({ ref: 'main', inputs: { mode: 'stream_market_hours' } }),
        muteHttpExceptions: true,
      }
    );
    const code = dispResp.getResponseCode();
    const dispatched = code === 204 || code === 200;
    if (dispatched) props.setProperty(PROP_KEYS.GH_WAKE_MS, String(Date.now()));
    return { attempted: true, dispatched: dispatched, status: code };
  } catch (err) {
    return { attempted: true, dispatched: false, error: String(err && err.message ? err.message : err) };
  }
}

function runDirectGasRefresh(forceRun) {
  // Strict boolean check: GAS time-driven triggers pass a JS event object, which is NOT true
  const isForced = forceRun === true;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  const sched = !isForced ? evaluateCloudScheduleIst_(new Date()) : null;
  // Pre-queue Afternoon GitHub VM before Morning exits at 12:25 IST so handoff takes ~30s instead of 3+ mins
  if (!isForced && sched && sched.middayHandoff && props.getProperty(PROP_KEYS.MIDDAY_HANDOFF_DAY) !== sched.ymd) {
    const mh = maybeWakeGitHubStream_(props, true);
    if (mh && (mh.dispatched || mh.reason === 'already_active')) {
      props.setProperty(PROP_KEYS.MIDDAY_HANDOFF_DAY, sched.ymd);
    }
  }

  // Yield cleanly when curl_cffi / Chrome Debugging feeder pushed within last 120 seconds
  let lastCdp = 0;
  try {
    lastCdp = Number(CacheService.getScriptCache().get('APEX_LAST_CDP_MS') || 0);
    if (!isForced && lastCdp && Date.now() - lastCdp < 120000) {
      return { ok: true, skipped: 'External feeder active' };
    }
  } catch (ce) {}

  let eodYmdPending = '';
  let earlyCfg = null;
  if (!isForced) {
    if (sched.ghWakeWindow && !sched.open && props.getProperty(PROP_KEYS.ACTIVE_SESSION_DAY) !== sched.ymd) {
      const resetLock = LockService.getScriptLock();
      if (!resetLock.tryLock(8000)) return { ok: true, skipped: 'Session update in progress' };
      try {
        if (props.getProperty(PROP_KEYS.ACTIVE_SESSION_DAY) !== sched.ymd) startFreshDaySession_(sched.ymd);
      } finally {
        resetLock.releaseLock();
      }
    }
    if (sched.ghWakeWindow && (!lastCdp || Date.now() - lastCdp >= 120000)) {
      const wake = maybeWakeGitHubStream_(props);
      if (wake && (wake.dispatched || wake.reason === 'already_active' || wake.reason === 'cooldown')) {
        if (!sched.open) {
          handleStatusHeartbeat_({
            source: 'GAS-GH-AUTOWAKE',
            statusLabel: 'PRE-OPEN ARM',
            bannerTitle: '⏱️ PRE-OPEN — AUTO-WAKING CLOUD FEEDER',
            message: 'GitHub Actions cloud feeder armed for 09:15:00 IST. Next NSE Holiday: ' + sched.nextHoliday,
            nextHoliday: sched.nextHoliday,
            scheduleText: '09:15-15:45 IST (expiring index 15:30)',
          });
          props.deleteProperty('APEX_CLOUD_OFF_KEY');
          return { ok: true, ghWake: wake };
        }
        earlyCfg = readConfig_(ss);
        if (!earlyCfg.cloudRelayUrl) {
          return { ok: true, ghWake: wake };
        }
      }
    }
    if (!sched.open) {
      const prevOff = props.getProperty('APEX_CLOUD_OFF_KEY') || '';
      if (prevOff !== sched.stateKey) {
        handleStatusHeartbeat_({
          source: 'GAS-CLOUD-AUTO',
          statusLabel: sched.statusLabel,
          bannerTitle: sched.bannerTitle,
          message: sched.message,
          nextHoliday: sched.nextHoliday,
          scheduleText: '09:15-15:45 IST (expiring index 15:30)',
        });
        props.setProperty('APEX_CLOUD_OFF_KEY', sched.stateKey);
      }
      return { ok: true, skipped: sched.statusLabel };
    }
    if (sched.eodWindow) {
      const eodDone = props.getProperty('APEX_CLOUD_EOD_DAY') || '';
      if (eodDone === sched.ymd) return { ok: true, skipped: 'EOD already captured' };
      eodYmdPending = sched.ymd;
    }
    props.deleteProperty('APEX_CLOUD_OFF_KEY');
  }

  let bundle;
  let sourceLabel = 'GAS-DIRECT';
  try {
    const cfg = earlyCfg || readConfig_(ss);
    // Network fetch runs OUTSIDE ScriptLock so timeouts never block live pushes
    if (cfg.cloudRelayUrl && cfg.cloudRelayUrl.indexOf('http') === 0) {
      sourceLabel = 'CLOUD-RELAY-CURL';
      bundle = fetchFromCurlRelay_(cfg);
    } else {
      bundle = fetchNseFromGas_(cfg);
    }
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    updateErrorBanner_(msg);
    return { ok: false, error: msg };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(8000)) {
    return { ok: false, error: 'Another update is in progress' };
  }
  try {
    const res = ingestSnapshot_(bundle, sourceLabel);
    if (res && res.ok && eodYmdPending) {
      props.setProperty('APEX_CLOUD_EOD_DAY', eodYmdPending);
    }
    return res;
  } finally {
    lock.releaseLock();
  }
}

function fetchFromCurlRelay_(cfg) {
  const rawBase = String(cfg.cloudRelayUrl || '').trim();
  if (!/^https:\/\//i.test(rawBase)) throw new Error('Cloud Relay URL must use HTTPS');
  const qIdx = rawBase.indexOf('?');
  let pathPart = (qIdx >= 0 ? rawBase.slice(0, qIdx) : rawBase).replace(/\/+$/, '');
  const queryPart = qIdx >= 0 ? rawBase.slice(qIdx) : '';
  if (!/\/bundle$/i.test(pathPart)) {
    pathPart += '/bundle';
  }
  const url =
    pathPart +
    (queryPart ? queryPart + '&' : '?') +
    'symbol=' + encodeURIComponent(cfg.symbol) +
    '&assetType=' + encodeURIComponent(cfg.assetType) +
    '&expiryMode=' + encodeURIComponent(cfg.expiryMode) +
    '&scan=' + encodeURIComponent((cfg.scanSymbols || []).join(','));
  const resp = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { 'X-Apex-Token': cfg.token },
    followRedirects: false,
    muteHttpExceptions: true,
  });
  if (resp.getResponseCode() !== 200) {
    throw new Error('Cloud Relay HTTP ' + resp.getResponseCode() + ': ' + resp.getContentText().slice(0, 140));
  }
  const bundle = JSON.parse(resp.getContentText());
  if (!bundle || bundle.ok === false) {
    throw new Error('Cloud Relay error: ' + ((bundle && bundle.error) || 'Empty payload'));
  }
  return bundle;
}

function fetchNseFromGas_(cfg) {
  const baseHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-IN,en;q=0.9',
    Referer: 'https://www.nseindia.in/option-chain',
  };

  let cookieJar = cfg.cookieHeader || '';
  if (!cookieJar) {
    const warmResp = UrlFetchApp.fetch('https://www.nseindia.in/option-chain', {
      method: 'get',
      headers: {
        'User-Agent': baseHeaders['User-Agent'],
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-IN,en;q=0.9',
      },
      muteHttpExceptions: true,
      followRedirects: true,
    });
    const hdrs = warmResp.getAllHeaders();
    const setCookies = hdrs['Set-Cookie'] || hdrs['set-cookie'];
    if (setCookies) {
      const arr = Array.isArray(setCookies) ? setCookies : [setCookies];
      cookieJar = arr.map((c) => String(c).split(';')[0]).join('; ');
    }
  }

  const apiHeaders = Object.assign({}, baseHeaders);
  if (cookieJar) apiHeaders.Cookie = cookieJar;

  const contractRes = UrlFetchApp.fetch(
    'https://www.nseindia.in/api/option-chain-contract-info?symbol=' + encodeURIComponent(cfg.symbol),
    { method: 'get', headers: apiHeaders, muteHttpExceptions: true }
  );
  if (contractRes.getResponseCode() !== 200) {
    throw new Error(
      'NSE blocked GAS cloud IP (HTTP ' +
        contractRes.getResponseCode() +
        '). Run Chrome Debugging Feeder (apex_cdp_feeder.py) for Akamai-proof 30s live updates.'
    );
  }
  const contractInfo = JSON.parse(contractRes.getContentText());
  const expiries = contractInfo.expiryDates || [];
  const expiry =
    cfg.expiryMode && cfg.expiryMode !== 'AUTO_NEAREST' && expiries.indexOf(cfg.expiryMode) >= 0
      ? cfg.expiryMode
      : expiries[0];

  if (!expiry) throw new Error('No expiryDates returned from NSE contract-info for ' + cfg.symbol);

  const ocUrl =
    'https://www.nseindia.in/api/option-chain-v3?type=' +
    encodeURIComponent(cfg.assetType) +
    '&symbol=' +
    encodeURIComponent(cfg.symbol) +
    '&expiry=' +
    encodeURIComponent(expiry);

  const reqs = [
    { url: ocUrl, method: 'get', headers: apiHeaders, muteHttpExceptions: true },
    { url: 'https://www.nseindia.in/api/allIndices', method: 'get', headers: apiHeaders, muteHttpExceptions: true },
    { url: 'https://www.nseindia.in/api/marketStatus', method: 'get', headers: apiHeaders, muteHttpExceptions: true },
  ];
  const futIdx = FUT_INDEX_MAP[cfg.symbol];
  if (futIdx) {
    reqs.push({
      url: 'https://www.nseindia.in/api/liveEquity-derivatives?index=' + encodeURIComponent(futIdx),
      method: 'get',
      headers: apiHeaders,
      muteHttpExceptions: true,
    });
  }

  const resps = UrlFetchApp.fetchAll(reqs);
  if (resps[0].getResponseCode() !== 200) {
    throw new Error('Option Chain v3 HTTP ' + resps[0].getResponseCode() + ' from GAS IP — use Chrome CDP Feeder.');
  }

  return {
    symbol: cfg.symbol,
    assetType: cfg.assetType,
    expiry: expiry,
    contractInfo: contractInfo,
    optionChain: JSON.parse(resps[0].getContentText()),
    allIndices: resps[1].getResponseCode() === 200 ? JSON.parse(resps[1].getContentText()) : null,
    marketStatus: resps[2].getResponseCode() === 200 ? JSON.parse(resps[2].getContentText()) : null,
    futures: resps[3] && resps[3].getResponseCode() === 200 ? JSON.parse(resps[3].getContentText()) : null,
    scanSummaries: [],
  };
}

function updateErrorBanner_(msg) {
  try {
    const lastCdp = Number(CacheService.getScriptCache().get('APEX_LAST_CDP_MS') || 0);
    if (lastCdp && Date.now() - lastCdp < 180000) return;
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sh = ss.getSheetByName(SHEET_NAMES.TERMINAL);
    if (!sh) return;
    sh.getRange('B2').setValue('ALERT').setFontColor('#f87171');
    sh.getRange('A3:E3').setValue('⚠️ DATA REFRESH ERROR').setBackground('#7f1d1d').setFontColor('#fecaca');
    sh.getRange('F3:N3').setValue(msg.slice(0, 240));
  } catch (e) {}
}

function enableBackgroundTrigger(silent) {
  disableBackgroundTrigger(true);
  ScriptApp.newTrigger('runDirectGasRefresh').timeBased().everyMinutes(1).create();
  if (!silent) {
    try {
      SpreadsheetApp.getUi().alert(
        '1-Minute Cloud Auto-Trigger Enabled.\n\nRuns completely in Google Cloud (laptop OFF) with auto-ON at 09:05 IST (GitHub Auto-Wake), auto-OFF at 15:45 IST, and NSE Holiday skipping.\nSet Cloud Relay URL in CONFIG!B21 or Cloud Auto-Wake PAT for zero-block cloud automation.'
      );
    } catch (e) {}
  }
}

function disableBackgroundTrigger(silent) {
  ScriptApp.getProjectTriggers().forEach((tr) => {
    if (tr.getHandlerFunction() === 'runDirectGasRefresh') {
      ScriptApp.deleteTrigger(tr);
    }
  });
  if (!silent) {
    try { SpreadsheetApp.getUi().alert('Background trigger disabled.'); } catch (e) {}
  }
}

function stopAllTriggers() {
  disableBackgroundTrigger(true);
  return { ok: true, message: 'All background triggers stopped.' };
}

/* ========================================================================== */
/* 5. CORE QUANTITATIVE OPTION BUYER ENGINE                                   */
/* ========================================================================== */

// Called under the script lock for both pushed and locally fetched bundles.
// Do not roll the day, update signals or append a row for a retry or a late response.
function ingestSnapshot_(payload, sourceLabel) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const cfg = readConfig_(ss);
  const now = new Date();
  const sched = evaluateCloudScheduleIst_(now);
  const props = PropertiesService.getScriptProperties();
  const prev = JSON.parse(props.getProperty(PROP_KEYS.LAST_STATE) || 'null');
  const check = validateSnapshot_(payload, cfg, now, prev, sched.eodWindow);
  if (!check.ok || check.skipped) {
    if (!check.ok && sched.open) updateErrorBanner_(check.error);
    return check;
  }
  return processIncomingSnapshot_(payload, sourceLabel, cfg);
}

// Compare what the Python client read before trimming with the exact contract
// the terminal will render. Copy only known values into the persisted state.
function matchSourceQuote_(payload, rows, records) {
  const q = payload.sourceQuote;
  if (!q) return null;
  const spot = Number(records.underlyingValue);
  const strikes = rows.map(r => Number(r.strikePrice)).sort((a,b) => a-b);
  const strike = strikes[findClosestIndex_(strikes, spot)];
  const atm = rows.find(r => Number(r.strikePrice) === strike);
  if (!atm || !atm.CE || !atm.PE) return null;
  const call = Number(atm.CE.lastPrice), put = Number(atm.PE.lastPrice);
  const total = premiumSum_(call, put);
  const ageMs = q.receivedMs - parseNseTimestamp_(records.timestamp);
  if (q.symbol !== payload.symbol || q.expiry !== payload.expiry || q.timestamp !== records.timestamp ||
      !Number.isSafeInteger(q.receivedMs) || q.ageMs !== ageMs || ageMs < 0 ||
      !(spot > 0 && total > 0) || q.spot !== spot || q.strike !== strike ||
      q.call !== call || q.put !== put || q.total !== total) return null;
  return {symbol:q.symbol, expiry:q.expiry, timestamp:q.timestamp, receivedMs:q.receivedMs,
    ageMs, spot, strike, call, put, total};
}

// Daily reports follow their own publication dates. Intraday inputs must be
// observed in this session, at or before the primary chain, and within 3 minutes.
function asOfInput_(input, quote, field) {
  if (!input) return null;
  const raw = String(input[field || 'timestamp'] || '');
  const ts = parseNseTimestamp_(/ \d{2}:\d{2}$/.test(raw) ? raw + ':00' : raw);
  const tick = parseNseTimestamp_(quote);
  // A minute stamp can describe any second of that minute.
  const upper = ts + (/ \d{2}:\d{2}$/.test(raw) ? 59000 : 0);
  return ts && tick && sessionDate_(raw) === sessionDate_(quote) && upper <= tick && tick - ts <= 180000 ? input : null;
}

// The underlyingValue embedded in an option chain can change while NSE
// retains the same options timestamp. Use the chart to check strike identity.
// This never changes the reported spot, selected premiums, or a position exit.
function confirmNiftyAtm_(chart, timestamp, strikes, idx) {
  const range = chart && chart.tickRange;
  if (!chart || chart.index !== 'NIFTY 50' || chart.timestamp !== timestamp ||
      !(chart.tickCount > 0) || !Array.isArray(range) || range.length !== 2 ||
      !range.every(v => Number.isFinite(v) && v > 0) || range[0] > range[1]) {
    return {confirmed:false, reason:'Waiting for NIFTY index prints at the option timestamp'};
  }
  const [low, high] = range;
  const strike = strikes[idx];
  const confirmed = (idx === 0 || 2 * low > strikes[idx-1] + strike) &&
    (idx === strikes.length - 1 || 2 * high < strike + strikes[idx+1]);
  const bounds = low.toFixed(2) + '–' + high.toFixed(2);
  return {confirmed, low, high, count:chart.tickCount,
    reason:confirmed ? 'NIFTY index ' + bounds + ' confirms ATM ' + strike :
      'Index ' + bounds + ' does not confirm chain ATM ' + strike + ' at this second'};
}

function expiryTotals_(rows, filtered, spot) {
  const strikes = new Set();
  const stats = {strikes:rows.length, ce:0, pe:0, ceChange:0, peChange:0, ceVol:0, peVol:0};
  for (const row of rows) {
    const k = Number(row.strikePrice);
    if (!Number.isFinite(k) || strikes.has(k) || (!row.CE && !row.PE)) return null;
    strikes.add(k);
    for (const side of ['CE','PE']) {
      const leg = row[side];
      if (!leg) continue;
      if ((leg.strikePrice != null && Number(leg.strikePrice) !== k) ||
          (leg.optionType && leg.optionType !== side) ||
          (leg.underlyingValue != null && Number(leg.underlyingValue) !== spot)) return null;
      const prefix = side.toLowerCase();
      const raw = [leg.openInterest,leg.changeinOpenInterest,leg.totalTradedVolume];
      if (raw.some(x => x == null || x === '')) return null;
      const values = raw.map(Number);
      if (!values.every(Number.isFinite) || values[0] < 0 || values[2] < 0) return null;
      stats[prefix] += values[0];
      stats[prefix+'Change'] += values[1];
      stats[prefix+'Vol'] += values[2];
    }
  }
  for (const side of ['CE','PE']) {
    const sums = filtered && filtered[side];
    if (!sums || sums.totOI == null || sums.totVol == null || Number(sums.totOI) !== stats[side.toLowerCase()] ||
        Number(sums.totVol) !== stats[side.toLowerCase()+'Vol']) return null;
  }
  return stats;
}

function validateSnapshot_(payload, cfg, now, prev, eodWindow) {
  const oc = payload.optionChain || {};
  const records = oc.records || {};
  const rows = oc.filtered && oc.filtered.data && oc.filtered.data.length ? oc.filtered.data : records.data;
  const symbol = String(payload.symbol || '').trim().toUpperCase();
  const expiry = String(payload.expiry || '');
  const expiries = (payload.contractInfo && payload.contractInfo.expiryDates) || records.expiryDates || [];
  const selected = expiries.includes(cfg.expiryMode) ? cfg.expiryMode : expiries[0];
  if (symbol !== cfg.symbol || (selected && expiry !== selected)) {
    return { ok: true, skipped: 'Configuration changed during fetch' };
  }
  const tickMs = parseNseTimestamp_(records.timestamp);
  const expiryMs = parseNseTimestamp_(expiry + ' 15:30:00');
  if (!tickMs || !expiryMs || !Array.isArray(rows) || !rows.length ||
      rows.some((r) => !r || !(Number(r.strikePrice) > 0) ||
        [r.CE, r.PE].some((leg) => leg && ((leg.expiryDate && parseNseTimestamp_(leg.expiryDate + ' 15:30:00') !== expiryMs) ||
          (leg.underlying && leg.underlying !== symbol)))) ||
      !(Number(records.underlyingValue) > 0 || extractSpotFromRows_(rows) > 0)) {
    return { ok: false, error: 'Incomplete option chain, expiry or NSE timestamp' };
  }
  const istDay = (ms) => Math.floor((ms + 19800000) / 86400000);
  const wallMs = (tickMs + 19800000) % 86400000;
  const indexExpiry = /^ind/i.test(cfg.assetType || payload.assetType || '') && istDay(tickMs) === istDay(expiryMs);
  if (wallMs < 33300000 || wallMs > (indexExpiry ? 55800000 : 56700000)) {
    return { ok:true, skipped:'Outside NSE contract trading hours' };
  }
  const age = now.getTime() - tickMs;
  if (istDay(tickMs) !== istDay(now.getTime()) || istDay(expiryMs) < istDay(tickMs) ||
      age < 0 || age > (eodWindow ? 300000 : 180000)) {
    return { ok: false, error: 'Stale or future NSE tick' };
  }
  if (prev && prev.symbol === symbol && prev.expiry === expiry) {
    const previousMs = parseNseTimestamp_(prev.nseTimestamp);
    if (previousMs && tickMs <= previousMs) {
      return { ok: true, skipped: tickMs === previousMs ? 'Duplicate NSE tick' : 'Out-of-order NSE tick', cycle: prev.cycle };
    }
  }
  if (!resolveLotSize_(symbol, cfg.lotSizeOverride, payload.lotSize)) {
    return { ok: false, error: 'Missing contract lot size. Check NSE lot data or set Lot Size Override.' };
  }
  const totals = expiryTotals_(rows, oc.filtered, Number(records.underlyingValue) || extractSpotFromRows_(rows));
  if (!totals) return { ok:false, error:'Incomplete NSE expiry totals or inconsistent strikes' };
  payload.verifiedTotals = totals;
  if (payload.sourceQuote || payload.source === 'CFFI-LIVE') {
    const checked = matchSourceQuote_(payload, rows, records);
    if (!checked || checked.receivedMs > now.getTime() + 2000) {
      return { ok:false, error:'NSE timestamp or ATM quote mismatch' };
    }
    payload.sourceQuote = checked;
  }
  return { ok: true };
}

function processIncomingSnapshot_(payload, sourceLabel, cfg) {
  const tStart = Date.now();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(SHEET_NAMES.TERMINAL)) {
    if (ss.getSheetByName(SHEET_NAMES.TAPE) || ss.getSheetByName(SHEET_NAMES.PAPER)) {
      throw new Error('Missing TERMINAL tab. Restore it before refreshing to preserve session data.');
    }
    initializeTerminal();
  }

  const props = PropertiesService.getScriptProperties();
  const todayIst = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
  if (props.getProperty(PROP_KEYS.ACTIVE_SESSION_DAY) !== todayIst) {
    startFreshDaySession_(todayIst);
  }
  const migrated = ensureTickLayout_(ss, props);
  const oc = payload.optionChain || {};
  const records = oc.records || {};
  const filtered = oc.filtered || {};
  const rowsRaw = filtered.data && filtered.data.length ? filtered.data : records.data || [];

  if (!rowsRaw.length) {
    throw new Error('Empty option chain rows in payload for ' + (payload.symbol || cfg.symbol));
  }

  const symbol = String(payload.symbol || cfg.symbol).toUpperCase();
  const expiry = String(payload.expiry || (records.expiryDates && records.expiryDates[0]) || rowsRaw[0].expiryDates || '--');
  const expiries = (payload.contractInfo && payload.contractInfo.expiryDates) || records.expiryDates || [expiry];
  props.setProperty(PROP_KEYS.EXPIRIES, JSON.stringify(expiries.slice(0, 10)));

  // Sync dynamic 2027+ FO holiday master when pushed by feeder
  if (payload.foHolidays) {
    saveDynamicHolidays_(payload.foHolidays);
  }

  // Spot price
  const spot = Number(records.underlyingValue) || extractSpotFromRows_(rowsRaw);
  const nseTimestamp = String(records.timestamp);

  const lotSize = resolveLotSize_(symbol, cfg.lotSizeOverride, payload.lotSize);
  const fdata = asOfInput_(payload.futures, nseTimestamp);
  const futObj = extractFutures_(fdata, spot, lotSize, symbol, nseTimestamp);

  // India VIX & Constituent/Market Breadth
  const indices = asOfInput_(payload.allIndices, nseTimestamp);
  const members = asOfInput_(payload.constituents, nseTimestamp);
  const indicesInfo = extractIndicesInfo_(indices, members);

  // Market status & GIFT Nifty
  const mktInfo = extractMarketStatus_(payload.marketStatus, payload.giftNifty, nseTimestamp, fdata);

  // Deep NSE v14+v28 telemetry (Exchange IV-VWAP/Vanna/Charm/Volga/Zomma, 1s Chart ORB/ER, VIX 5m, PreOpen F&O, RV%/MWPL%, OI Spurts, Smart Money)
  const greekSummary = asOfInput_(payload.greekSummary, nseTimestamp, 'ts');
  const greekLookup = greekSummary ? payload.greekLookup || {} : {};
  const chartMetrics = asOfInput_(payload.chartMetrics, nseTimestamp);
  const vixMetrics = asOfInput_(payload.vixMetrics, nseTimestamp);
  const preOpenFo = payload.preOpenFo && sessionDate_(payload.preOpenFo.timestamp) === todayIst ? payload.preOpenFo : null;
  const rvDay = sessionDate_(payload.rvAsOf);
  const rvPct = rvDay && rvDay <= todayIst && payload.rvPct > 0 ? Number(payload.rvPct) : null;
  const mwpl = payload.mwpl && sessionDate_(payload.mwpl.asOf) && sessionDate_(payload.mwpl.asOf) <= todayIst ? payload.mwpl : null;
  const contracts = asOfInput_(payload.oiSpurts, nseTimestamp, 'ts');
  const underlying = asOfInput_(contracts && contracts.underlying, nseTimestamp);
  const oiSpurts = contracts ? Object.assign({}, contracts, {underlying}) : null;
  const smartMoney = extractSmartMoney_(payload.smartMoney);
  if (sessionDate_(payload.smartMoney && payload.smartMoney.banDate) !== todayIst) {
    smartMoney.inBan = false;
    smartMoney.banList = [];
  }
  const scans = (payload.scanSummaries || []).filter(s => asOfInput_(s, nseTimestamp));
  const inputAudit = {totals:payload.verifiedTotals, rvDay, mwplDay:mwpl ? mwpl.asOf : null,
    times:{gift:mktInfo.giftTime || null, futures:fdata && fdata.timestamp, breadth:members && members.timestamp, indices:indices && indices.timestamp,
      greeks:greekSummary && greekSummary.ts, spurts:oiSpurts && oiSpurts.ts, underlyingOI:underlying && underlying.timestamp,
      chart:chartMetrics && chartMetrics.timestamp, vix:vixMetrics && vixMetrics.timestamp},
    scans:scans.map(s => ({symbol:s.symbol, expiry:s.expiry, timestamp:s.timestamp}))};
  const liveInstFlow = payload.liveInstFlow && typeof payload.liveInstFlow === 'object' ? payload.liveInstFlow : null;
  const blockStatus = classifyBlocks_(liveInstFlow, nseTimestamp);

  // Exact time to expiry in years & minutes
  const tte = computeTimeToExpiry_(expiry, nseTimestamp);

  // Sort strikes and locate ATM
  const sortedRows = rowsRaw.slice().sort((a, b) => Number(a.strikePrice) - Number(b.strikePrice));
  const strikeList = sortedRows.map((r) => Number(r.strikePrice));
  const atmIdx = findClosestIndex_(strikeList, spot);
  const atmStrike = strikeList[atmIdx];
  const indexCheck = symbol === 'NIFTY' ? confirmNiftyAtm_(chartMetrics, nseTimestamp, strikeList, atmIdx) : null;
  if (indexCheck) inputAudit.indexCheck = indexCheck;
  // Preserve source clocks for comparison without allowing arbitrary payload keys into state.
  const chosen = payload.chainSource;
  const hosts = ['www.nseindia.in', 'www.nseindia.com'];
  if (chosen && hosts.includes(chosen.selected) && chosen.publications) {
    const publications = {};
    for (const host of hosts) {
      const stamp = chosen.publications[host];
      if (parseNseTimestamp_(stamp)) publications[host] = stamp;
    }
    inputAudit.chainSource = {selected:chosen.selected, publications};
  }
  const observed = payload.entryIndex;
  const entryIndex = symbol === 'NIFTY' && observed && parseNseTimestamp_(observed.timestamp) ?
    {timestamp:observed.timestamp, low:Number(observed.low), high:Number(observed.high), count:Number(observed.count)} : null;
  inputAudit.entry = {limitMs:MAX_ENTRY_AGE_MS, latestIndex:entryIndex, entered:false};
  const atmRow = sortedRows[atmIdx] || {};
  const atmCe = atmRow.CE || {};
  const atmPe = atmRow.PE || {};
  const atmStraddle = premiumSum_(atmCe.lastPrice, atmPe.lastPrice);
  const syntheticSpot =
    atmCe.lastPrice > 0 && atmPe.lastPrice > 0 ? atmStrike + Number(atmCe.lastPrice) - Number(atmPe.lastPrice) : spot;

  const tickMs = parseNseTimestamp_(nseTimestamp);
  const history = exchangeHistory_(loadHistoryCache_(symbol), expiry, todayIst, tickMs);
  const prevSnap = history.length ? history[history.length - 1] : null;
  const snap5m = findSnapshotAge_(history.filter(h => h.strikes), tickMs, 300000, 90000);
  const snap15m = findSnapshotAge_(history, tickMs, 900000, 120000);

  // Use exact option-parity synthetic forward for this expiry (NEVER far-month futures!)
  // With synthetic forward F = K + CE - PE, Black-76 uses r = 0 so ATM Delta = ~0.50 accurately!
  const S_eff = syntheticSpot > 0 && Math.abs(syntheticSpot - spot) <= spot * 0.015 ? syntheticSpot : spot;
  const rRate = S_eff === syntheticSpot ? 0 : cfg.riskFreeRate;

  const hasTotalOi = (side) => side && side.totOI != null && side.totOI !== '' && Number.isFinite(Number(side.totOI));
  const hasCeTotal = hasTotalOi(filtered.CE);
  const hasPeTotal = hasTotalOi(filtered.PE);
  let totalCeOi = hasCeTotal ? Number(filtered.CE.totOI) : 0;
  let totalPeOi = hasPeTotal ? Number(filtered.PE.totOI) : 0;
  let totalCeChgOi = 0;
  let totalPeChgOi = 0;
  let totalNetGex = 0;
  let callWall = { strike: 0, oi: -1 };
  let putWall = { strike: 0, oi: -1 };
  let callChgWall = { strike: 0, chgOi: -Infinity };
  let putChgWall = { strike: 0, chgOi: -Infinity };

  const atmIv = atmVolatilities_(atmCe, atmPe, S_eff, atmStrike, tte.years, rRate);
  const fallbackCeIv = atmIv.ce, fallbackPeIv = atmIv.pe;

  const spurtTags = (oiSpurts && oiSpurts.strikeTags) || {};
  const enriched = sortedRows.map((row) => {
    const K = Number(row.strikePrice);
    const kStr = String(K);
    const prevK = prevSnap && prevSnap.strikes ? prevSnap.strikes[kStr] : null;
    const prev5K = snap5m && snap5m.strikes ? snap5m.strikes[kStr] : null;
    const ce = analyzeLeg_(
      row.CE, 'CE', K, spot, S_eff, tte.years, rRate, lotSize,
      unpackHistLeg_(prevK, 'ce'), fallbackCeIv, unpackHistLeg_(prev5K, 'ce'),
      greekLookup[kStr + '_CE'] || null, spurtTags[kStr + '_CE'] || null
    );
    const pe = analyzeLeg_(
      row.PE, 'PE', K, spot, S_eff, tte.years, rRate, lotSize,
      unpackHistLeg_(prevK, 'pe'), fallbackPeIv, unpackHistLeg_(prev5K, 'pe'),
      greekLookup[kStr + '_PE'] || null, spurtTags[kStr + '_PE'] || null
    );

    if (!hasCeTotal) totalCeOi += ce.oi;
    if (!hasPeTotal) totalPeOi += pe.oi;
    totalCeChgOi += ce.chgOi;
    totalPeChgOi += pe.chgOi;

    const netGexStrike = ce.gexCr + pe.gexCr;
    totalNetGex += netGexStrike;

    if (K >= spot * 0.96 && ce.oi > callWall.oi) callWall = { strike: K, oi: ce.oi };
    if (K <= spot * 1.04 && pe.oi > putWall.oi) putWall = { strike: K, oi: pe.oi };
    if (K >= spot * 0.96 && ce.chgOi > callChgWall.chgOi) callChgWall = { strike: K, chgOi: ce.chgOi };
    if (K <= spot * 1.04 && pe.chgOi > putChgWall.chgOi) putChgWall = { strike: K, chgOi: pe.chgOi };

    const straddleLtp = premiumSum_(ce.ltp, pe.ltp);
    const strikePcr = ce.oi > 0 ? pe.oi / ce.oi : 0;

    return {
      strike: K,
      ce: ce,
      pe: pe,
      straddleLtp: straddleLtp,
      netGexCr: netGexStrike,
      strikePcr: strikePcr,
    };
  });

  // Max Pain & Zero-GEX Flip
  const maxPain = computeMaxPain_(enriched);
  const gammaFlip = computeGammaFlip_(enriched, spot);

  // PCR for the entire selected expiry
  const pcrOi = totalCeOi > 0 ? totalPeOi / totalCeOi : 0;
  // A ratio of additions is undefined when calls unwind or the call denominator is too small.
  const pcrChgOi = totalCeChgOi >= 1000 && totalPeChgOi >= 0 ? totalPeChgOi / totalCeChgOi : null;

  // ATM implied move (1-SD straddle approximation)
  const impliedMovePts = atmStraddle * 0.85;
  const impliedMovePct = spot > 0 ? (impliedMovePts / spot) * 100 : 0;

  // Near-ATM subset (ATM +- 6 strikes) for buyer microstructure
  const nearStart = Math.max(0, atmIdx - 6);
  const nearEnd = Math.min(enriched.length - 1, atmIdx + 6);
  const nearSlice = enriched.slice(nearStart, nearEnd + 1);

  // Wall migration detector (e.g., Put Wall rolling higher = bullish floor!)
  const wallPrevRaw = props.getProperty(PROP_KEYS.LAST_WALLS);
  const wallPrev = wallPrevRaw ? JSON.parse(wallPrevRaw) : null;
  let wallAlert = '';
  let wallShiftBias = 0;
  if (wallPrev && wallPrev.fullChain && wallPrev.symbol === symbol && wallPrev.expiry === expiry) {
    if (putWall.strike > wallPrev.putWall) {
      wallAlert += 'PUT WALL ↑' + wallPrev.putWall + '→' + putWall.strike + ' ';
      wallShiftBias += 8;
    } else if (putWall.strike < wallPrev.putWall) {
      wallAlert += 'PUT WALL ↓' + wallPrev.putWall + '→' + putWall.strike + ' ';
      wallShiftBias -= 8;
    }
    if (callWall.strike > wallPrev.callWall) {
      wallAlert += 'CALL WALL ↑' + wallPrev.callWall + '→' + callWall.strike;
      wallShiftBias += 6;
    } else if (callWall.strike < wallPrev.callWall) {
      wallAlert += 'CALL WALL ↓' + wallPrev.callWall + '→' + callWall.strike;
      wallShiftBias -= 6;
    }
  }
  props.setProperty(PROP_KEYS.LAST_WALLS, JSON.stringify({ symbol, expiry, fullChain:true, callWall: callWall.strike, putWall: putWall.strike }));

  const avgAtmIv = 0.5 * ((Number(fallbackCeIv) || 0) + (Number(fallbackPeIv) || 0));

  // Distinct-tick + 5m + 15m aggregate deltas from verified chains
  const hasMappedFut = Boolean(FUT_INDEX_MAP[symbol]);
  const isValidLiveChain = spot > 0 && atmStraddle > 0 && avgAtmIv > 0;
  const missingFuture = hasMappedFut && !(futObj.ltp > 0);
  const isFreshNseTick = isValidLiveChain && (!prevSnap || tickMs > prevSnap.tsMs);
  let dayOpenSpot = chartMetrics && chartMetrics.sessionOpen > 0 ? Number(chartMetrics.sessionOpen) : 0;
  if (!dayOpenSpot) {
    try {
      const rawOpen = props.getProperty(PROP_KEYS.DAY_OPEN_SPOT);
      const parsedOpen = rawOpen ? JSON.parse(rawOpen) : null;
      if (parsedOpen && parsedOpen.symbol === symbol && parsedOpen.ymd === todayIst && parsedOpen.spot > 0) {
        dayOpenSpot = parsedOpen.spot;
      } else {
        dayOpenSpot = history.length && history[0].spot > 0 ? history[0].spot : spot;
        if (dayOpenSpot > 0) {
          props.setProperty(PROP_KEYS.DAY_OPEN_SPOT, JSON.stringify({ symbol: symbol, ymd: todayIst, spot: dayOpenSpot }));
        }
      }
    } catch (doErr) {
      dayOpenSpot = history.length && history[0].spot > 0 ? history[0].spot : spot;
    }
  }
  const adaptiveParams = getAdaptiveParams_(props);
  // Old tape rows used one decimal. At the release boundary compare with
  // the recorded total. A cache miss may also use the last confirmed row.
  let displayPrev = prevSnap;
  if (migrated || !prevSnap) {
    const tape = ss.getSheetByName(SHEET_NAMES.TAPE);
    const last = tape.getLastRow();
    const prior = JSON.parse(props.getProperty(PROP_KEYS.LAST_STATE) || '{}');
    if (last >= 3 && prior.symbol === symbol && prior.expiry === expiry) {
      const saved = tapeQuote_(tape.getRange(last,1,1,10).getValues()[0]);
      if (saved.symbol === symbol && saved.tsMs === parseNseTimestamp_(prior.nseTimestamp) &&
          sessionDate_(prior.nseTimestamp) === todayIst) displayPrev = saved;
    }
  }
  const change = tickChange_({tsMs:tickMs, spot, atmStrike, atmStraddle}, displayPrev);
  const dSpotTick = change.spot;
  const dSpot5m = snap5m ? spot - snap5m.spot : null;
  const dSpot15m = snap15m ? spot - snap15m.spot : null;
  const dFutTick = prevSnap && futObj.ltp > 0 && prevSnap.futLtp > 0 ? futObj.ltp - prevSnap.futLtp : null;
  // The screen and tape compare successive actual ATM totals. Strategy windows
  // compare the current strike against the same pair, never across a strike roll.
  const dStraddleTick = sameStrikeChange_(atmStrike, atmStraddle, prevSnap);
  const dStraddle5m = sameStrikeChange_(atmStrike, atmStraddle, snap5m);
  const d15 = sameStrikeChange_(atmStrike, atmStraddle, snap15m);
  const dStraddle15mPct = d15 == null ? null : d15 / (atmStraddle - d15) * 100;
  const currNetChgOi = totalPeChgOi - totalCeChgOi;
  const dNetChgOiTick = prevSnap && prevSnap.fullChain ? currNetChgOi - prevSnap.netChgOi : null;
  const dNetChgOi5m = snap5m && snap5m.fullChain ? currNetChgOi - snap5m.netChgOi : null;
  const dNetChgOi15m = snap15m && snap15m.fullChain ? currNetChgOi - snap15m.netChgOi : null;
  const dPcr5m = snap5m && snap5m.pcrOi ? pcrOi - snap5m.pcrOi : 0;
  const dPcr15m = snap15m && snap15m.pcrOi ? pcrOi - snap15m.pcrOi : 0;
  const dFutOiTick = prevSnap && futObj.oi > 0 && prevSnap.futOi > 0 ? futObj.oi - prevSnap.futOi : 0;
  let rangeMinSpot = Infinity;
  let rangeMaxSpot = -Infinity;
  const rangeCutoff = tickMs - 1200000;
  history.forEach((h) => {
    if ((h.tsMs || 0) >= rangeCutoff && h.spot > 0) {
      rangeMinSpot = Math.min(rangeMinSpot, h.spot);
      rangeMaxSpot = Math.max(rangeMaxSpot, h.spot);
    }
  });
  const chop = computeSpotChopMetrics_(history, spot, chartMetrics, tickMs);

  // Live tick / 5m Institutional Order & Strike Adjustment Decoder
  const has5mStrikeHist = Boolean(snap5m && snap5m.strikes && Object.keys(snap5m.strikes).length);
  const liveDecoder = computeAdjustmentDecoder_(enriched, atmIdx, spot, has5mStrikeHist, nearSlice);

  // 6-Pillar Option Buyer Conviction Scoring
  const conviction = computeConvictionEngine_({
    tickSeconds: change.seconds,
    sessionFlows: sessionFlows_(smartMoney, nseTimestamp),
    spot: spot,
    futObj: futObj,
    vix: indicesInfo.vix,
    breadth: indicesInfo.breadth,
    nearSlice: nearSlice,
    totalCeChgOi: totalCeChgOi,
    totalPeChgOi: totalPeChgOi,
    pcrOi: pcrOi,
    dPcr5m: dPcr5m,
    dPcr15m: dPcr15m,
    pcrChgOi: pcrChgOi,
    totalNetGex: totalNetGex,
    callWall: callWall,
    putWall: putWall,
    wallShiftBias: wallShiftBias,
    wallAlert: wallAlert.trim(),
    maxPain: maxPain,
    dSpotTick: dSpotTick,
    dSpot5m: dSpot5m,
    dSpot15m: dSpot15m,
    dFutTick: dFutTick,
    dStraddleTick: dStraddleTick,
    dStraddle5m: dStraddle5m,
    dNetChgOiTick: dNetChgOiTick,
    dNetChgOi5m: dNetChgOi5m,
    dNetChgOi15m: dNetChgOi15m,
    dFutOiTick: dFutOiTick,
    atmCeIv: fallbackCeIv,
    atmPeIv: fallbackPeIv,
    chop: chop,
    greekSummary: greekSummary,
    chartMetrics: chartMetrics,
    vixMetrics: vixMetrics,
    rvPct: rvPct,
    oiSpurts: oiSpurts,
    smartMoney: smartMoney,
    liveInstFlow: blockStatus.eligible ? liveInstFlow : null,
    liveDecoder: liveDecoder,
  });

  if (missingFuture) mktInfo.marketStatus = 'WAIT FOR FUTURES';
  else if (hasMappedFut && (!fdata.marketStatus || fdata.marketStatus.market !== 'FO')) mktInfo.marketStatus = 'WAIT FOR F&O STATUS';
  if (!isValidLiveChain || !isMarketOpenStatus_(mktInfo.marketStatus)) {
    conviction.verdict = 'WAIT — ' + (isValidLiveChain ? mktInfo.marketStatus : 'INCOMPLETE QUOTES');
    conviction.verdictReason = 'Waiting for an open market and valid live quotes.';
    conviction.verdictTone = 'neutral';
    conviction.verdictBg = '#1e293b';
    conviction.verdictFg = '#fde047';
  }

  if (indexCheck && !indexCheck.confirmed && isMarketOpenStatus_(mktInfo.marketStatus)) {
    conviction.verdict = 'WAIT — ATM UNCONFIRMED';
    conviction.verdictReason = indexCheck.reason;
    conviction.verdictTone = 'neutral';
    conviction.verdictBg = '#1e293b';
    conviction.verdictFg = '#fde047';
  }

  // Top 3 CE & Top 3 PE Best Contracts for Option Buyers
  const picks = selectTopBuyerContracts_(nearSlice, cfg, spot, lotSize, callWall, putWall);

  // Update Cycle Counter & IST Timestamp
  const cycle = (Number(props.getProperty(PROP_KEYS.CYCLE)) || 0) + 1;
  props.setProperty(PROP_KEYS.CYCLE, String(cycle));
  const syncMs = Date.now();
  const istNowStr = formatIstTime_(new Date(syncMs));
  const ageSeconds = Math.floor((syncMs - tickMs) / 1000);

  // Paper Trading Engine (2-Stage Ratchet + Chop Hysteresis + Anti-Chase Cooldown + Fast Stall Exit + v25 Day-Open/Late-Day Guards)
  const paperSummary = runPaperTradeEngine_(ss, cfg, props, {
    nowMs: syncMs,
    tickMs, tickSeconds: change.seconds, indexCheck, entryIndex,
    previousTick:prevSnap && prevSnap.tsMs, entryAudit:inputAudit.entry,
    receivedMs:payload.sourceQuote && payload.sourceQuote.receivedMs,
    istNowStr: istNowStr,
    isFreshNseTick: isFreshNseTick,
    symbol: symbol,
    expiry: expiry,
    marketStatus: mktInfo.marketStatus || 'UNKNOWN',
    spot: spot,
    dayOpenSpot: dayOpenSpot,
    rangeMinSpot: rangeMinSpot < Infinity ? rangeMinSpot : 0,
    rangeMaxSpot: rangeMaxSpot > -Infinity ? rangeMaxSpot : 0,
    maxPain: maxPain,
    callWall: callWall.strike,
    putWall: putWall.strike,
    totalNetGex: totalNetGex,
    pcrChgOi: pcrChgOi,
    totalCeChgOi: totalCeChgOi,
    totalPeChgOi: totalPeChgOi,
    dNetChgOi5m: dNetChgOi5m,
    dNetChgOi15m: dNetChgOi15m,
    liveDecoder: liveDecoder,
    adaptiveParams: adaptiveParams,
    tteMinutes: tte.minutes,
    tteDays: tte.days,
    dSpot5m: dSpot5m,
    atmStraddle: atmStraddle,
    dStraddle5m: dStraddle5m,
    dStraddle15mPct: dStraddle15mPct,
    chop: chop,
    chartMetrics: chartMetrics,
    greekSummary: greekSummary,
    smartMoney: smartMoney,
    lotSize: lotSize,
    conviction: conviction,
    picks: picks,
    enriched: enriched,
  });
  inputAudit.entry.reason = paperSummary.reason || paperSummary.status;
  // A directional score alone is never a confirmed entry.
  if (['ce','pe'].includes(conviction.verdictTone)) {
    if (paperSummary.status.startsWith('ENTERED ')) {
      conviction.verdict = 'PAPER ENTRY · ' + conviction.topSide;
      conviction.verdictReason = paperSummary.contract + ' · two confirmed quotes';
    } else {
      conviction.verdict = paperSummary.status === 'FLAT' ? 'WAIT · ' + conviction.topSide + ' bias' : 'PAPER · ' + paperSummary.status;
      conviction.verdictReason = paperSummary.reason || paperSummary.status;
      conviction.verdictTone = 'neutral';
      conviction.verdictBg = '#1e293b';
      conviction.verdictFg = '#fde047';
    }
  }
  if (paperSummary.gate) {
    const g = paperSummary.gate;
    paperSummary.detail = g.regime + '   •   Required score ' + g.score + '   /   gap ' + g.edge +
      '   •   ' + (paperSummary.reason || paperSummary.status);
  } else {
    paperSummary.detail = paperSummary.reason || paperSummary.status;
  }

  // Keep a compact per-strike history. Missing futures never qualify an entry.
  if (isFreshNseTick) {
    saveHistoryCache_(symbol, history, {
      day: todayIst,
      expiry: expiry,
      tsMs: tickMs,
      nseTimestamp: nseTimestamp,
      spot: spot,
      atmStrike: atmStrike,
      avgAtmIv: avgAtmIv,
      futLtp: futObj.ltp,
      futOi: futObj.oi,
      atmStraddle: atmStraddle,
      netChgOi: totalPeChgOi - totalCeChgOi,
      pcrOi: pcrOi,
      enriched: enriched.slice(Math.max(0, atmIdx - 22), Math.min(enriched.length, atmIdx + 23)),
    });
  }

  // Batch write to all sheets
  const latencyMs = Date.now() - tStart;
  const ctx = {
    ss: ss,
    cfg: cfg,
    cycle: cycle,
    latencyMs: latencyMs,
    change, ageSeconds, syncMs, inputAudit, sourceQuote:payload.sourceQuote || null,
    source: sourceLabel,
    istNowStr: istNowStr,
    nseTimestamp: nseTimestamp,
    symbol: symbol,
    expiry: expiry,
    expiries: expiries,
    tte: tte,
    spot: spot,
    syntheticSpot: syntheticSpot,
    lotSize: lotSize,
    futObj: futObj,
    indicesInfo: indicesInfo,
    mktInfo: mktInfo,
    atmIdx: atmIdx,
    atmStrike: atmStrike,
    atmStraddle: atmStraddle,
    impliedMovePts: impliedMovePts,
    impliedMovePct: impliedMovePct,
    totalCeOi: totalCeOi,
    totalPeOi: totalPeOi,
    totalCeChgOi: totalCeChgOi,
    totalPeChgOi: totalPeChgOi,
    pcrOi: pcrOi,
    pcrChgOi: pcrChgOi,
    totalNetGex: totalNetGex,
    gammaFlip: gammaFlip,
    maxPain: maxPain,
    callWall: callWall,
    putWall: putWall,
    callChgWall: callChgWall,
    putChgWall: putChgWall,
    dSpot5m: dSpot5m,
    dNetChgOiTick: dNetChgOiTick,
    chop: chop,
    greekSummary: greekSummary,
    chartMetrics: chartMetrics,
    vixMetrics: vixMetrics,
    preOpenFo: preOpenFo,
    rvPct: rvPct,
    mwpl: mwpl,
    oiSpurts: oiSpurts,
    smartMoney: smartMoney,
    liveInstFlow: liveInstFlow,
    blockStatus: blockStatus,
    liveDecoder: liveDecoder,
    conviction: conviction,
    picks: picks,
    enriched: enriched,
    paperSummary: paperSummary,
    scanSummaries: scans,
  };

  renderChainSheet_(ctx);
  renderRadarSheet_(ctx);
  if (isFreshNseTick) {
    appendTapeRow_(ctx);
  }
  renderTerminalSheet_(ctx);
  updateConfigExpiries_(ss, expiries, payload.nextHoliday, payload.scheduleText);

  // Cache slim UI state for Sidebar HUD
  const uiState = buildUiStateSummary_(ctx);
  props.setProperty(PROP_KEYS.LAST_STATE, JSON.stringify(uiState));
  if (paperSummary.status.startsWith('CLOSED')) refreshPerformance_(ss);

  SpreadsheetApp.flush();
  return {
    ok: true,
    cycle: cycle,
    latencyMs: Date.now() - tStart,
    symbol: symbol,
    expiry: expiry,
    spot: spot,
    ceScore: conviction.ceTotal,
    peScore: conviction.peTotal,
    verdict: conviction.verdict,
  };
}

/* ========================================================================== */
/* 6. BLACK-SCHOLES GREEKS & LEG ANALYZER                                     */
/* ========================================================================== */

function normPdf_(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function normCdf_(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p =
    d *
    t *
    (0.31938153 +
      t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

function bsmPrice_(side, S, K, T, r, sigma) {
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const disc = Math.exp(-r * T);
  return side === 'CE' ? S * normCdf_(d1) - K * disc * normCdf_(d2) : K * disc * normCdf_(-d2) - S * normCdf_(-d1);
}

// A missing or crossed book has no tradable spread. Last trades can still inform IV.
function quoteMetrics_(leg) {
  const bid = Number(leg.buyPrice1), ask = Number(leg.sellPrice1);
  if (bid > 0 && ask >= bid && Number.isFinite(ask)) {
    const mid = (bid + ask) / 2;
    return { mid, spreadPct: (ask - bid) / mid * 100 };
  }
  return { mid: Number(leg.lastPrice) || 0, spreadPct: null };
}

function atmVolatilities_(ce, pe, forward, strike, years, rate) {
  const solve = (side, leg) => {
    const iv = Number(leg.impliedVolatility);
    return solveImpliedVol_(side, quoteMetrics_(leg).mid, forward, strike, years, rate,
      Number.isFinite(iv) && iv > 0 ? iv : 0);
  };
  const call = solve('CE', ce), put = solve('PE', pe);
  return { ce: call || put, pe: put || call };
}

function solveImpliedVol_(side, marketPrice, S, K, T, r, fallbackIv) {
  if (!marketPrice || marketPrice <= 0 || !S || !K || !T) return fallbackIv || 0;
  const discK = K * Math.exp(-r * T);
  const intrinsic = side === 'CE' ? Math.max(0, S - discK) : Math.max(0, discK - S);
  if (marketPrice <= intrinsic + 0.25) return fallbackIv || 0;

  let lo = 0.02;
  let hi = 2.0;
  const pLo = bsmPrice_(side, S, K, T, r, lo);
  const pHi = bsmPrice_(side, S, K, T, r, hi);
  if (marketPrice < pLo || marketPrice > pHi) return fallbackIv || 0;

  for (let i = 0; i < 14; i++) {
    const mid = 0.5 * (lo + hi);
    const pm = bsmPrice_(side, S, K, T, r, mid);
    if (pm < marketPrice) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi) * 100;
}

function computeBsmGreeks_(side, S, K, T, r, ivPct) {
  if (!S || !K || !T || ivPct <= 0.1) {
    return { delta: 0, gamma: 0, thetaDay: 0, thetaHr: 0, vega: 0, gammaThetaRatio: 0 };
  }
  const sigma = ivPct / 100;
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const pdf = normPdf_(d1);
  const disc = Math.exp(-r * T);

  const delta = side === 'CE' ? normCdf_(d1) : normCdf_(d1) - 1;
  const gamma = pdf / (S * sigma * sqrtT);
  const vega = (S * pdf * sqrtT) / 100; // per 1% IV move

  let thetaAnnual;
  if (side === 'CE') {
    thetaAnnual = -(S * pdf * sigma) / (2 * sqrtT) - r * K * disc * normCdf_(d2);
  } else {
    thetaAnnual = -(S * pdf * sigma) / (2 * sqrtT) + r * K * disc * normCdf_(-d2);
  }
  const thetaDay = thetaAnnual / 365;
  const thetaHr = thetaDay / 24; // Exact clock-hour Theta matching calendar T = minutes / (365 * 24 * 60) PDE
  // Convexity gain on 0.5% underlying move vs 1 hour of Theta burn
  const convexGainHalfPct = 0.5 * gamma * Math.pow(S * 0.005, 2);
  const gammaThetaRatio = convexGainHalfPct / Math.max(0.05, Math.abs(thetaHr));

  return {
    delta: delta,
    gamma: gamma,
    thetaDay: thetaDay,
    thetaHr: thetaHr,
    vega: vega,
    gammaThetaRatio: gammaThetaRatio,
  };
}

function unpackHistLeg_(entry, side) {
  if (!entry) return null;
  const raw = entry[side] || entry[side.charAt(0)];
  if (!raw) return null;
  if (Array.isArray(raw)) return { ltp: Number(raw[0]) || 0, oi: Number(raw[1]) || 0, vol: Number(raw[2]) || 0 };
  return raw;
}

function analyzeLeg_(leg, side, strike, spot, S_eff, T, rRate, lotSize, prevLeg, fallbackIv, prev5Leg, exGreek, spurtTag) {
  if (!leg) {
    return {
      identifier: '',
      ltp: 0,
      chg: 0,
      pChg: 0,
      oi: 0,
      chgOi: 0,
      vol: 0,
      iv: 0,
      ivVwap: 0,
      ivVsVwap: 0,
      vanna: 0,
      charm: 0,
      spurtType: '',
      bid: 0,
      bidQty: 0,
      ask: 0,
      askQty: 0,
      totBuyQty: 0,
      totSellQty: 0,
      spreadPct: null,
      volOiRatio: 0,
      obImbalance: 1,
      delta: 0,
      gamma: 0,
      thetaDay: 0,
      thetaHr: 0,
      vega: 0,
      gammaThetaRatio: 0,
      gexCr: 0,
      tickLtpDelta: null,
      tickOiDelta: 0,
      tickVolDelta: 0,
      d5mLtp: 0,
      d5mOi: 0,
      d5mVol: 0,
      regime: '--',
      buyerScore: 0,
    };
  }

  const ltp = Number(leg.lastPrice) || 0;
  const chg = Number(leg.change) || 0;
  const pChg = Number(leg.pChange != null ? leg.pChange : leg.PChange) || 0;
  const oi = Number(leg.openInterest) || 0;
  const chgOi = Number(leg.changeinOpenInterest) || 0;
  const vol = Number(leg.totalTradedVolume) || 0;
  const bid = Number(leg.buyPrice1) || 0;
  const bidQty = Number(leg.buyQuantity1) || 0;
  const ask = Number(leg.sellPrice1) || 0;
  const askQty = Number(leg.sellQuantity1) || 0;
  const totBuyQty = Number(leg.totalBuyQuantity) || 0;
  const totSellQty = Number(leg.totalSellQuantity) || 0;

  const { mid, spreadPct } = quoteMetrics_(leg);
  const discK = strike * Math.exp(-rRate * T);
  const intrinsic = side === 'CE' ? Math.max(0, S_eff - discK) : Math.max(0, discK - S_eff);
  const nearMoneyBand = S_eff > 0 && Math.abs(strike - S_eff) / S_eff <= 0.025;
  let iv = Number(leg.impliedVolatility) || 0;
  if (nearMoneyBand && mid > intrinsic + 0.45) {
    // True Black-76 parity IV eliminates NSE's 24h-floored 0DTE CE/PE IV skew distortion
    iv = solveImpliedVol_(side, mid, S_eff, strike, T, rRate, fallbackIv);
  } else if (mid <= intrinsic + 0.45 || iv <= 0.1 || iv > Math.max(38, fallbackIv * 1.75)) {
    iv = fallbackIv;
  }
  const exIv = exGreek ? Number(exGreek.iv) || 0 : 0;
  const ivVwap = exGreek ? Number(exGreek.ivVwap) || 0 : 0;
  const ivRef = exIv > 0 ? exIv : iv;
  const ivVsVwap = ivRef > 0 && ivVwap > 0 ? ivRef - ivVwap : 0;
  const vanna = exGreek ? Number(exGreek.vanna) || 0 : 0;
  const charm = exGreek ? Number(exGreek.charm) || 0 : 0;
  const spurtType = spurtTag ? String(spurtTag.type || '') : '';
  const volOiRatio = oi > 0 ? vol / oi : 0;
  const obImbalance = totSellQty > 0 ? totBuyQty / totSellQty : 1;

  const greeks = computeBsmGreeks_(side, S_eff, strike, T, rRate, iv);

  // Dealer Gamma Exposure (₹ Crores per 1% spot move):
  // Convention: Dealers assumed net long Calls (+OI) & net short Puts (-OI) or vice versa;
  // Standard spot-gamma sign: +CE_OI * Gamma - PE_OI * Gamma
  const gexSign = side === 'CE' ? 1 : -1;
  const gexCr = (gexSign * oi * lotSize * greeks.gamma * S_eff * S_eff * 0.01) / 1e7;

  const tickLtpDelta = prevLeg ? priceDiff_(ltp, prevLeg.ltp) : null;
  const tickOiDelta = prevLeg ? oi - prevLeg.oi : 0;
  const tickVolDelta = prevLeg ? Math.max(0, vol - prevLeg.vol) : 0;
  const d5mLtp = prev5Leg ? ltp - prev5Leg.ltp : 0;
  const d5mOi = prev5Leg ? oi - prev5Leg.oi : 0;
  const d5mVol = prev5Leg ? Math.max(0, vol - prev5Leg.vol) : 0;

  // Contract Buildup Regime (Session baseline + Intraday tick/5m Squeeze + NSE OI Spurts)
  let regime = 'NEUTRAL';
  if (chg > 0 && chgOi > 0) regime = 'LONG BUILD';
  else if (chg > 0 && chgOi < 0) regime = 'SHORT COVER';
  else if (chg < 0 && chgOi > 0) regime = 'SHORT BUILD';
  else if (chg < 0 && chgOi < 0) regime = 'LONG UNWIND';

  if (prevLeg && tickLtpDelta > Math.max(1.2, ltp * 0.025) && tickOiDelta < -Math.max(300, oi * 0.004)) {
    regime = '⚡TICK SQUEEZE';
  } else if (prev5Leg && tickLtpDelta != null && d5mLtp > Math.max(2.0, ltp * 0.07) && tickLtpDelta >= 0 && d5mOi < -Math.max(400, oi * 0.004)) {
    regime = '⚡5m SQUEEZE';
  } else if (prev5Leg && tickLtpDelta != null && d5mLtp > Math.max(2.5, ltp * 0.08) && tickLtpDelta >= -0.25 && regime === 'SHORT BUILD') {
    regime = '🔥REVERSAL BUY';
  }

  // Calibrated Strike Buyer Score (0-100, prevents false 100 saturation)
  let score = 38;
  if (regime === '⚡TICK SQUEEZE') score += 20;
  else if (regime === '⚡5m SQUEEZE') score += 18;
  else if (regime === 'SHORT COVER') score += 16;
  else if (regime === 'LONG BUILD' || regime === '🔥REVERSAL BUY') score += 12;
  else if (regime === 'SHORT BUILD') score -= 20;
  else if (regime === 'LONG UNWIND') score -= 6;

  if (spurtType === 'SR' || spurtType === 'RR') score += 4;
  else if (spurtType === 'RS') score -= 5;
  if (ivVsVwap >= 0.25) score += 3;
  else if (ivVsVwap <= -0.35) score -= 3;

  score += clamp_((greeks.gammaThetaRatio - 1.5) * 2.4, -6, 12);
  score += clamp_((obImbalance - 1.0) * 10, -8, 10);
  score += clamp_(Math.min(volOiRatio, 30) * 0.35, 0, 10);
  if (tickLtpDelta > 0) score += clamp_(tickLtpDelta * 0.8, 0, 6);
  if (spreadPct == null || spreadPct > 2.0) score -= 14;
  else if (spreadPct <= 0.6) score += 5;
  if (ltp < 8) score -= 14;

  return {
    identifier: String(leg.identifier || ''),
    ltp: ltp,
    chg: chg,
    pChg: pChg,
    oi: oi,
    chgOi: chgOi,
    vol: vol,
    iv: iv,
    ivVwap: ivVwap,
    ivVsVwap: ivVsVwap,
    vanna: vanna,
    charm: charm,
    spurtType: spurtType,
    bid: bid,
    bidQty: bidQty,
    ask: ask,
    askQty: askQty,
    totBuyQty: totBuyQty,
    totSellQty: totSellQty,
    spreadPct: spreadPct,
    volOiRatio: volOiRatio,
    obImbalance: obImbalance,
    delta: greeks.delta,
    gamma: greeks.gamma,
    thetaDay: greeks.thetaDay,
    thetaHr: greeks.thetaHr,
    vega: greeks.vega,
    gammaThetaRatio: greeks.gammaThetaRatio,
    gexCr: gexCr,
    tickLtpDelta: tickLtpDelta,
    tickOiDelta: tickOiDelta,
    tickVolDelta: tickVolDelta,
    d5mLtp: d5mLtp,
    d5mOi: d5mOi,
    d5mVol: d5mVol,
    regime: regime,
    buyerScore: clamp_(Math.round(score), 0, 100),
  };
}

/* ========================================================================== */
/* 7. LIVE TICK ADJUSTMENT DECODER, 6-PILLAR CONVICTION & STRIKE SELECTOR      */
/* ========================================================================== */

function computeAdjustmentDecoder_(enriched, atmIdx, spot, has5mHist, nearSlice) {
  const rows = (enriched || []).slice(Math.max(0, atmIdx - 10), Math.min((enriched || []).length, atmIdx + 11));
  const use5m = Boolean(has5mHist && rows.some((r) => (r.ce && r.ce.d5mVol > 0) || (r.pe && r.pe.d5mVol > 0)));
  const minLots = 20;
  const strikeStepMin = Math.max(10, (spot || 25000) * 0.0005);

  const analyzeSide = (sideKey) => {
    let unwLots = 0, bldLots = 0, unwW = 0, bldW = 0, absDoi = 0, dVolSum = 0;
    let squeezeLots = 0, writeLots = 0, longLots = 0;
    let topUnw = { k: 0, lots: 0 }, topBld = { k: 0, lots: 0 };
    rows.forEach((r) => {
      const leg = r[sideKey];
      if (!leg) return;
      const dOi = use5m ? Number(leg.d5mOi) || 0 : Number(leg.tickOiDelta) || 0;
      const dVol = use5m ? Number(leg.d5mVol) || 0 : Number(leg.tickVolDelta) || 0;
      const dLtp = use5m ? Number(leg.d5mLtp) || 0 : Number(leg.tickLtpDelta) || 0;
      absDoi += Math.abs(dOi);
      dVolSum += dVol;
      if (dOi < 0) {
        const u = -dOi;
        unwLots += u;
        unwW += r.strike * u;
        if (dLtp > 0) squeezeLots += u;
        if (u > topUnw.lots) topUnw = { k: r.strike, lots: u };
      } else if (dOi > 0) {
        bldLots += dOi;
        bldW += r.strike * dOi;
        if (dLtp <= 0) writeLots += dOi;
        else longLots += dOi;
        if (dOi > topBld.lots) topBld = { k: r.strike, lots: dOi };
      }
    });
    const unwAvg = unwLots > 0 ? unwW / unwLots : 0;
    const bldAvg = bldLots > 0 ? bldW / bldLots : 0;
    let action = 'BALANCED';
    let bias = 0;
    if (unwLots >= minLots && bldLots >= minLots && bldAvg > unwAvg + strikeStepMin) {
      action = 'ROLL UP';
      bias = 3.5;
    } else if (unwLots >= minLots && bldLots >= minLots && bldAvg < unwAvg - strikeStepMin) {
      action = 'ROLL DOWN';
      bias = -3.5;
    } else if (squeezeLots >= minLots * 2 && squeezeLots > writeLots * 1.3) {
      action = 'SQUEEZE';
      bias = sideKey === 'ce' ? 2.5 : -2.5;
    } else if (writeLots >= minLots * 2 && writeLots > longLots * 1.4) {
      action = 'WRITE';
      bias = sideKey === 'ce' ? -1.5 : 1.5;
    } else if (longLots >= minLots * 2) {
      action = 'LONG BUY';
      bias = sideKey === 'ce' ? 1.5 : -1.5;
    }
    const tag = (action === 'ROLL UP' || action === 'ROLL DOWN')
      ? action + ' ' + topUnw.k + '->' + topBld.k
      : action !== 'BALANCED' && (topBld.k || topUnw.k)
        ? action + '@' + (action === 'SQUEEZE' ? topUnw.k : topBld.k)
        : 'FLAT';
    return { absDoi, dVolSum, action, bias, tag };
  };

  const ce = analyzeSide('ce');
  const pe = analyzeSide('pe');
  const totAbsDoi = ce.absDoi + pe.absDoi;
  const totDVol = ce.dVolSum + pe.dVolSum;
  const oiEfficiencyPct = totDVol >= 100 ? Math.min(100, Math.round((totAbsDoi / totDVol) * 100)) : 0;
  const flowQuality = totDVol < 100 ? 'WARMING UP' : oiEfficiencyPct >= 14 ? 'COMMITTED' : oiEfficiencyPct >= 5 ? 'MIXED' : 'HFT CHURN';

  let ceB = 0, ceS = 0, peB = 0, peS = 0, ceUp = 0, peUp = 0;
  (nearSlice || []).forEach((r) => {
    ceB += r.ce.totBuyQty || 0;
    ceS += r.ce.totSellQty || 0;
    peB += r.pe.totBuyQty || 0;
    peS += r.pe.totSellQty || 0;
    if (r.ce.tickLtpDelta > 0) ceUp++;
    if (r.pe.tickLtpDelta > 0) peUp++;
  });
  const ceOb = ceS > 0 ? ceB / ceS : 1;
  const peOb = peS > 0 ? peB / peS : 1;
  const minSweepStrikes = Math.max(1, Math.min(3, Math.ceil((nearSlice || []).length / 4)));
  const sweep = ceOb > 1.35 && peOb < 0.95 && ceUp >= minSweepStrikes
    ? 'CE SWEEP'
    : peOb > 1.35 && ceOb < 0.95 && peUp >= minSweepStrikes
      ? 'PE SWEEP'
      : 'BALANCED';

  const adjBias = clamp_(ce.bias + pe.bias, -6, 6);
  const parts = [];
  if (ce.action !== 'BALANCED') parts.push('CE ' + ce.tag);
  if (pe.action !== 'BALANCED') parts.push('PE ' + pe.tag);
  const regime = flowQuality === 'HFT CHURN'
    ? 'HFT CHURN (' + oiEfficiencyPct + '%)'
    : parts.length ? parts.join(' + ') : flowQuality;
  const summary = 'CE:' + ce.tag + ' | PE:' + pe.tag + ' | Eff:' + oiEfficiencyPct + '%(' + flowQuality + ') | ' + sweep;

  return {
    window: use5m ? '5m' : 'tick',
    ceAction: ce.action,
    peAction: pe.action,
    ceTag: ce.tag,
    peTag: pe.tag,
    oiEfficiencyPct: oiEfficiencyPct,
    flowQuality: flowQuality,
    sweep: sweep,
    adjBias: adjBias,
    regime: regime,
    summary: summary,
  };
}

function computeConvictionEngine_(m) {
  let ceShortCover = 0;
  let peShortCover = 0;
  let ceBuyQty = 0;
  let ceSellQty = 0;
  let peBuyQty = 0;
  let peSellQty = 0;
  let ceMaxGt = 0;
  let peMaxGt = 0;
  let ceVolSum = 0;
  let peVolSum = 0;
  let ceOiSum = 0;
  let peOiSum = 0;

  m.nearSlice.forEach((row) => {
    if (row.ce.regime === 'SHORT COVER' || row.ce.regime === '⚡TICK SQUEEZE' || row.ce.regime === '⚡5m SQUEEZE') ceShortCover += Math.abs(row.ce.chgOi) + row.ce.tickVolDelta * 0.01;
    if (row.pe.regime === 'SHORT COVER' || row.pe.regime === '⚡TICK SQUEEZE' || row.pe.regime === '⚡5m SQUEEZE') peShortCover += Math.abs(row.pe.chgOi) + row.pe.tickVolDelta * 0.01;
    ceBuyQty += row.ce.totBuyQty;
    ceSellQty += row.ce.totSellQty;
    peBuyQty += row.pe.totBuyQty;
    peSellQty += row.pe.totSellQty;
    if (row.ce.ltp >= 10) ceMaxGt = Math.max(ceMaxGt, row.ce.gammaThetaRatio);
    if (row.pe.ltp >= 10) peMaxGt = Math.max(peMaxGt, row.pe.gammaThetaRatio);
    ceVolSum += row.ce.vol;
    peVolSum += row.pe.vol;
    ceOiSum += row.ce.oi;
    peOiSum += row.pe.oi;
  });

  // Pillar 1 (25%): Blend Session Writer Divergence + Fresh 5m/15m Flow Divergence + NSE OI Spurts
  const writerDiff = m.totalPeChgOi - m.totalCeChgOi;
  const sessionNorm = clamp_(writerDiff / Math.max(20000, Math.abs(m.totalPeChgOi) + Math.abs(m.totalCeChgOi)) * 30, -24, 24);
  const freshFlow = (m.dNetChgOi5m || 0) * 0.65 + (m.dNetChgOi15m || 0) * 0.35;
  const freshNorm = clamp_(freshFlow / 80000 * 20, -22, 22);
  const netDeltaBonusCe = m.dNetChgOiTick > 0 ? 5 : m.dNetChgOiTick < 0 ? -4 : 0;
  const netDeltaBonusPe = m.dNetChgOiTick < 0 ? 5 : m.dNetChgOiTick > 0 ? -4 : 0;
  const spurtDiff = m.oiSpurts ? (Number(m.oiSpurts.ceFlowCount) || 0) - (Number(m.oiSpurts.peFlowCount) || 0) : 0;
  const spurtBoost = clamp_(spurtDiff * 1.5, -5, 5);
  const undOiPct = m.oiSpurts && m.oiSpurts.underlying ? Number(m.oiSpurts.underlying.avgInOI) || 0 : 0;
  const undOiBoost = undOiPct >= 4 ? 2 : 0;
  const adjBias = m.liveDecoder ? clamp_(Number(m.liveDecoder.adjBias) || 0, -6, 6) : 0;
  const p1Ce = clamp_(Math.round(50 + sessionNorm * 0.6 + freshNorm + (ceShortCover > peShortCover ? 10 + undOiBoost : 0) + netDeltaBonusCe + spurtBoost + adjBias), 0, 100);
  const p1Pe = clamp_(Math.round(50 - sessionNorm * 0.6 - freshNorm + (peShortCover > ceShortCover ? 10 + undOiBoost : 0) + netDeltaBonusPe - spurtBoost - adjBias), 0, 100);

  // Pillar 2 (20%): Spot-normalized Multi-Timeframe Velocity + Futures Open Drive + ORB-15m & Session H/L
  const spotScale = m.spot > 0 ? m.spot / 25000 : 1;
  const futBasis = m.futObj.ltp > 0 ? m.futObj.basis : 0;
  const futChgPct = m.futObj.ltp > 0 ? Number(m.futObj.pChange) || 0 : 0;
  const futPosBoost = m.futObj.ltp > 0 ? ((m.futObj.dayRangePos - 50) / 50) * 8 + (m.futObj.vsOpen > 0 ? 3 : -3) : 0;
  // Dampen moves accumulated over a slow tick. Never enlarge a short
  // observation or manufacture an intermediate market price.
  const tickWeight = m.tickSeconds > 0 ? Math.min(1, 30 / m.tickSeconds) : 0;
  const velSignal = clamp_(
    (m.dSpotTick / spotScale) * 0.7 * tickWeight +
      ((m.dSpot5m || 0) / spotScale) * 0.65 +
      ((m.dSpot15m || 0) / spotScale) * 0.25 +
      ((m.dFutTick || 0) / spotScale) * 0.5 * tickWeight +
      futChgPct * 7 +
      futPosBoost,
    -40,
    40
  );
  const orbBreakUp = m.chartMetrics && m.chartMetrics.orbReady && m.spot > m.chartMetrics.orb15High;
  const orbBreakDn = m.chartMetrics && m.chartMetrics.orbReady && m.spot < m.chartMetrics.orb15Low;
  const dayBreakUp = m.chartMetrics && m.chartMetrics.sessionHigh > 0 && m.spot > m.chartMetrics.sessionHigh;
  const dayBreakDn = m.chartMetrics && m.chartMetrics.sessionLow > 0 && m.spot < m.chartMetrics.sessionLow;
  const orbStatus = !m.chartMetrics || !m.chartMetrics.orbReady ? '' : orbBreakUp ? ' | >ORB' : orbBreakDn ? ' | <ORB' : ' | In ORB';
  const p2Ce = clamp_(Math.round(50 + velSignal + (m.dFutOiTick > 0 && (m.dSpotTick > 0 || m.dFutTick > 0) ? 6 : 0) + (orbBreakUp ? 5 : orbBreakDn ? -3 : 0) + (dayBreakUp ? 3 : 0)), 0, 100);
  const p2Pe = clamp_(Math.round(50 - velSignal + (m.dFutOiTick > 0 && (m.dSpotTick < 0 || m.dFutTick < 0) ? 6 : 0) + (orbBreakDn ? 5 : orbBreakUp ? -3 : 0) + (dayBreakDn ? 3 : 0)), 0, 100);

  // Pillar 3 (15%): Orderbook Imbalance & Volume Intensity
  const ceImb = ceSellQty > 0 ? ceBuyQty / ceSellQty : 1;
  const peImb = peSellQty > 0 ? peBuyQty / peSellQty : 1;
  const ceTurnover = ceOiSum > 0 ? ceVolSum / ceOiSum : 0;
  const peTurnover = peOiSum > 0 ? peVolSum / peOiSum : 0;
  const p3Ce = clamp_(Math.round(45 + clamp_((ceImb - 1) * 28, -15, 25) + Math.min(ceTurnover, 25) * 0.8), 0, 100);
  const p3Pe = clamp_(Math.round(45 + clamp_((peImb - 1) * 28, -15, 25) + Math.min(peTurnover, 25) * 0.8), 0, 100);

  // Pillar 4 (15%): Dealer GEX, Vanna Hedge Flow, Wall Migration & OI Wall Clearance
  const gexBoost = m.totalNetGex < 0 ? 18 : -8; // Short-gamma environment amplifies buyer trends!
  const netVanna = m.greekSummary && m.greekSummary.netVanna != null ? Number(m.greekSummary.netVanna) || 0 : 0;
  const vannaBias = clamp_(netVanna * 500, -4, 4);
  const callDistPct = m.callWall.strike > 0 ? ((m.callWall.strike - m.spot) / m.spot) * 100 : 1;
  const putDistPct = m.putWall.strike > 0 ? ((m.spot - m.putWall.strike) / m.spot) * 100 : 1;
  const p4Ce = clamp_(Math.round(50 + gexBoost + clamp_(callDistPct * 15, -15, 20) + (m.spot > m.maxPain ? 6 : -4) + (m.wallShiftBias || 0) + vannaBias), 0, 100);
  const p4Pe = clamp_(Math.round(50 + gexBoost + clamp_(putDistPct * 15, -15, 20) + (m.spot < m.maxPain ? 6 : -4) - (m.wallShiftBias || 0) - vannaBias), 0, 100);

  // Pillar 5 (15%): IV Skew, IV-VWAP Regime, VIX 5m Velocity, spotScale Straddle Expansion, Γ/|Θ| & Dynamic PCR Slope
  const ivSkew = m.atmPeIv - m.atmCeIv;
  const stradBoost = m.dStraddle5m > 0.5 * spotScale ? 9 : m.dStraddle5m < -2.0 * spotScale ? -9 : 0;
  const ivVsVwap = m.greekSummary && m.greekSummary.ivVsVwap != null ? Number(m.greekSummary.ivVsVwap) : 0;
  const ivVwapBoost = m.dStraddle5m == null ? 0 : ivVsVwap >= 0.25 && (m.dStraddle5m || 0) >= 0 ? 4 : ivVsVwap <= -0.35 && (m.dStraddle5m || 0) <= 0 ? -4 : 0;
  const vix5m = m.vixMetrics && m.vixMetrics.dSpot5m != null ? Number(m.vixMetrics.dSpot5m) : 0;
  const vix5mBoost = vix5m >= 0.15 ? 3 : vix5m <= -0.15 ? -3 : 0;
  const pcrSlope = (m.dPcr5m || 0) * 0.65 + (m.dPcr15m || 0) * 0.35;
  const pcrSlopeCe = clamp_(pcrSlope * 220, -10, 10);
  const pcrStaticCe = m.pcrOi > 1.10 ? 4 : m.pcrOi < 0.85 ? -4 : 0;
  const p5Ce = clamp_(Math.round(44 + Math.min(ceMaxGt * 3.0, 20) + stradBoost + ivVwapBoost + vix5mBoost + pcrSlopeCe + pcrStaticCe), 0, 100);
  const p5Pe = clamp_(Math.round(44 + Math.min(peMaxGt * 3.0, 20) + stradBoost + ivVwapBoost + vix5mBoost - pcrSlopeCe - pcrStaticCe + (ivSkew > 4 ? 5 : 0)), 0, 100);

  // Pillar 6 (10%): Constituent FFMC Breadth + Weighted Chg% + FII Fut/Opt/Cash Flow + VIX
  const adv = m.breadth.advances || 0;
  const dec = m.breadth.declines || 0;
  const countRatio = adv + dec > 0 ? (adv - dec) / (adv + dec) : 0;
  const ffmcRatio = m.breadth.ffmcUpPct != null ? clamp_((m.breadth.ffmcUpPct - 50) / 50, -1, 1) : countRatio;
  const breadthRatio = m.breadth.ffmcUpPct != null ? (countRatio * 0.45 + ffmcRatio * 0.55) : countRatio;
  const ffmcChgBoost = m.breadth.ffmcWeightedChgPct != null ? clamp_(Number(m.breadth.ffmcWeightedChgPct) * 8, -7, 7) : 0;
  const flows = m.sessionFlows;
  const smartBias = flows.smartBias;
  const fiiPriorCe = smartBias === 'BULLISH' ? 4 : smartBias === 'BEARISH' ? -4 : 0;
  const fiiOptBias = clamp_(flows.options / 50000 * 3, -3, 3);
  const instCashBias = clamp_(flows.cashNet / 2500 * 2, -2, 2);
  const fiiVolBias = clamp_(flows.futuresVolume / 5000 * 2, -2, 2);
  const blockBias = m.liveInstFlow ? clamp_((Number(m.liveInstFlow.blockNetCr) || 0) / 200 * 2, -2, 2) : 0;
  const p6Ce = clamp_(Math.round(50 + breadthRatio * 34 + ffmcChgBoost + (m.vix.percentChange > 2 ? 4 : 0) + (futPosBoost > 5 ? 5 : 0) + fiiPriorCe + fiiOptBias + instCashBias + fiiVolBias + blockBias), 0, 100);
  const p6Pe = clamp_(Math.round(50 - breadthRatio * 34 - ffmcChgBoost + (m.vix.percentChange > 2 ? 4 : 0) + (futPosBoost < -5 ? 5 : 0) - fiiPriorCe - fiiOptBias - instCashBias - fiiVolBias - blockBias), 0, 100);

  const weights = [0.25, 0.20, 0.15, 0.15, 0.15, 0.10];
  const spurtNote = m.oiSpurts && m.oiSpurts.highlights && m.oiSpurts.highlights.length ? ' | Spurts: ' + m.oiSpurts.highlights.slice(0, 3).join(',') : '';
  const vannaNote = m.greekSummary && m.greekSummary.netVanna ? ' | Vanna: ' + fmtSigned_(m.greekSummary.netVanna, 4) : '';
  const ivVwapNote = m.greekSummary && m.greekSummary.atmCeIvVwap ? ' | IV-VWAP: ' + fmtSigned_(ivVsVwap, 2) + '%' : '';
  const vix5mNote = m.vixMetrics && m.vixMetrics.dSpot5m != null ? ' | VIX5m Δ: ' + fmtSigned_(vix5m, 2) : '';
  const rvNote = m.rvPct != null && m.rvPct > 0 ? ' | RV: ' + Number(m.rvPct).toFixed(1) + '%' : '';
  const ffmcNote = m.breadth.ffmcUpPct != null ? ' (' + Math.round(m.breadth.ffmcUpPct) + '%wt)' : '';
  const fiiNote = m.smartMoney.partDate ? ' | FII ' + m.smartMoney.partDate + (flows.part ? ' counted' : ' context only') : '';
  const adjNote = m.liveDecoder && m.liveDecoder.regime ? ' | Adj: ' + m.liveDecoder.regime : '';
  const effNote = m.liveDecoder && m.liveDecoder.oiEfficiencyPct > 0 ? ' | OI-Eff: ' + m.liveDecoder.oiEfficiencyPct + '% (' + m.liveDecoder.flowQuality + ')' : '';
  const pillars = [
    { name: '1. Short-Covering & Squeeze Fuel', weight: '25%', ce: p1Ce, pe: p1Pe, note: 'PE ChgOI: ' + fmtLakh_(m.totalPeChgOi) + ' vs CE: ' + fmtLakh_(m.totalCeChgOi) + spurtNote + adjNote },
    { name: '2. Spot & futures momentum', weight: '20%', ce: p2Ce, pe: p2Pe, note: (m.tickSeconds ? 'Tick gap ' + m.tickSeconds + 's | ' : '') + '5m Δ: ' + (m.dSpot5m == null ? '—' : fmtSigned_(m.dSpot5m, 1)) + ' | Fut Range: ' + Math.round(m.futObj.dayRangePos || 50) + '%' + orbStatus },
    { name: '3. Orderbook Imbalance & Vol Burst', weight: '15%', ce: p3Ce, pe: p3Pe, note: 'CE Bid/Ask: ' + ceImb.toFixed(2) + 'x | PE Bid/Ask: ' + peImb.toFixed(2) + 'x' + effNote },
    { name: '4. Dealer GEX & OI Wall Clearance', weight: '15%', ce: p4Ce, pe: p4Pe, note: 'GEX: ' + m.totalNetGex.toFixed(1) + 'Cr | Call ' + m.callWall.strike + ' | Put ' + m.putWall.strike + vannaNote + (m.wallAlert ? ' | ' + m.wallAlert : '') },
    { name: '5. IV Skew & Gamma/Theta Efficiency', weight: '15%', ce: p5Ce, pe: p5Pe, note: 'Best Γ/|Θ| CE: ' + ceMaxGt.toFixed(1) + ' vs PE: ' + peMaxGt.toFixed(1) + ivVwapNote + vix5mNote + rvNote },
    { name: '6. Market Breadth & Multi-Index Cue', weight: '10%', ce: p6Ce, pe: p6Pe, note: (m.breadth.indexName || 'MKT') + ' A/D: ' + adv + '/' + dec + ffmcNote + ' | VIX: ' + (m.vix.last ? m.vix.last.toFixed(2) : 'N/A') + fiiNote },
  ];

  let ceTotal = 0;
  let peTotal = 0;
  for (let i = 0; i < pillars.length; i++) {
    ceTotal += pillars[i].ce * weights[i];
    peTotal += pillars[i].pe * weights[i];
  }
  ceTotal = Math.round(ceTotal);
  peTotal = Math.round(peTotal);

  // Prevent static session-cumulative OI/Breadth floors from firing STRONG BUY when short-term momentum is dead flat/opposed
  const spot5mMove = (m.dSpot5m || 0) / spotScale;
  if (spot5mMove < 1.5 && m.dSpotTick <= 0) {
    ceTotal = Math.min(ceTotal, 73);
  }
  if (spot5mMove > -1.5 && m.dSpotTick >= 0) {
    peTotal = Math.min(peTotal, 73);
  }

  const edge = Math.abs(ceTotal - peTotal);
  const topSide = ceTotal >= peTotal ? 'CE' : 'PE';
  const topScore = Math.max(ceTotal, peTotal);

  let verdict = '⏳ WAIT / BUILDUP WATCHING';
  let verdictReason = 'No decisive directional imbalance yet. Monitor tick squeeze & wall breaks.' + (m.chop ? ' (15m ER=' + m.chop.er15m.toFixed(2) + ')' : '');
  let verdictBg = '#1e293b';
  let verdictFg = '#fde047';
  let verdictTone = 'neutral';

  const chopWallBreak = topSide === 'CE' ? m.callWall.strike > 0 && m.spot > m.callWall.strike :
    m.putWall.strike > 0 && m.spot < m.putWall.strike;
  const chopBlocked = m.chop && m.chop.isChoppy && !chopWallBreak;

  if (m.smartMoney && m.smartMoney.inBan) {
    verdict = '🚫 F&O BAN — AVOID BUYING';
    verdictBg = '#7f1d1d';
    verdictFg = '#fecaca';
    verdictTone = 'ban';
    verdictReason = 'NSE F&O Security Ban active on this symbol. Fresh option buying disabled.';
  } else if (!chopBlocked && topScore >= 76 && edge >= 14) {
    verdict = topSide === 'CE' ? '🔥 STRONG CE BUY' : '🔥 STRONG PE BUY';
    verdictBg = topSide === 'CE' ? '#065f46' : '#7f1d1d';
    verdictFg = '#ffffff';
    verdictTone = topSide === 'CE' ? 'ce' : 'pe';
    verdictReason =
      topSide +
      ' Score ' +
      topScore +
      '/100 (Edge +' +
      edge +
      ') | ' +
      (m.totalNetGex < 0 ? 'Short-Gamma Trend Fuel!' : 'Verify Wall Breakout') +
      ' | Basis ' +
      fmtSigned_(futBasis, 1) +
      (ivVsVwap >= 0.25 ? ' | IV Expanding' : '');
  } else if (chopBlocked) {
    verdict = '⚠️ CHOPPY WHIPSAW — WAIT';
    verdictBg = '#78350f';
    verdictFg = '#fef3c7';
    verdictTone = 'warn';
    verdictReason =
      '15m Chop ER=' + m.chop.er15m.toFixed(2) + ' (' + Math.round(m.chop.path15m) + 'pt two-way whip). Wait for wall breakout!';
  } else if (topScore >= 63 && edge >= 9) {
    verdict = topSide === 'CE' ? '⚡ MOMENTUM CE SCALP' : '⚡ MOMENTUM PE SCALP';
    verdictBg = topSide === 'CE' ? '#047857' : '#991b1b';
    verdictFg = '#f8fafc';
    verdictTone = topSide === 'CE' ? 'ce' : 'pe';
    verdictReason = 'Tactical ' + topSide + ' momentum (' + topScore + '/100). Trail strictly; avoid holding through flat theta.';
  } else if (m.totalNetGex > 12000 && m.dStraddleTick != null && m.dStraddleTick <= 0 && ceTotal < 60 && peTotal < 60) {
    verdict = '⚠️ THETA TRAP / RANGE PIN';
    verdictBg = '#78350f';
    verdictFg = '#fef3c7';
    verdictTone = 'warn';
    verdictReason = 'Dealers Long Gamma (+' + m.totalNetGex.toFixed(1) + 'Cr) pinning near Max Pain ' + m.maxPain + '. Protect capital!';
  }

  return {
    ceTotal: ceTotal,
    peTotal: peTotal,
    edge: edge,
    topSide: topSide,
    topScore: topScore,
    verdict: verdict,
    verdictReason: verdictReason,
    verdictBg: verdictBg,
    verdictFg: verdictFg,
    verdictTone: verdictTone,
    pillars: pillars,
  };
}

function selectTopBuyerContracts_(nearSlice, cfg, spot, lotSize, callWall, putWall) {
  const rankSide = (side, minD, maxD) => {
    const cands = [];
    nearSlice.forEach((row) => {
      const leg = side === 'CE' ? row.ce : row.pe;
      const absDelta = Math.abs(leg.delta);
      if (leg.ltp < 5 || leg.spreadPct == null || leg.spreadPct > cfg.maxSpreadPct ||
          !(absDelta > 0 && absDelta >= minD && absDelta <= maxD)) return;

      let pickScore = leg.buyerScore + 8;
      if (leg.regime === 'SHORT BUILD') pickScore -= 14;
      else if (leg.regime === '⚡TICK SQUEEZE' || leg.regime === '⚡5m SQUEEZE') pickScore += 6;
      else if (leg.regime === '🔥REVERSAL BUY') pickScore += 4;
      if (leg.ivVsVwap >= 0.25) pickScore += 3;
      else if (leg.ivVsVwap <= -0.50) pickScore -= 6;
      if (side === 'CE' && callWall.strike > 0 && row.strike >= callWall.strike) pickScore -= 8;
      if (side === 'PE' && putWall.strike > 0 && row.strike <= putWall.strike) pickScore -= 8;

      cands.push({
        side: side,
        strike: row.strike,
        identifier: leg.identifier || cfg.symbol + ' ' + row.strike + ' ' + side,
        ltp: leg.ltp,
        bid: leg.bid,
        ask: leg.ask,
        spreadPct: leg.spreadPct,
        iv: leg.iv,
        ivVsVwap: leg.ivVsVwap || 0,
        delta: leg.delta,
        gamma: leg.gamma,
        thetaHr: leg.thetaHr,
        gammaThetaRatio: leg.gammaThetaRatio,
        tickLtpDelta: leg.tickLtpDelta,
        volume: leg.vol,
        volOiRatio: leg.volOiRatio,
        lotCost: leg.ask * lotSize,
        score: clamp_(Math.round(pickScore), 0, 100),
        regime: leg.regime,
      });
    });

    cands.sort((a, b) => b.score - a.score);
    return cands;
  };

  const fillTop3 = (side) => {
    return rankSide(side, cfg.minDelta, cfg.maxDelta).slice(0, 3);
  };

  return {
    ce: fillTop3('CE'),
    pe: fillTop3('PE'),
  };
}

/* ========================================================================== */
/* 8. PAPER TRADING RATCHET ENGINE                                            */
/* ========================================================================== */

// A quote may still be valid for the tape or managing an existing position
// while being too old to initiate a new paper trade.
function entryAgeReason_(tick, now) {
  const age = now - tick;
  if (!Number.isFinite(tick) || !Number.isFinite(now) || !Number.isFinite(age) || age < 0) return 'Invalid exchange clock';
  return age > MAX_ENTRY_AGE_MS ? 'Entry paused · quote age ' + (age/1000).toFixed(1) + 's exceeds 30s' : '';
}

function entryDirectionReason_(state, side, now) {
  const age = entryAgeReason_(state.tickMs, now);
  if (age) return age;
  if (!['CE','PE'].includes(side)) return 'No direction';
  const sign = side === 'CE' ? 1 : -1;
  if (state.symbol !== 'NIFTY') {
    return sign * state.dSpot5m > 0 ? '' : 'Waiting for five-minute directional support';
  }
  const check = state.indexCheck, chart = state.chartMetrics;
  if (!check || !check.confirmed || !chart || parseNseTimestamp_(chart.timestamp) !== state.tickMs) {
    return 'Waiting for same-second NIFTY confirmation';
  }
  const recent = state.entryIndex;
  const ts = recent && parseNseTimestamp_(recent.timestamp);
  if (!ts || ts < state.tickMs || ts > (state.receivedMs || now) || ts > now ||
      now - ts > MAX_INDEX_AGE_MS || !(recent.count > 0 && recent.low > 0 &&
        Number.isFinite(recent.high) && recent.high >= recent.low)) {
    return 'Waiting for a NIFTY update within 10s';
  }
  // A later index print can only veto a signal, never increase its score.
  if (side === 'CE' ? recent.high < check.low : recent.low > check.high) {
    return 'Index reversed after the option quote';
  }
  if (!(Number.isFinite(chart.dSpot1m) && sign * chart.dSpot1m > 0 &&
        Number.isFinite(chart.dSpot5m) && sign * chart.dSpot5m > 0)) {
    return 'Waiting for one- and five-minute NIFTY agreement';
  }
  return '';
}

// Both observations must independently pass the full contract filters.
function entryConfirmation_(state, candidate, prior, now) {
  const side = candidate.side;
  const next = {build:BUILD_ID, symbol:state.symbol, expiry:state.expiry, side, strike:candidate.strike,
    tickMs:state.tickMs, tsMs:now, ask:candidate.ask, volume:candidate.volume,
    low:state.indexCheck ? state.indexCheck.low : state.spot,
    high:state.indexCheck ? state.indexCheck.high : state.spot};
  const reason = entryDirectionReason_(state, side, now);
  if (reason) return {reason, next:null};
  if (!(candidate.ask >= candidate.bid && candidate.bid > 0 && candidate.volume > 0)) {
    return {reason:'Waiting for executable quotes and traded volume', next:null};
  }
  if (!prior || prior.build !== BUILD_ID || prior.symbol !== next.symbol || prior.expiry !== next.expiry ||
      prior.side !== side || prior.strike !== next.strike || prior.tickMs !== state.previousTick ||
      next.tickMs <= prior.tickMs || next.tickMs - prior.tickMs > MAX_CONFIRMATION_GAP_MS ||
      prior.tsMs >= now || entryAgeReason_(prior.tickMs, prior.tsMs)) {
    return {reason:'Waiting for another qualifying quote on the same contract', next};
  }
  if (!(side === 'CE' ? next.low > prior.high : next.high < prior.low)) {
    return {reason:'Waiting for directional follow-through', next};
  }
  if (!(candidate.bid > prior.ask && candidate.volume > prior.volume)) {
    return {reason:'Bid must clear the prior ask on rising volume', next};
  }
  return {reason:'', next:null};
}

function runPaperTradeEngine_(ss, cfg, props, state) {
  const openJson = props.getProperty(PROP_KEYS.PAPER_OPEN);
  let openPos = openJson ? JSON.parse(openJson) : null;
  const paperSh = ss.getSheetByName(SHEET_NAMES.PAPER);
  const summary = { status: 'FLAT', contract: '--', entryAsk: 0, currBid: 0, mtmRs: 0 };

  if (!paperSh || (!cfg.paperEnabled && !openPos)) {
    props.deleteProperty(PROP_KEYS.SIGNAL_STREAK);
    summary.reason = !paperSh ? 'Journal unavailable' : 'Paper trading disabled';
    return summary;
  }

  const nowMs = state.nowMs || Date.now();
  const spotScale = state.spot > 0 ? state.spot / 25000 : 1;
  const istHHMM = Number(Utilities.formatDate(new Date(), 'Asia/Kolkata', 'HHmm'));
  const marketIsOpen = isMarketOpenStatus_(state.marketStatus);

  const recordPaperExit_ = (closedPos, exitBid, mtmRs, reasonStr) => {
    try {
      props.setProperty(
        PROP_KEYS.LAST_EXIT,
        JSON.stringify({
          tsMs: nowMs,
          symbol: closedPos.symbol || state.symbol,
          side: closedPos.side,
          contract: closedPos.contract,
          entryAsk: closedPos.entryAsk,
          exitBid: exitBid,
          bestSpot: closedPos.bestSpot || state.spot,
          mtmRs: mtmRs,
          reason: reasonStr,
        })
      );
    } catch (e) {}
  };

  // 1. Manage existing open position
  if (openPos) {
    if (openPos.rowIdx < 4 || paperSh.getRange(openPos.rowIdx, 1).getValue() !== openPos.tradeId) {
      throw Error('Open paper position does not match the journal. Check the trade ID.');
    }
    if (!(openPos.lastBid > 0)) throw Error('No verified bid for the open paper position.');
    // Prevent cross-day or post-expiry PAUSED deadlock if feeder stopped before 15:25 IST
    const todayIst = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
    const entryIst = openPos.entryTsMs
      ? Utilities.formatDate(new Date(openPos.entryTsMs), 'Asia/Kolkata', 'yyyy-MM-dd')
      : todayIst;
    const posExpired =
      Boolean(openPos.expiry) && parseNseDate_(openPos.expiry, 15, 30, 0) < nowMs;
    if (entryIst !== todayIst || posExpired) {
      const settleBid = openPos.lastBid;
      const settleMtm = (settleBid - openPos.entryAsk) * openPos.lotSize;
      const settleReason = posExpired ? 'EXPIRY (LAST MARK)' : 'PRIOR DAY (LAST MARK)';
      updatePaperRow_(
        paperSh,
        openPos.rowIdx,
        settleBid,
        openPos.peakBid,
        openPos.ratchetSl || 0,
        openPos.entryScore || 0,
        state.istNowStr + ' CLOSED',
        settleReason,
        settleMtm
      );
      props.deleteProperty(PROP_KEYS.PAPER_OPEN);
      recomputePaperHeader_(paperSh, null);
      return { status: 'CLOSED (' + settleReason + ')', contract: openPos.contract, entryAsk: openPos.entryAsk, currBid: settleBid, mtmRs: settleMtm };
    }
  }

  if (openPos) {
    // Guard against symbol or expiry switches evaluating against wrong option chain
    if (
      (openPos.symbol && openPos.symbol !== state.symbol) ||
      (openPos.expiry && openPos.expiry !== state.expiry)
    ) {
      const holdBid = openPos.lastBid;
      const holdMtm = (holdBid - openPos.entryAsk) * openPos.lotSize;
      return {
        status: 'PAUSED (' + openPos.symbol + ' ' + (openPos.expiry || '') + ')',
        contract: openPos.contract,
        entryAsk: openPos.entryAsk,
        currBid: holdBid,
        mtmRs: holdMtm,
      };
    }

    const matchRow = state.enriched.find((r) => r.strike === openPos.strike);
    const leg = matchRow ? (openPos.side === 'CE' ? matchRow.ce : matchRow.pe) : null;
    const rawBid = leg && leg.spreadPct != null && state.isFreshNseTick !== false ? leg.bid : 0;
    const validQuote = rawBid > 0;
    const currBid = validQuote ? rawBid : openPos.lastBid;
    openPos.lastBid = currBid;
    if (state.spot > 0) {
      openPos.bestSpot =
        openPos.side === 'CE'
          ? Math.max(openPos.bestSpot || state.spot, state.spot)
          : Math.min(openPos.bestSpot || state.spot, state.spot);
    }
    if (validQuote) {
      openPos.peakBid = Math.max(openPos.peakBid, currBid);
    }

    const pnlPct = openPos.entryAsk > 0 ? ((currBid - openPos.entryAsk) / openPos.entryAsk) * 100 : 0;
    const peakPct = openPos.entryAsk > 0 ? ((openPos.peakBid - openPos.entryAsk) / openPos.entryAsk) * 100 : 0;

    // v27 DTE-aware 3-Stage Green-Profit-Lock Ratchet:
    // Stage 1: +7% (>2 DTE) / +8% (<=2 DTE) => True breakeven lock (+0.5% to absorb 30s slippage)
    // Stage 2: +11% (>2 DTE) / +12% (<=2 DTE) => Lock >= +5% profit floor & trail 12% below peak
    // Stage 3: +22% (>180m) / +18% (<=180m) => Lock >= +10% profit floor & trail 12%/15% below peak
    const shortDte = (state.tteDays || 0) <= 2;
    const beArmPct = shortDte ? 8 : 7;
    const midArmPct = shortDte ? 12 : 11;
    const armPct = state.tteMinutes <= 180 ? 18 : 22;
    const trailMult = state.tteMinutes <= 180 ? 0.88 : 0.85;
    if (peakPct >= beArmPct) {
      openPos.ratchetSl = Math.max(openPos.ratchetSl || 0, Number((openPos.entryAsk * 1.005).toFixed(2)));
    }
    if (peakPct >= midArmPct) {
      const midTrail = Math.max(openPos.entryAsk * 1.05, openPos.peakBid * 0.88);
      openPos.ratchetSl = Math.max(openPos.ratchetSl || 0, Number(midTrail.toFixed(2)));
    }
    if (peakPct >= armPct) {
      const trailVal = Math.max(openPos.entryAsk * 1.10, openPos.peakBid * trailMult);
      openPos.ratchetSl = Math.max(openPos.ratchetSl || 0, Number(trailVal.toFixed(2)));
    }

    const sideScore = openPos.side === 'CE' ? state.conviction.ceTotal : state.conviction.peTotal;
    const oppScore = openPos.side === 'CE' ? state.conviction.peTotal : state.conviction.ceTotal;
    let exitReason = '';

    const holdMins = openPos.entryTsMs ? (nowMs - openPos.entryTsMs) / 60000 : 0;
    const hardStopPct = state.tteMinutes <= 180 ? -20 : -26;
    const spotAgainst5m = openPos.side === 'CE' ? (state.dSpot5m || 0) < -15 * spotScale : (state.dSpot5m || 0) > 15 * spotScale;
    if (state.tteMinutes <= 12 || istHHMM >= 1525) {
      exitReason = 'EOD / 0DTE AUTO CLOSE' + (validQuote ? '' : ' (LAST MARK)');
    } else if (validQuote && openPos.ratchetSl > 0 && currBid <= openPos.ratchetSl) {
      exitReason = 'RATCHET TRAIL HIT (' + openPos.ratchetSl.toFixed(2) + ')';
    } else if (validQuote && oppScore >= 68 && oppScore > sideScore + 10) {
      exitReason = 'CONVICTION FLIP (' + sideScore + ' vs ' + oppScore + ')';
    } else if (validQuote && pnlPct <= -16 && oppScore >= sideScore) {
      exitReason = 'OPPOSITE FLOW (' + sideScore + ' vs ' + oppScore + ')';
    } else if (validQuote && holdMins >= 5 && peakPct < 4 && pnlPct <= -9) {
      exitReason = 'THESIS STALLED (' + pnlPct.toFixed(1) + '% in ' + Math.round(holdMins) + 'm)';
    } else if (validQuote && holdMins >= 12 && peakPct < 5 && pnlPct <= -5) {
      exitReason = 'THESIS STALLED (' + pnlPct.toFixed(1) + '% in ' + Math.round(holdMins) + 'm)';
    } else if (validQuote && holdMins >= 20 && pnlPct <= -3 && sideScore < oppScore + 10) {
      exitReason = 'THESIS STALLED (' + pnlPct.toFixed(1) + '% in ' + Math.round(holdMins) + 'm)';
    } else if (validQuote && pnlPct <= -14 && (sideScore < 60 || spotAgainst5m)) {
      exitReason = 'THESIS INVALIDATED (' + pnlPct.toFixed(1) + '%)';
    } else if (validQuote && pnlPct <= hardStopPct) {
      exitReason = 'MAX RISK GUARD (' + pnlPct.toFixed(1) + '%)';
    } else if (validQuote && sideScore < 42 && pnlPct < -12) {
      exitReason = 'STRUCTURAL BREAKDOWN';
    }

    const mtmRs = (currBid - openPos.entryAsk) * openPos.lotSize;

    if (exitReason) {
      updatePaperRow_(paperSh, openPos.rowIdx, currBid, openPos.peakBid, openPos.ratchetSl || 0, openPos.entryScore || 0, state.istNowStr + ' CLOSED', exitReason, mtmRs);
      if (!exitReason.startsWith('EOD / 0DTE AUTO CLOSE')) {
        recordPaperExit_(openPos, currBid, mtmRs, exitReason);
      }
      props.deleteProperty(PROP_KEYS.PAPER_OPEN);
      recomputePaperHeader_(paperSh, null);
      return { status: 'CLOSED (' + exitReason + ')', contract: openPos.contract, entryAsk: openPos.entryAsk, currBid: currBid, mtmRs: mtmRs };
    } else {
      props.setProperty(PROP_KEYS.PAPER_OPEN, JSON.stringify(openPos));
      const holdNote = validQuote ? 'Holding (' + fmtSigned_(pnlPct, 1) + '%)' : 'Holding (QUOTE STALE)';
      updatePaperRow_(paperSh, openPos.rowIdx, currBid, openPos.peakBid, openPos.ratchetSl || 0, openPos.entryScore || 0, validQuote ? 'OPEN (LIVE)' : 'OPEN (LAST MARK)', holdNote, mtmRs);
      recomputePaperHeader_(paperSh, { contract: openPos.contract, mtmRs: mtmRs });
      return { status: 'OPEN ' + openPos.side, reason: holdNote, contract: openPos.contract, entryAsk: openPos.entryAsk, currBid: currBid, mtmRs: mtmRs };
    }
  }

  // 2. Block phantom entries outside active intraday trading window (09:16-15:19 IST, >18m TTE, Market Open)
  const quoteHHMM = Number(Utilities.formatDate(new Date(state.tickMs), 'Asia/Kolkata', 'HHmm'));
  const entryWindowOpen = cfg.paperEnabled && marketIsOpen && quoteHHMM >= 916 && istHHMM >= 916 && istHHMM < 1520 && state.tteMinutes > 18;
  if (!entryWindowOpen) {
    summary.reason = !marketIsOpen ? 'Market closed or unconfirmed' :
      state.tteMinutes <= 18 ? 'Too close to expiry' : 'Outside entry hours · 09:16 to 15:19 IST';
    props.deleteProperty(PROP_KEYS.SIGNAL_STREAK);
    recomputePaperHeader_(paperSh, null);
    return summary;
  }

  // 3. Look for new clean option buyer entry (Chop Hysteresis + Distinct-Tick Persistence + Anti-Chase Cooldown)
  const blockedAge = entryAgeReason_(state.tickMs, Date.now());
  if (blockedAge) {
    props.deleteProperty(PROP_KEYS.SIGNAL_STREAK);
    summary.reason = blockedAge;
    return summary;
  }
  if (state.indexCheck && !state.indexCheck.confirmed) {
    props.deleteProperty(PROP_KEYS.SIGNAL_STREAK);
    summary.reason = state.indexCheck.reason;
    return summary;
  }
  if (state.isFreshNseTick === false) {
    props.deleteProperty(PROP_KEYS.SIGNAL_STREAK);
    summary.reason = 'Incomplete or stale quotes';
    return summary;
  }
  const nearMaxPainCrush =
    state.tteDays < 0.8 &&
    (state.dStraddle15mPct || 0) < -2.5 &&
    state.maxPain > 0 &&
    Math.abs(state.spot - state.maxPain) / state.spot < 0.0012;
  const hasWalls = state.callWall > 0 && state.putWall > 0;
  const wallSpan = hasWalls ? state.callWall - state.putWall : 999999;
  const singleWallPin = hasWalls && state.callWall === state.putWall && Math.abs(state.spot - state.callWall) <= 65 * spotScale;
  const insideNarrowVise = (wallSpan > 0 && wallSpan <= 100 * spotScale && state.spot < state.callWall && state.spot > state.putWall) || singleWallPin;
  const sideCand = state.conviction.topSide;
  const wallBreak =
    sideCand === 'CE'
      ? state.callWall > 0 && state.spot > state.callWall
      : state.putWall > 0 && state.spot < state.putWall;
  const rawChoppy = Boolean(state.chop && state.chop.isChoppy);
  const currEr15 = state.chop && state.chop.er15m != null ? Number(state.chop.er15m) : 1;
  if (rawChoppy) {
    props.setProperty(PROP_KEYS.LAST_CHOP_MS, String(nowMs));
  } else if (currEr15 >= 0.42) {
    props.deleteProperty(PROP_KEYS.LAST_CHOP_MS);
  }
  const lastChopMs = Number(props.getProperty(PROP_KEYS.LAST_CHOP_MS) || 0);
  const hasRange20m = state.rangeMinSpot > 0 && state.rangeMaxSpot > 0;
  const rangeBreak20m =
    !hasRange20m ||
    (sideCand === 'CE'
      ? state.spot >= state.rangeMaxSpot + 5 * spotScale
      : state.spot <= state.rangeMinSpot - 5 * spotScale);
  const recentChopHysteresis = !wallBreak && currEr15 < 0.42 && !rangeBreak20m && lastChopMs > 0 && nowMs - lastChopMs <= 180000;
  const microChop5m = Boolean(
    !wallBreak &&
      !rangeBreak20m &&
      state.chartMetrics &&
      state.chartMetrics.er5m != null &&
      Number(state.chartMetrics.er5m) < 0.26 &&
      Number(state.chartMetrics.path5m || 0) >= 12 * spotScale
  );
  const choppyRegime = (rawChoppy && !wallBreak) || recentChopHysteresis || microChop5m;
  const ivCrushing =
    state.dStraddle5m != null &&
    state.greekSummary &&
    state.greekSummary.ivVsVwap != null &&
    Number(state.greekSummary.ivVsVwap) <= -0.35 &&
    (state.dStraddle5m || 0) <= 0 &&
    !wallBreak;
  const straddleCrushing =
    (state.dStraddle15mPct || 0) < -2.2 ||
    (state.dStraddle5m || 0) < -Math.max(2.0 * spotScale, (state.atmStraddle || 0) * 0.025) ||
    ivCrushing;
  const inBan = Boolean(state.smartMoney && state.smartMoney.inBan);
  const adaptive = state.adaptiveParams || { scoreBoost: 0, deltaCap: 0.68 };
  const tightChopFilter = nearMaxPainCrush || insideNarrowVise || choppyRegime || straddleCrushing;
  const gate = paperGate_(cfg.entryThreshold, Number(adaptive.scoreBoost) || 0, state.totalNetGex, tightChopFilter, istHHMM);
  const reqScore = gate.score, reqEdge = gate.edge;
  summary.gate = gate;

  // v25 Counter-Trend Structure Guard (stops counter-DayOpen dips vs strong opposite Session OI like Friday T-001)
  const dayOpenDiffPct = state.dayOpenSpot > 0 ? ((state.spot - state.dayOpenSpot) / state.dayOpenSpot) * 100 : 0;
  const decAct = state.liveDecoder ? (sideCand === 'CE' ? state.liveDecoder.ceAction : state.liveDecoder.peAction) : '';
  const counterTrendPe =
    sideCand === 'PE' &&
    !wallBreak &&
    dayOpenDiffPct > 0.05 &&
    state.pcrChgOi != null && state.pcrChgOi >= 1.30 &&
    (!state.chartMetrics || !state.chartMetrics.orbReady || state.spot >= state.chartMetrics.orb15Low) &&
    !(state.conviction.topScore >= 89 && decAct === 'ROLL DOWN');
  const counterTrendCe =
    sideCand === 'CE' &&
    !wallBreak &&
    dayOpenDiffPct < -0.05 &&
    state.pcrChgOi != null && state.pcrChgOi <= 0.72 &&
    (state.totalCeChgOi || 0) > 0 &&
    (!state.chartMetrics || !state.chartMetrics.orbReady || state.spot <= state.chartMetrics.orb15High) &&
    !(state.conviction.topScore >= 89 && decAct === 'ROLL UP');
  const counterTrendBlocked = counterTrendPe || counterTrendCe;

  // v25 Late-Day Exhaustion Guard (after 14:35 IST, only enter >= 85 explicit breakout with NetChgOI alignment — stops T-003 stalls)
  const explicitRangeBreak =
    hasRange20m &&
    (sideCand === 'CE'
      ? state.spot >= state.rangeMaxSpot + 5 * spotScale
      : state.spot <= state.rangeMinSpot - 5 * spotScale);
  const lateNetOiAligned = Number.isFinite(state.dNetChgOi5m) &&
    (sideCand === 'CE' ? state.dNetChgOi5m > 0 : state.dNetChgOi5m < 0);
  const lateDayBlocked = istHHMM >= 1435 && !(state.conviction.topScore >= 85 && (wallBreak || explicitRangeBreak) && lateNetOiAligned);

  // v26 Post-Flush Bounce & Extreme Long-Gamma Pinning Guard (blocks 15-Dec T-001 style bottom/top chases)
  const swing20m = hasRange20m ? Math.max(0, state.rangeMaxSpot - state.rangeMinSpot) : 0;
  const distFrom20mExt = hasRange20m
    ? Math.max(0, sideCand === 'CE' ? state.rangeMaxSpot - state.spot : state.spot - state.rangeMinSpot)
    : 0;
  const exhaustedBounceBlocked =
    !wallBreak &&
    hasRange20m &&
    swing20m >= 40 * spotScale &&
    distFrom20mExt >= 10 * spotScale &&
    !(state.totalNetGex < 0 && state.conviction.topScore >= 89);
  const extremeLongGammaPinBlocked =
    !wallBreak &&
    hasRange20m &&
    (state.totalNetGex || 0) >= 50000 &&
    distFrom20mExt > 4 * spotScale &&
    state.conviction.topScore < 90;
  const chasePinBlocked = exhaustedBounceBlocked || extremeLongGammaPinBlocked;

  let cooldownBlocked = false;
  let lastExitObj = null;
  try {
    const rawExit = props.getProperty(PROP_KEYS.LAST_EXIT);
    lastExitObj = rawExit ? JSON.parse(rawExit) : null;
  } catch (e) {}
  if (lastExitObj && lastExitObj.symbol === state.symbol && lastExitObj.side === sideCand) {
    const sinceExitMs = nowMs - (lastExitObj.tsMs || 0);
    const brokePrevBest =
      sideCand === 'CE'
        ? state.spot >= (lastExitObj.bestSpot || 0) + 10 * spotScale
        : state.spot <= (lastExitObj.bestSpot || Infinity) - 10 * spotScale;
    if (lastExitObj.mtmRs <= 0) {
      if (sinceExitMs < 720000 && !(state.conviction.topScore >= 84 && brokePrevBest)) {
        cooldownBlocked = true;
      }
    } else if (sinceExitMs < 1800000 && !brokePrevBest && state.conviction.topScore < 92) {
      cooldownBlocked = true;
    }
  }

  const reason = inBan ? 'Exchange ban' :
    !state.tickSeconds || state.tickSeconds > MAX_CONFIRMATION_GAP_MS/1000 ? 'Waiting for consecutive fresh observations' :
    !['ce','pe'].includes(state.conviction.verdictTone) ? 'No directional setup' :
    counterTrendBlocked ? 'Countertrend filter' : lateDayBlocked ? 'Late breakout or OI confirmation missing' :
    cooldownBlocked ? 'Re-entry cooldown' : chasePinBlocked ? 'Exhaustion or gamma pin' :
    state.conviction.topScore < reqScore ? 'Score below threshold' :
    state.conviction.edge < reqEdge ? 'Insufficient score gap' : '';
  summary.reason = reason || entryDirectionReason_(state, sideCand, Date.now());
  if (summary.reason) {
    props.deleteProperty(PROP_KEYS.SIGNAL_STREAK);
  } else {
    const side = sideCand;
    const slopeOk = side === 'CE' ? (state.dSpot5m || 0) >= -5 * spotScale : (state.dSpot5m || 0) <= 5 * spotScale;
    const notOverextended = wallBreak || (side === 'CE' ? (state.dSpot5m || 0) <= 32 * spotScale : (state.dSpot5m || 0) >= -32 * spotScale);
    const wallClear =
      side === 'CE'
        ? !state.callWall || state.spot > state.callWall || ((state.callWall - state.spot) / state.spot) * 100 >= 0.14
        : !state.putWall || state.spot < state.putWall || ((state.spot - state.putWall) / state.spot) * 100 >= 0.14;
    const candidates = side === 'CE' ? state.picks.ce : state.picks.pe;
    const maxEntryDelta = state.tteMinutes <= 180 ? Math.min(0.64, Number(adaptive.deltaCap) || 0.68) : (Number(adaptive.deltaCap) || 0.68);
    const best =
      candidates &&
      candidates.find((c) => {
        if (
          !(c.bid > 0 && c.ask >= c.bid) ||
          Math.abs(c.delta) < cfg.minDelta || Math.abs(c.delta) > Math.min(cfg.maxDelta, maxEntryDelta) ||
          c.score < 65 ||
          c.regime === 'SHORT BUILD' ||
          c.spreadPct > cfg.maxSpreadPct ||
          c.ltp < 10 ||
          !(c.tickLtpDelta > 0) ||
          (!wallBreak && (c.ivVsVwap || 0) <= -0.50 && (state.dStraddle5m || 0) <= 0)
        ) {
          return false;
        }
        const candContract = state.symbol + ' ' + state.expiry + ' ' + c.strike + ' ' + c.side;
        if (
          lastExitObj &&
          lastExitObj.contract === candContract &&
          nowMs - (lastExitObj.tsMs || 0) < 2700000 &&
          lastExitObj.exitBid > 0
        ) {
          const askPx = c.ask;
          const brokePrevBest =
            side === 'CE'
              ? state.spot >= (lastExitObj.bestSpot || 0) + 10 * spotScale
              : state.spot <= (lastExitObj.bestSpot || Infinity) - 10 * spotScale;
          if (!brokePrevBest && askPx > lastExitObj.exitBid * 0.96) return false;
        }
        return true;
      });
    summary.reason = !slopeOk ? 'Momentum against entry' : !notOverextended ? 'Move extended' :
      !wallClear ? 'Insufficient wall clearance' : !best ? 'No contract passed liquidity and risk limits' : '';
    if (summary.reason) {
      props.deleteProperty(PROP_KEYS.SIGNAL_STREAK);
    } else {
      let prior = null;
      try { prior = JSON.parse(props.getProperty(PROP_KEYS.SIGNAL_STREAK) || 'null'); } catch (err) {}
      const confirmation = entryConfirmation_(state, best, prior, Date.now());
      if (confirmation.next) props.setProperty(PROP_KEYS.SIGNAL_STREAK, JSON.stringify(confirmation.next));
      else props.deleteProperty(PROP_KEYS.SIGNAL_STREAK);
      if (confirmation.reason) {
        summary.reason = confirmation.reason;
        return summary;
      }
      const entryAsk = best.ask;
      const initBid = best.bid;
      const nextRow = Math.max(4, paperSh.getLastRow() + 1);
      const decisionMs = Date.now();
      summary.reason = entryDirectionReason_(state, side, decisionMs);
      if (summary.reason) return summary;
      if (Number(Utilities.formatDate(new Date(decisionMs), 'Asia/Kolkata', 'HHmm')) >= 1520) {
        summary.reason = 'Outside entry hours';
        return summary;
      }
      Object.assign(state.entryAudit, {entered:true, decisionMs, ageMs:decisionMs - state.tickMs,
        side, strike:best.strike, priorTickMs:prior.tickMs, priorAsk:prior.ask, bid:best.bid,
        volumeDelta:best.volume - prior.volume, priorAgeMs:prior.tsMs - prior.tickMs,
        priorLow:prior.low, priorHigh:prior.high, dSpot1m:state.chartMetrics && state.chartMetrics.dSpot1m,
        dSpot5m:state.symbol === 'NIFTY' ? state.chartMetrics.dSpot5m : state.dSpot5m});
      const tradeId = 'T-' + String(nextRow - 3).padStart(3, '0');
      const newPos = {
        tradeId: tradeId,
        rowIdx: nextRow,
        entryTsMs: decisionMs,
        symbol: state.symbol,
        expiry: state.expiry,
        side: best.side,
        strike: best.strike,
        contract: state.symbol + ' ' + state.expiry + ' ' + best.strike + ' ' + best.side,
        lotSize: state.lotSize,
        entryAsk: entryAsk,
        lastBid: initBid,
        bestSpot: state.spot,
        entryScore: state.conviction.topScore,
        peakBid: initBid,
        ratchetSl: 0,
      };
      paperSh.getRange(nextRow, 1, 1, 14).setValues([[
        tradeId,
        "'" + formatIstTime_(new Date(decisionMs)),
        state.symbol,
        best.side,
        newPos.contract,
        state.lotSize,
        entryAsk,
        initBid,
        initBid,
        0,
        state.conviction.topScore,
        'OPEN (LIVE)',
        state.conviction.verdict,
        (initBid - entryAsk) * state.lotSize,
      ]]);
      props.setProperty(PROP_KEYS.PAPER_OPEN, JSON.stringify(newPos));
      recomputePaperHeader_(paperSh, { contract: newPos.contract, mtmRs: (initBid - entryAsk) * state.lotSize });
      return { status: 'ENTERED ' + best.side, gate: gate, contract: newPos.contract, entryAsk: entryAsk, currBid: initBid, mtmRs: (initBid - entryAsk) * state.lotSize };
    }
  }

  recomputePaperHeader_(paperSh, null);
  return summary;
}

function updatePaperRow_(sh, rowIdx, currBid, peakBid, ratchetSl, entryScore, statusStr, reasonStr, mtmRs) {
  sh.getRange(rowIdx, 8, 1, 7).setValues([[
    Number(currBid.toFixed(2)),
    Number(peakBid.toFixed(2)),
    Number(ratchetSl.toFixed(2)),
    entryScore,
    statusStr,
    reasonStr,
    Math.round(mtmRs),
  ]]);
}

function recomputePaperHeader_(sh, openInfo) {
  const lastRow = sh.getLastRow();
  let total = 0;
  let wins = 0;
  let realized = 0;
  let openMtm = openInfo ? Math.round(openInfo.mtmRs) : 0;

  if (lastRow >= 4) {
    const data = sh.getRange(4, 12, lastRow - 3, 3).getValues();
    data.forEach((r) => {
      if (String(r[0]).indexOf('CLOSED') >= 0) {
        total++;
        const pnl = Number(r[2]) || 0;
        realized += pnl;
        if (pnl > 0) wins++;
      }
    });
  }
  const wr = total > 0 ? ((wins / total) * 100).toFixed(1) + '%' : '0.0%';
  sh.getRange('A2:N2').setValues([[
    'Total Closed', total,
    'Open Pos', openInfo ? openInfo.contract : 'NONE',
    'Wins', wins,
    'Win Rate', wr,
    'Realized (Rs)', Math.round(realized),
    'Open MTM (Rs)', openMtm,
    'Gross P&L (Rs)', Math.round(realized + openMtm),
  ]]);
}

/* ========================================================================== */
/* 9. BATCH RENDERERS FOR ALL SHEETS                                          */
/* ========================================================================== */

function renderTerminalSheet_(ctx) {
  const sh = ctx.ss.getSheetByName(SHEET_NAMES.TERMINAL);
  if (!sh) return;

  const statusText = ctx.mktInfo.marketStatus || 'UNKNOWN';
  const gapText = ctx.change.seconds ? 'Tick gap ' + ctx.change.seconds + 's' : 'Awaiting comparable tick';
  const atmCheck = ctx.inputAudit.indexCheck;
  const checkText = atmCheck ? (atmCheck.confirmed ? '   •   ATM confirmed' : '   •   ATM unconfirmed') : '';
  const showChange = (price, change) => price > 0
    ? price.toFixed(2) + (change == null ? '' : ' (' + fmtSigned_(change, 2) + ')') : 'N/A';
  sh.getRange('A2:N2').setValues([[
    'STATUS', statusText,
    'SYMBOL', ctx.symbol,
    'EXPIRY / DTE', ctx.expiry + ' (' + ctx.tte.label + ')',
    'NSE TICK', ctx.nseTimestamp,
    'LAST SYNC (IST)', ctx.istNowStr,
    'CYCLE / AGE AT SYNC', '#' + ctx.cycle + ' · ' + ctx.ageSeconds + 's',
    ctx.sourceQuote ? 'AGE AT FETCH' : 'FEED MODE',
    ctx.sourceQuote ? 'NSE · ' + (ctx.sourceQuote.ageMs / 1000).toFixed(1) + 's' : ctx.source,
  ]]);

  sh.getRange('A3:E3')
    .setValue(ctx.conviction.verdict)
    .setBackground(ctx.conviction.verdictBg)
    .setFontColor(ctx.conviction.verdictFg);
  sh.getRange('F3:N3').setValue(ctx.conviction.verdictReason);
  setStatusLine_(sh, gapText + checkText + '   •   ' + ctx.inputAudit.totals.strikes + ' strikes    •    PAPER   /   ' + ctx.paperSummary.detail + '    •    ' + ctx.blockStatus.label +
    (ctx.blockStatus.eligible ? ' counted' : ' excluded'), /^(OPEN|ENTERED)/.test(ctx.paperSummary.status));

  const gexRegime = ctx.totalNetGex < 0 ? 'SHORT GAMMA (TREND)' : 'LONG GAMMA (PIN)';
  const runway =
    ctx.conviction.topSide === 'CE'
      ? (ctx.callWall.strike - ctx.spot).toFixed(0) + ' pts to Call Wall'
      : (ctx.spot - ctx.putWall.strike).toFixed(0) + ' pts to Put Wall';

  const ffmcTag = ctx.indicesInfo.breadth.ffmcUpPct != null ? ' (' + Math.round(ctx.indicesInfo.breadth.ffmcUpPct) + '%wt)' : '';
  const leftBlock = [
    ['Chain spot / Δ', showChange(ctx.spot, ctx.change.spot), 'Futures LTP', ctx.futObj.ltp ? ctx.futObj.ltp.toFixed(2) + ' (' + fmtSigned_(ctx.futObj.pChange, 2) + '%)' : 'N/A', 'Basis (Fut-Spot)', ctx.futObj.ltp ? fmtSigned_(ctx.futObj.basis, 2) : 'N/A', ''],
    ['India VIX (Chg%)', ctx.indicesInfo.vix.last ? ctx.indicesInfo.vix.last.toFixed(2) + ' (' + fmtSigned_(ctx.indicesInfo.vix.percentChange, 2) + '%)' : 'N/A', 'Futures OI', ctx.futObj.oi ? fmtLakh_(ctx.futObj.oi) : 'N/A', 'Fut Volume', ctx.futObj.volume ? fmtLakh_(ctx.futObj.volume) : 'N/A', ''],
    ['ATM Strike', ctx.atmStrike, ctx.change.rolled ? 'ATM Straddle (roll)' : 'ATM Straddle', showChange(ctx.atmStraddle, ctx.change.atm), 'Implied Move', ctx.atmStraddle ? '±' + ctx.impliedMovePts.toFixed(0) + ' (' + ctx.impliedMovePct.toFixed(2) + '%)' : 'N/A', ''],
    ['Synthetic Spot', ctx.syntheticSpot.toFixed(1), 'PCR (Total OI)', ctx.pcrOi.toFixed(2), 'PCR (ChgOI)', ctx.pcrChgOi == null ? 'N/A' : ctx.pcrChgOi.toFixed(2), ''],
    ['Market Breadth', 'A:' + ctx.indicesInfo.breadth.advances + ' D:' + ctx.indicesInfo.breadth.declines + ffmcTag, 'GIFT Nifty', ctx.mktInfo.giftNifty || '--', 'Lot / TTE Mins', ctx.lotSize + ' / ' + Math.round(ctx.tte.minutes) + 'm', ''],
  ];
  sh.getRange('A6:G10').setValues(leftBlock);

  const rightBlock = [
    ['CE Conviction', ctx.conviction.ceTotal + ' / 100', 'PE Conviction', ctx.conviction.peTotal + ' / 100', 'Edge Δ', ctx.conviction.topSide + ' +' + ctx.conviction.edge],
    ['Dealer Net GEX', ctx.totalNetGex.toFixed(1) + ' Cr', 'Gamma Regime', gexRegime, 'Gamma Flip', ctx.gammaFlip || '--'],
    ['Call Wall (OI)', ctx.callWall.strike + ' (' + fmtLakh_(ctx.callWall.oi) + ')', 'Put Wall (OI)', ctx.putWall.strike + ' (' + fmtLakh_(ctx.putWall.oi) + ')', 'Max Pain', ctx.maxPain],
    ['Call Wall (+ChgOI)', ctx.callChgWall.strike + ' (' + fmtLakh_(ctx.callChgWall.chgOi) + ')', 'Put Wall (+ChgOI)', ctx.putChgWall.strike + ' (' + fmtLakh_(ctx.putChgWall.chgOi) + ')', 'Wall Runway', runway],
    ['Paper Pos', ctx.paperSummary.status, 'Paper Entry/Bid', ctx.paperSummary.entryAsk + ' / ' + ctx.paperSummary.currBid, 'Paper MTM', 'Rs ' + Math.round(ctx.paperSummary.mtmRs)],
  ];
  sh.getRange('I6:N10').setValues(rightBlock);

  // Pillar matrix rows 14-19
  const pillarRows = ctx.conviction.pillars.map((p) => {
    const win = p.ce > p.pe + 4 ? 'CE' : p.pe > p.ce + 4 ? 'PE' : 'TIE';
    return [p.name, p.weight, p.ce, p.pe, win, Math.abs(p.ce - p.pe), p.note];
  });
  sh.getRange('A14:G19').setValues(pillarRows);

  // Best CE & PE Contract Picks rows 23-28
  const pickRows = [];
  const pushSide = (arr, sideLabel) => {
    for (let i = 0; i < 3; i++) {
      const p = arr[i];
      if (!p) {
        pickRows.push([sideLabel, '#' + (i + 1), ...new Array(11).fill(''), 'NO LIQUID CANDIDATE']);
      } else {
        pickRows.push([
          sideLabel,
          '#' + (i + 1),
          p.strike,
          Number(p.ltp.toFixed(2)),
          p.bid.toFixed(2) + ' / ' + p.ask.toFixed(2),
          Number(p.spreadPct.toFixed(2)),
          Number(p.iv.toFixed(1)),
          Number(p.delta.toFixed(2)),
          Number(p.gamma.toFixed(5)),
          Number(p.thetaHr.toFixed(2)),
          Number(p.gammaThetaRatio.toFixed(1)),
          p.tickLtpDelta ?? '',
          Math.round(p.lotCost),
          p.score + '/100 | ' + p.regime,
        ]);
      }
    }
  };
  pushSide(ctx.picks.ce, 'CE');
  pushSide(ctx.picks.pe, 'PE');
  sh.getRange('A23:N28').setValues(pickRows);

  sh.getRange('A29:N29').setValue(
    '💼 PAPER ENGINE: ' +
      ctx.paperSummary.status +
      ' | Contract: ' +
      ctx.paperSummary.contract +
      ' | Entry: ' +
      ctx.paperSummary.entryAsk +
      ' | Bid: ' +
      ctx.paperSummary.currBid +
      ' | Live MTM: Rs ' +
      Math.round(ctx.paperSummary.mtmRs)
  );

  // Row 30: Live tick adjustment Decoder (Line 1) + D-1 EOD FII/DII & Deep NSE Intel (Line 2) — stays cleanly above Row 31 charts!
  try {
    const r30 = sh.getRange('A30:N30');
    if (!sh.getRange('A30').isPartOfMerge()) {
      r30.merge();
    }
    r30.setWrap(true).setVerticalAlignment('middle');
    const decLine = ctx.liveDecoder
      ? '🔎 LIVE DECODER (' + ctx.liveDecoder.window + '): ' + ctx.liveDecoder.summary
      : '🔎 LIVE DECODER: Warming up tick/5m strike deltas...';
    const clocks = Object.entries(ctx.inputAudit.times).map(([key,ts]) => key + ' ' + (ts ? ts.split(' ').pop() : '—'));
    const parts = atmCheck ? [atmCheck.reason] : [];
    if (ctx.smartMoney && ctx.smartMoney.partDate) {
      const fiiVolTag = ctx.smartMoney.volAsOf ? ' (Vol ' + ctx.smartMoney.volAsOf + ' ' + fmtLakh_(ctx.smartMoney.fiiFutIdxVolNet) + ')' : '';
      const stkTag = ctx.smartMoney.fiiFutStkNet ? ' | StkFut: ' + fmtLakh_(ctx.smartMoney.fiiFutStkNet) : '';
      parts.push(
        'EOD FII/DII (' + ctx.smartMoney.partDate + '): IdxFut ' + fmtLakh_(ctx.smartMoney.fiiFutIdxNet) + fiiVolTag +
        stkTag +
        ' (' + ctx.smartMoney.smartBias + ')' +
        (ctx.smartMoney.cashDate ? ' | Cash ' + ctx.smartMoney.cashDate + ' ' + fmtSigned_(ctx.smartMoney.fiiCashNet, 0) + '/' + fmtSigned_(ctx.smartMoney.diiCashNet, 0) + 'Cr' : '')
      );
    }
    if (ctx.liveInstFlow) {
      const blkStr = ctx.blockStatus.eligible ? 'Blocks ' + fmtSigned_(ctx.liveInstFlow.blockNetCr, 0) + 'Cr' + (ctx.liveInstFlow.topBlock ? ' (' + ctx.liveInstFlow.topBlock + ')' : '') : '';
      const actStr = (ctx.liveInstFlow.callsValCr || ctx.liveInstFlow.putsValCr)
        ? 'ActOpt CE/PE: ' + (ctx.liveInstFlow.callsValCr || 0) + '/' + (ctx.liveInstFlow.putsValCr || 0) + 'Cr'
        : (ctx.liveInstFlow.topActiveCe || ctx.liveInstFlow.topActivePe ? 'ActCE/PE: ' + (ctx.liveInstFlow.topActiveCe || '--') + ' / ' + (ctx.liveInstFlow.topActivePe || '--') : '');
      const otrStr = ctx.liveInstFlow.foOrdersToTrade ? 'O/T: ' + ctx.liveInstFlow.foOrdersToTrade + 'x' : '';
      const relStr = ctx.liveInstFlow.idxOptPremRelPct ? 'RelOpt: ' + fmtSigned_(ctx.liveInstFlow.idxOptPremRelPct, 1) + '%' : '';
      if (blkStr || actStr || otrStr || relStr) parts.push([blkStr, actStr, otrStr, relStr].filter(Boolean).join(' | '));
    }
    if (ctx.greekSummary && (ctx.greekSummary.atmCeIvVwap || ctx.greekSummary.avgVolga || ctx.greekSummary.netCharm)) {
      const gSub = [];
      if (ctx.greekSummary.atmCeIvVwap) gSub.push('IV-VWAP ' + fmtSigned_(ctx.greekSummary.ivVsVwap || 0, 2) + '%');
      gSub.push('Vanna ' + fmtSigned_(ctx.greekSummary.netVanna || 0, 4));
      if (ctx.greekSummary.netCharm) gSub.push('Charm ' + fmtSigned_(ctx.greekSummary.netCharm, 4));
      if (ctx.greekSummary.avgVolga) gSub.push('Volga ' + fmtSigned_(ctx.greekSummary.avgVolga, 4));
      parts.push(gSub.join(' '));
    }
    if (ctx.rvPct != null && ctx.rvPct > 0) {
      parts.push('Annual vol ' + ctx.inputAudit.rvDay + ' ' + Number(ctx.rvPct).toFixed(1) + '%');
    }
    if (ctx.preOpenFo && (ctx.preOpenFo.advances || ctx.preOpenFo.declines)) {
      parts.push('PreOpen F&O: ' + ctx.preOpenFo.advances + '/' + ctx.preOpenFo.declines + ' (B/S ' + (ctx.preOpenFo.buySellRatio || 1) + ')');
    }
    if (ctx.chartMetrics && ctx.chartMetrics.orbReady) {
      parts.push('ORB-15m: ' + ctx.chartMetrics.orb15Low + '–' + ctx.chartMetrics.orb15High + ' (ER ' + (ctx.chop ? ctx.chop.er15m.toFixed(2) : '--') + ')');
    }
    if (ctx.indicesInfo.breadth.topDrivers && ctx.indicesInfo.breadth.topDrivers.length) {
      parts.push('Top Wt: ' + ctx.indicesInfo.breadth.topDrivers.slice(0, 3).map((d) => d.sym + ' ' + fmtSigned_(d.pChg, 1) + '%').join(', '));
    }
    if (ctx.smartMoney && ctx.smartMoney.banList && ctx.smartMoney.banList.length) {
      parts.push('F&O Ban: ' + ctx.smartMoney.banList.join(','));
    }
    const intelLine = decLine + '\n' + (parts.length ? '🧠 DEEP NSE INTEL | ' + parts.join(' | ') : '🧠 DEEP NSE INTEL | Waiting for exchange Greeks & FII telemetry...');
    r30.setValue(intelLine + '\nNSE times (IST)   ' + clocks.join('   ·   ')).setBackground('#0f172a').setFontColor('#38bdf8').setFontWeight('bold').setFontSize(9);
  } catch (r30Err) {}
}

function renderChainSheet_(ctx) {
  const sh = ctx.ss.getSheetByName(SHEET_NAMES.CHAIN);
  if (!sh) return;

  const half = ctx.cfg.windowHalf;
  const start = Math.max(0, ctx.atmIdx - half);
  const end = Math.min(ctx.enriched.length - 1, ctx.atmIdx + half);
  const slice = ctx.enriched.slice(start, end + 1);
  if (!slice.length) return;

  const matrix = [];
  const bgMatrix = [];

  slice.forEach((row) => {
    const isAtm = row.strike === ctx.atmStrike;
    const isCeItm = row.strike < ctx.spot;
    const isPeItm = row.strike > ctx.spot;
    let wallTag = isAtm ? '★ ATM' : '';
    if (row.strike === ctx.callWall.strike) wallTag += (wallTag ? ' ' : '') + 'CALL_WALL';
    if (row.strike === ctx.putWall.strike) wallTag += (wallTag ? ' ' : '') + 'PUT_WALL';
    if (row.strike === ctx.maxPain) wallTag += (wallTag ? ' ' : '') + 'MAX_PAIN';

    matrix.push([
      row.ce.regime,
      row.ce.buyerScore,
      row.ce.tickLtpDelta ?? '',
      row.ce.spreadPct == null ? 'N/A' : Number(row.ce.spreadPct.toFixed(2)),
      row.ce.bidQty + '/' + row.ce.askQty,
      Number(row.ce.gammaThetaRatio.toFixed(1)),
      Number(row.ce.thetaDay.toFixed(1)),
      Number(row.ce.gamma.toFixed(5)),
      Number(row.ce.delta.toFixed(2)),
      row.ce.iv > 0 ? Number(row.ce.iv.toFixed(1)) : 'N/A',
      Number(row.ce.volOiRatio.toFixed(1)),
      row.ce.vol,
      row.ce.chgOi,
      row.ce.oi,
      Number(row.ce.ltp.toFixed(2)),
      Number(row.ce.pChg.toFixed(1)),
      row.strike,
      row.straddleLtp ?? '',
      Number(row.netGexCr.toFixed(2)),
      Number(row.strikePcr.toFixed(2)),
      wallTag || '--',
      Number(row.pe.pChg.toFixed(1)),
      Number(row.pe.ltp.toFixed(2)),
      row.pe.oi,
      row.pe.chgOi,
      row.pe.vol,
      Number(row.pe.volOiRatio.toFixed(1)),
      row.pe.iv > 0 ? Number(row.pe.iv.toFixed(1)) : 'N/A',
      Number(row.pe.delta.toFixed(2)),
      Number(row.pe.gamma.toFixed(5)),
      Number(row.pe.thetaDay.toFixed(1)),
      Number(row.pe.gammaThetaRatio.toFixed(1)),
      row.pe.bidQty + '/' + row.pe.askQty,
      row.pe.spreadPct == null ? 'N/A' : Number(row.pe.spreadPct.toFixed(2)),
      row.pe.tickLtpDelta ?? '',
      row.pe.buyerScore,
      row.pe.regime,
    ]);

    const rowBg = new Array(37);
    for (let c = 0; c < 37; c++) {
      if (isAtm) rowBg[c] = '#fef9c3';
      else if (c >= 16 && c <= 20) rowBg[c] = '#f1f5f9';
      else if (c < 16) rowBg[c] = isCeItm ? '#ecfdf5' : '#ffffff';
      else rowBg[c] = isPeItm ? '#fef2f2' : '#ffffff';
    }
    if (row.ce.regime.indexOf('COVER') >= 0 || row.ce.regime.indexOf('SQUEEZE') >= 0) rowBg[0] = '#bbf7d0';
    if (row.pe.regime.indexOf('COVER') >= 0 || row.pe.regime.indexOf('SQUEEZE') >= 0) rowBg[36] = '#fecaca';
    bgMatrix.push(rowBg);
  });

  // Clear stale trailing rows & backgrounds only beyond active slice (using getLastRow, not maxRows!)
  const lastRow = sh.getLastRow();
  if (lastRow > slice.length + 2) {
    sh.getRange(slice.length + 3, 1, lastRow - (slice.length + 2), 37).clearContent().setBackground(null);
  }

  const rng = sh.getRange(3, 1, matrix.length, 37);
  rng.setValues(matrix).setBackgrounds(bgMatrix).setFontSize(9);
}

function renderRadarSheet_(ctx) {
  const sh = ctx.ss.getSheetByName(SHEET_NAMES.RADAR);
  if (!sh) return;

  // 1. Top 12 Individual Strike Opportunities (prioritize 0.12 <= |Delta| <= 0.86 buyer sweet-spot!)
  const opps = [];
  const start = Math.max(0, ctx.atmIdx - 8);
  const end = Math.min(ctx.enriched.length - 1, ctx.atmIdx + 8);
  for (let i = start; i <= end; i++) {
    const r = ctx.enriched[i];
    if (r.ce.spreadPct != null && r.ce.ltp >= 8 && Math.abs(r.ce.delta) >= 0.10 && Math.abs(r.ce.delta) <= 0.86) {
      opps.push({ side: 'CE', strike: r.strike, leg: r.ce });
    }
    if (r.pe.spreadPct != null && r.pe.ltp >= 8 && Math.abs(r.pe.delta) >= 0.10 && Math.abs(r.pe.delta) <= 0.86) {
      opps.push({ side: 'PE', strike: r.strike, leg: r.pe });
    }
  }
  opps.sort((a, b) => b.leg.buyerScore - a.leg.buyerScore);
  const top12 = opps.slice(0, 12).map((o, idx) => [
    '#' + (idx + 1),
    o.side,
    o.strike,
    Number(o.leg.ltp.toFixed(2)),
    Number(o.leg.spreadPct.toFixed(2)),
    Number(o.leg.iv.toFixed(1)),
    Number(o.leg.delta.toFixed(2)),
    Number(o.leg.gamma.toFixed(5)),
    Number(o.leg.thetaHr.toFixed(2)),
    Number(o.leg.gammaThetaRatio.toFixed(1)),
    o.leg.tickLtpDelta ?? '',
    o.leg.buyerScore + '/100 | ' + o.leg.regime + ' | Vol/OI ' + o.leg.volOiRatio.toFixed(1) + 'x',
  ]);
  while (top12.length < 12) top12.push(new Array(12).fill(''));
  sh.getRange(4, 1, 12, 12).setValues(top12).setFontSize(9);

  // 2. Multi-Index Live Scanner (rows 19-26)
  const scanMap = {};
  (ctx.scanSummaries || []).forEach((s) => {
    scanMap[String(s.symbol).toUpperCase()] = s;
  });

  const idxRows = ctx.indicesInfo.keyIndices.map((idxObj) => {
    const rng = idxObj.high > idxObj.low ? ((idxObj.last - idxObj.low) / (idxObj.high - idxObj.low)) * 100 : 50;
    const mappedSym = idxObj.mappedSym;
    const scan = scanMap[mappedSym];
    const pcrStr = scan ? Number(scan.pcrOi || 0).toFixed(2) : mappedSym === ctx.symbol ? ctx.pcrOi.toFixed(2) : '--';
    const gexStr = scan ? Number(scan.netGex || 0).toFixed(1) + 'Cr' : mappedSym === ctx.symbol ? ctx.totalNetGex.toFixed(1) + 'Cr' : '--';
    const bias = scan ? scan.verdict : mappedSym === ctx.symbol ? ctx.conviction.verdict : '--';
    return [
      idxObj.index,
      Number(idxObj.last.toFixed(2)),
      Number(idxObj.variation.toFixed(2)),
      Number(idxObj.percentChange.toFixed(2)),
      Number(idxObj.open.toFixed(1)),
      Number(idxObj.high.toFixed(1)),
      Number(idxObj.low.toFixed(1)),
      Number(rng.toFixed(1)) + '%',
      pcrStr,
      gexStr,
      bias,
      scan ? scan.expiry + ' · ' + scan.timestamp.slice(-8) : '1Y H/L: ' + idxObj.yearHigh + '/' + idxObj.yearLow,
    ];
  });
  if (idxRows.length) {
    sh.getRange(19, 1, idxRows.length, 12).setValues(idxRows).setFontSize(9);
  }
  if (idxRows.length < 8) {
    sh.getRange(19 + idxRows.length, 1, 8 - idxRows.length, 12).clearContent();
  }

  // 3. Fixed 21-Row Chart Data Mirror (rows 31-51: ATM +- 10 strikes) + Institutional GEX Ladder (H30:L51)
  const chartRows = [];
  const ascPairs = [];
  for (let offset = -10; offset <= 10; offset++) {
    const idx = ctx.atmIdx + offset;
    if (idx >= 0 && idx < ctx.enriched.length) {
      const r = ctx.enriched[idx];
      const gVal = Number(r.netGexCr.toFixed(2));
      chartRows.push([
        r.strike,
        r.ce.oi,
        r.pe.oi,
        r.ce.chgOi,
        r.pe.chgOi,
        gVal,
        r.straddleLtp ?? '',
      ]);
      ascPairs.push({ strike: r.strike, gex: gVal });
    } else {
      chartRows.push([0, 0, 0, 0, 0, 0, 0]);
      ascPairs.push({ strike: 0, gex: 0 });
    }
  }
  sh.getRange(31, 1, 21, 7).setValues(chartRows);
  try {
    const ladder = buildGexLadderMatrix_(ascPairs, {
      spot: ctx.spot,
      atmStrike: ctx.atmStrike,
      totalNetGex: ctx.totalNetGex,
      gammaFlip: ctx.gammaFlip,
      callWall: ctx.callWall && ctx.callWall.strike,
      putWall: ctx.putWall && ctx.putWall.strike,
    });
    sh.getRange('H30:L30').setValues([['GEX Label', 'Short Γ (-)', 'Long Γ (+)', '★ ATM Spot', 'Cum. GEX']]);
    sh.getRange('H29').setValue(ladder.subtitle);
    sh.getRange(31, 8, 21, 5).setValues(ladder.rows);
    // Chart legend is static. Numeric context is written beside its source on this tick.
  } catch (gexLadErr) { console.error('Gamma ladder: ' + gexLadErr.message); }

  // 4. Smart Money (D-1 EOD), Live Inst Flow & Tick adjustment decoder (5-card span grid A:B | C:D | E:F | G:H | I:L)
  try {
    const smRows = [
      ['Source / Feed', '', 'Primary Signal', '', 'Positions / Flow', '', 'Counter / Eff%', '', 'Live Catalysts & Interpretation', '', '', ''],
    ];
    const sm = ctx.smartMoney;
    smRows.push(
      sm && sm.partDate
        ? [
            'FII/DII EOD (' + sm.partDate + ')', '',
            'FII Fut: ' + fmtLakh_(sm.fiiFutIdxNet) + ' (' + sm.smartBias + ')', '',
            'CE/PE: ' + fmtLakh_(sm.fiiCallNet) + ' / ' + fmtLakh_(sm.fiiPutNet), '',
            'Pro: ' + fmtLakh_(sm.proFutIdxNet) + ' | Cli: ' + fmtLakh_(sm.clientFutIdxNet), '',
            'D-1 EOD Baseline | Cash (' + (sm.cashDate || '--') + '): FII ' + fmtSigned_(sm.fiiCashNet, 0) + ' / DII ' + fmtSigned_(sm.diiCashNet, 0) + ' Cr', '', '', '',
          ]
        : [
            'FII/DII EOD Baseline', '', 'Waiting for EOD CSV', '', 'CE/PE: --', '', 'Pro / Cli: --', '', 'Official NSE FII/DII EOD baseline syncs on live snapshot.', '', '', '',
          ]
    );
    const dr = (ctx.indicesInfo && ctx.indicesInfo.breadth && ctx.indicesInfo.breadth.topDrivers) || [];
    const bInfo = (ctx.indicesInfo && ctx.indicesInfo.breadth) || {};
    const allNseStr = (bInfo.allNseAdv || bInfo.allNseDec) ? ' | All-NSE: ' + (bInfo.allNseAdv || 0) + '/' + (bInfo.allNseDec || 0) : '';
    smRows.push([
      'Constituents (' + (bInfo.indexName || 'NIFTY 50') + ')', '',
      'A/D: ' + (bInfo.advances || 0) + '/' + (bInfo.declines || 0) + (bInfo.ffmcUpPct != null ? ' (' + Math.round(bInfo.ffmcUpPct) + '%↑)' : ''), '',
      'FFMC WtChg: ' + fmtSigned_(bInfo.ffmcWeightedChgPct || 0, 2) + '%', '',
      dr[0] ? dr[0].sym + ' ' + fmtSigned_(dr[0].pChg, 1) + '% (' + dr[0].wtPct + '%)' : 'Top Driver: --', '',
      (dr.length > 1 ? 'Drivers: ' + dr.slice(1, 5).map((d) => d.sym + ' ' + fmtSigned_(d.pChg, 1) + '% (' + d.wtPct + '%)').join(' | ') : 'Waiting for constituent FFMC breadth...') + allNseStr, '', '', '',
    ]);
    if (ctx.oiSpurts) {
      const q = ctx.oiSpurts.quadCounts || {};
      const mwStr = ctx.mwpl ? (' | ' + ctx.mwpl.asOf + (ctx.mwpl.symbolPct != null ? ' | MWPL: ' + ctx.mwpl.symbolPct + '%' : '') + ((ctx.mwpl.nearBan || []).length ? ' | NearBan: ' + ctx.mwpl.nearBan.slice(0, 3).join(',') : '')) : '';
      smRows.push([
        ctx.symbol + ' OI spurts ' + ctx.expiry + ' / ' + (ctx.oiSpurts.ts || '--').split(' ').pop(), '',
        'RR(Long): ' + (q.RR || 0) + ' | SR(Cov): ' + (q.SR || 0), '',
        'RS(Short): ' + (q.RS || 0) + ' | SS(Unw): ' + (q.SS || 0), '',
        'CE/PE Flow: ' + (ctx.oiSpurts.ceFlowCount || 0) + ' / ' + (ctx.oiSpurts.peFlowCount || 0), '',
        ctx.symbol + ' Highlights: ' + ((ctx.oiSpurts.highlights || []).join(', ') || 'None in top-100') + mwStr + (sm && sm.banList && sm.banList.length ? ' | F&O Ban: ' + sm.banList.join(', ') : ''), '', '', '',
      ]);
    } else {
      smRows.push([
        'NSE OI Spurts (LIVE)', '', 'RR/SR: --', '', 'RS/SS: --', '', 'Flow: --', '', 'Exchange option OI spurts will populate during live market.', '', '', '',
      ]);
    }
    const li = ctx.liveInstFlow || {};
    const po = ctx.preOpenFo || null;
    const gs = ctx.greekSummary || null;
    const liNotes = [];
    if (ctx.blockStatus.eligible && li.topBlock) liNotes.push('Top Block: ' + li.topBlock);
    if (li.symFutCr || li.symOptCr) liNotes.push(ctx.symbol + ' Fut/Opt: ' + (li.symFutCr || 0) + '/' + (li.symOptCr || 0) + 'Cr');
    if (li.foOrdersToTrade) liNotes.push('O/T: ' + li.foOrdersToTrade + 'x');
    if (li.idxOptPremRelPct) liNotes.push('IdxOpt vs D-1: ' + fmtSigned_(li.idxOptPremRelPct, 1) + '%');
    if (li.foAvgTrade) liNotes.push('F&O AvgTrd: Rs ' + li.foAvgTrade);
    if (ctx.rvPct != null && ctx.rvPct > 0) liNotes.push('Annual vol ' + ctx.inputAudit.rvDay + ' ' + Number(ctx.rvPct).toFixed(1) + '%');
    if (po && (po.advances || po.declines)) liNotes.push('PreOpen F&O: ' + po.advances + '/' + po.declines + ' B/S ' + (po.buySellRatio || 1));
    if (gs && (gs.netCharm || gs.avgVolga || gs.avgZomma)) liNotes.push('Chm/Vlg/Zma: ' + fmtSigned_(gs.netCharm || 0, 3) + '/' + fmtSigned_(gs.avgVolga || 0, 3) + '/' + fmtSigned_(gs.avgZomma || 0, 4));
    if ((li.topUnderlyings || []).length) liNotes.push('Top F&O: ' + li.topUnderlyings.slice(0, 3).join(', '));
    smRows.push([
      ctx.blockStatus.label, '',
      ctx.blockStatus.eligible ? 'Net blocks ' + fmtSigned_(li.blockNetCr, 1) + ' Cr' : 'Excluded from scoring', '',
      ctx.blockStatus.eligible ? 'Gross ' + li.blockGrossCr + ' Cr' : 'No verified session blocks', '',
      'ActOpt CE/PE: ' + (li.callsValCr || 0) + '/' + (li.putsValCr || 0) + 'Cr', '',
      liNotes.length ? liNotes.join(' | ') : 'Active F&O option turnover & institutional block flow.', '', '', '',
    ]);
    const ld = ctx.liveDecoder || { window: '5m', regime: 'WARMING UP', ceTag: 'FLAT', peTag: 'FLAT', oiEfficiencyPct: 0, flowQuality: 'WARMING UP', sweep: 'BALANCED', summary: 'Waiting for tick/5m strike deltas...' };
    smRows.push([
      '🔎 Tick decoder (' + ld.window + ' LIVE)', '',
      'Regime: ' + ld.regime, '',
      'CE: ' + ld.ceTag + ' | PE: ' + ld.peTag, '',
      'OI Eff: ' + ld.oiEfficiencyPct + '% (' + ld.flowQuality + ')', '',
      ld.summary + ' | Orderbook: ' + ld.sweep, '', '', '',
    ]);
    renderRadarSectionD_(sh, smRows, ctx.props || PropertiesService.getScriptProperties(), false);
  } catch (smErr) {}
}

function buildDefaultSectionDRows_() {
  return [
    ['Source / Feed', '', 'Primary Signal', '', 'Positions / Flow', '', 'Counter / Eff%', '', 'Live Catalysts & Interpretation', '', '', ''],
    ['FII/DII EOD Baseline', '', 'Waiting for EOD sync', '', 'CE / PE: --', '', 'Pro / Cli: --', '', 'D-1 EOD FII/DII baseline loads with next NSE snapshot.', '', '', ''],
    ['Constituents (LIVE)', '', 'A/D: --', '', 'FFMC WtChg: --', '', 'Top Driver: --', '', 'Live index heavyweight moves appear at 09:15 IST.', '', '', ''],
    ['NSE OI Spurts (LIVE)', '', 'RR/SR: --', '', 'RS/SS: --', '', 'CE/PE Flow: --', '', 'Live exchange strike buildup quadrants appear at 09:15 IST.', '', '', ''],
    ['Live Inst Flow', '', 'InstBlk Net: --', '', 'BlkGross / Stk: --', '', 'ActOpt CE/PE: --', '', 'Institutional block flow & active CE/PE value load automatically.', '', '', ''],
    ['🔎 Tick decoder (LIVE)', '', 'Regime: WARMING UP', '', 'CE: FLAT | PE: FLAT', '', 'OI Eff: 0% (WARMUP)', '', 'Live tick/5m strike roll, OI efficiency & ask-sweep decode on live ticks.', '', '', ''],
  ];
}

function renderRadarSectionD_(sh, smRows, props, forceLayout) {
  const needsRadarLayout = Boolean(forceLayout) || (props && props.getProperty(PROP_KEYS.LAYOUT_VER) !== 'v25');
  if (needsRadarLayout) {
    RADAR_COL_WIDTHS.forEach((w, idx) => sh.setColumnWidth(idx + 1, w));
    sh.getRange(3, 1, 1, 12).setWrap(true);
    sh.getRange(4, 1, 23, 12).setWrap(true);
    sh.getRange(18, 1, 1, 12).setWrap(true);
    try {
      sh.setRowHeight(3, 26);
      sh.setRowHeight(18, 28);
    } catch (e) {}
    sh.getRange('A53:L60').breakApart();
  }

  const hdr53 = sh.getRange('A53:L53');
  if (!sh.getRange('A53').isPartOfMerge()) hdr53.merge();
  hdr53
    .setValue('D. PRIOR SESSION, DATED BLOCK FLOW & STRIKE ADJUSTMENTS')
    .setBackground('#1e1b4b')
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10)
    .setVerticalAlignment('middle');
  try { sh.setRowHeight(53, 26); } catch (e) {}

  if (smRows && smRows.length === 6) {
    sh.getRange(54, 1, 6, 12).setValues(smRows).setFontSize(9);
  } else if (needsRadarLayout && !sh.getRange('A54').getValue()) {
    sh.getRange(54, 1, 6, 12).setValues(buildDefaultSectionDRows_()).setFontSize(9);
  }

  const cardSpans = [[1, 2], [3, 2], [5, 2], [7, 2], [9, 4]];
  for (let mr = 54; mr <= 59; mr++) {
    cardSpans.forEach(([colStart, colSpan]) => {
      if (!sh.getRange(mr, colStart).isPartOfMerge()) {
        sh.getRange(mr, colStart, 1, colSpan).merge();
      }
    });
  }

  sh.getRange(54, 1, 1, 12)
    .setBackground('#1e293b')
    .setFontColor('#e2e8f0')
    .setFontWeight('bold')
    .setHorizontalAlignment('left')
    .setVerticalAlignment('middle')
    .setWrap(true);
  sh.getRange(55, 1, 5, 12)
    .setWrap(true)
    .setHorizontalAlignment('left')
    .setVerticalAlignment('middle');
  sh.getRange(55, 1, 4, 2).setBackground('#f1f5f9').setFontWeight('bold').setFontColor('#0f172a');
  sh.getRange(55, 3, 1, 10).setBackground('#ffffff');
  sh.getRange(56, 3, 1, 10).setBackground('#f8fafc');
  sh.getRange(57, 3, 1, 10).setBackground('#ffffff');
  sh.getRange(58, 3, 1, 10).setBackground('#f8fafc');
  sh.getRange(59, 1, 1, 12).setBackground('#ecfdf5').setFontColor('#065f46');
  sh.getRange(59, 1, 1, 4).setFontWeight('bold');
  sh.getRange('A53:L59').setBorder(true, true, true, true, true, true, '#cbd5e1', SpreadsheetApp.BorderStyle.SOLID);

  if (needsRadarLayout) {
    try {
      sh.setRowHeight(54, 26);
      for (let hr = 55; hr <= 59; hr++) {
        sh.setRowHeight(hr, hr === 58 ? 70 : 52);
      }
    } catch (rhErr) {}
    if (props) props.setProperty(PROP_KEYS.LAYOUT_VER, 'v25');
  }
}

function ensureTapeCapacity_(sh) {
  const rows = sh.getMaxRows();
  if (rows < MAX_TAPE_ROWS + 2) sh.insertRowsAfter(rows, MAX_TAPE_ROWS + 2 - rows);
}

const TICK_HEADERS = ['Tick gap (s)', 'Age at sync (s)', 'Old forward Δ'];

function tapeQuote_(r) {
  const tsMs = r[2] instanceof Date ? r[2].getTime() : parseNseTimestamp_(r[2]);
  return { tsMs, spot:r[4], atmStrike:r[8], atmStraddle:r[9], symbol:r[3] };
}

function tapeTiming_(rows) {
  let previous = null;
  return rows.map(r => {
    const curr = tapeQuote_(r);
    if (!curr.tsMs || !(curr.spot > 0 && curr.atmStraddle > 0) || !curr.symbol) return ['', '', ''];
    const reference = previous && previous.symbol === curr.symbol &&
      Math.floor((previous.tsMs+19800000)/86400000) === Math.floor((curr.tsMs+19800000)/86400000) ? previous : null;
    const delta = tickChange_(curr, reference);
    if (!reference || delta.seconds) previous = curr;
    const clock = tickClock_(r[1]).replace(/^'/,'');
    const t = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(clock);
    const age = t ? 3600*Number(t[1]) + 60*Number(t[2]) + Number(t[3]) - (curr.tsMs/1000+19800)%86400 : '';
    return [delta.atm ?? '', delta.seconds ?? '', age];
  });
}

// Run under the same lock as ingestion. Save the old derived column before
// recalculating U from recorded J prices. Never rewrite quotes or the journal.
function ensureTickLayout_(ss, props) {
  const sh = ss.getSheetByName(SHEET_NAMES.TAPE);
  const marker = 'APEX_TICK_LAYOUT_' + sh.getSheetId();
  if (props.getProperty(marker) === BUILD_ID) return false;
  if (sh.getMaxColumns() < 26) sh.insertColumnsAfter(sh.getMaxColumns(),26-sh.getMaxColumns());
  const n = Math.max(0,sh.getLastRow()-2);
  const oldHeader = sh.getRange('U2').getValue();
  const legacy = /^30s\s+Straddle/i.test(String(oldHeader).trim());
  const header = sh.getRange('X2:Z2').getValues()[0];
  const reserved = TICK_HEADERS.every((h,i)=>h===header[i]);
  if (!reserved && !sh.getRange(2,24,n+1,3).isBlank()) {
    // Respect existing user columns, including on recovery from a partial upgrade.
    sh.insertColumnsAfter(23,3);
  }
  if (legacy && n && !reserved) {
    const original = sh.getRange(3,21,n,1).getValues();
    sh.getRange(3,26,n,1).setValues(original);
    SpreadsheetApp.flush();
    if (JSON.stringify(sh.getRange(3,26,n,1).getValues()) !== JSON.stringify(original)) throw Error('Could not preserve original forward changes');
  }
  sh.getRange('X2:Z2').setValues([TICK_HEADERS]).setBackground('#1e293b').setFontColor('#e2e8f0').setFontWeight('bold').setFontSize(9);
  if (legacy && n) {
    const derived = tapeTiming_(sh.getRange(3,1,n,10).getValues());
    sh.getRange(3,24,n,2).setValues(derived.map(r=>r.slice(1)));
    sh.getRange(3,21,n,1).setValues(derived.map(r=>[r[0]]));
  }
  sh.getRange('T2:V2').setValues([['Spot Δ','ATM Δ','Net ChgOI Δ']]);
  sh.getRange('U2').setNote('Change between successive recorded ATM call + put totals in J. Check strike I for rolls. Earlier forward-based changes are retained in Z.');
  sh.getRange('X2').setNote('Seconds between consecutive exchange timestamps. The polling interval can differ.');
  sh.setColumnWidths(24,3,112);
  sh.getRange('A1').setValue('APEX   /   FLOW TAPE     •     Changes since previous NSE observation     •     Exchange gap and sync age in seconds');
  const chain = ss.getSheetByName(SHEET_NAMES.CHAIN);
  chain.getRange('A1').setValue('APEX   /   OPTION CHAIN     •     ATM ± 20 strikes     •     Price changes since previous NSE observation');
  chain.getRange('C2').setValue('CE tick Δ');
  chain.getRange('AI2').setValue('PE tick Δ');
  ss.getSheetByName(SHEET_NAMES.RADAR).getRange('K3').setValue('Tick Δ');
  const term = ss.getSheetByName(SHEET_NAMES.TERMINAL);
  term.getRange('L22').setValue('Tick Δ');
  term.getRange('D8').setNote('Call LTP + put LTP at the current spot ATM. Change since the preceding recorded ATM total. A roll means the ATM strike changed.');
  term.getRange('L2').setNote('Time from the NSE quote to the displayed sync time, in seconds. Processing time is separate.');
  term.setRowHeight(4,42);
  term.setRowHeight(30,108);
  chain.getRange('R3:R').setNumberFormat('0.00');
  term.setRowHeight(6,40);
  term.setRowHeight(8,40);
  SpreadsheetApp.flush();
  props.setProperty(marker, BUILD_ID);
  return legacy && n > 0;
}

function appendTapeRow_(ctx) {
  const sh = ctx.ss.getSheetByName(SHEET_NAMES.TAPE);
  if (!sh) return;

  const row = [
    ctx.cycle,
    "'" + ctx.istNowStr,
    ctx.nseTimestamp,
    ctx.symbol,
    Number(ctx.spot.toFixed(2)),
    ctx.futObj.ltp > 0 ? Number(ctx.futObj.ltp.toFixed(2)) : '',
    ctx.futObj.ltp > 0 ? Number(ctx.futObj.basis.toFixed(2)) : '',
    ctx.indicesInfo.vix.last ? Number(ctx.indicesInfo.vix.last.toFixed(2)) : '',
    ctx.atmStrike,
    ctx.atmStraddle,
    ctx.totalCeOi,
    ctx.totalPeOi,
    ctx.totalPeChgOi - ctx.totalCeChgOi,
    Number(ctx.pcrOi.toFixed(2)),
    ctx.pcrChgOi == null ? '' : Number(ctx.pcrChgOi.toFixed(2)),
    Number(ctx.totalNetGex.toFixed(2)),
    ctx.maxPain,
    ctx.conviction.ceTotal,
    ctx.conviction.peTotal,
    ctx.change.spot ?? '',
    ctx.change.atm ?? '',
    ctx.dNetChgOiTick ?? '',
    ctx.conviction.verdict,
    ctx.change.seconds ?? '',
    ctx.ageSeconds,
  ];

  const nextRow = Math.max(3, sh.getLastRow() + 1);
  if (nextRow > sh.getMaxRows()) sh.insertRowsAfter(nextRow - 1, 100);
  sh.getRange(nextRow, 1, 1, row.length).setValues([row]).setFontSize(9);
  const perf = ctx.ss.getSheetByName(SHEET_NAMES.PERF);
  if (perf && perf.getRange('A1').getValue() === PERF_TITLE) {
    const chartRow = nextRow - Number(PropertiesService.getScriptProperties().getProperty('APEX_TAPE_EXCLUDED') || 0);
    if (chartRow < 3 || chartRow > perf.getMaxRows()) {
      rebuildTimeline_(ctx.ss, readRows_(sh,3,23));
    } else {
      perf.getRange(chartRow,11,1,3).setValues([[tickClock_(ctx.nseTimestamp),row[17],row[18]]]);
    }
  }
}

function updateConfigExpiries_(ss, expiries, nextHoliday, scheduleText) {
  const sh = ss.getSheetByName(SHEET_NAMES.CONFIG);
  if (!sh) return;
  if (!sh.getRange('A19').getValue()) {
    sh.getRange('A19:C20').setValues([
      ['Auto Market Schedule', '09:15-15:45 IST (expiring index 15:30)', 'Managed automatically by Chrome CDP / Extension using NSE Holiday Master'],
      ['Next NSE FO Holiday', '--', 'Auto-synced from /api/holiday-master?type=trading'],
    ]);
    sh.getRange('A19:A20').setBackground('#f8fafc').setFontWeight('bold').setFontColor('#1e293b');
    sh.getRange('C19:C20').setFontColor('#475569');
  }
  if (!sh.getRange('A21').getValue()) {
    sh.getRange('A21:C21').setValues([
      ['Cloud Relay URL (curl_cffi)', '', 'Optional zero-laptop https://.../bundle URL from apex_curl_cffi_feeder.py --server'],
    ]);
    sh.getRange('A21').setBackground('#f8fafc').setFontWeight('bold').setFontColor('#1e293b');
    sh.getRange('B21').setBackground('#eff6ff').setFontColor('#1d4ed8').setFontWeight('bold');
    sh.getRange('C21').setFontColor('#475569');
  }
  if (expiries && expiries.length) sh.getRange('B18').setValue(expiries.slice(0, 6).join(', '));
  if (scheduleText) sh.getRange('B19').setValue(String(scheduleText));
  if (nextHoliday) sh.getRange('B20').setValue(String(nextHoliday));
}

/* ========================================================================== */
/* 10. DATA EXTRACTORS, CACHE & SIDEBAR API                                 */
/* ========================================================================== */

function extractSpotFromRows_(rows) {
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].CE && rows[i].CE.underlyingValue) return Number(rows[i].CE.underlyingValue);
    if (rows[i].PE && rows[i].PE.underlyingValue) return Number(rows[i].PE.underlyingValue);
  }
  return 0;
}

function resolveLotSize_(symbol, override, exchangeSize) {
  // Volume per trade varies with order size and cannot identify a contract lot.
  return [override, exchangeSize, DEFAULT_LOT_SIZES[symbol]].map(Number)
    .find((n) => Number.isSafeInteger(n) && n > 0) || 0;
}

function extractFutures_(futPayload, spot, lotSize, symbol, timestamp) {
  const out = { ltp: 0, change: 0, pChange: 0, oi: 0, volume: 0, basis: 0, lotSize: lotSize, contract: '--', vsOpen: 0, dayRangePos: 50 };
  if (!futPayload || !futPayload.data || !futPayload.data.length) return out;

  // Sort futures ascending by earliest expiryDate (or contract date) so next-month turnover spikes never supersede near-month
  const getFutExpMs = (it) => {
    const raw = (it && it.expiryDate) || (String((it && it.contract) || '').match(/\d{2}-[A-Za-z]{3}-\d{4}/) || [])[0] || '';
    return raw ? parseNseDate_(raw, 15, 30, 0) : Infinity;
  };
  const sortedFut = futPayload.data.filter(d => !symbol || (d.underlying === symbol &&
    d.instrumentType === 'FUTIDX' && Number.isFinite(getFutExpMs(d)) &&
    sessionDate_(d.expiryDate) >= sessionDate_(timestamp))).sort((a, b) => getFutExpMs(a) - getFutExpMs(b));
  if (!sortedFut.length) return out;
  const d0 = sortedFut[0];
  out.ltp = Number(d0.lastPrice) || 0;
  out.change = Number(d0.change) || 0;
  out.pChange = Number(d0.pChange) || 0;
  out.oi = Number(d0.openInterest) || 0;
  out.volume = Number(d0.volume) || 0;
  out.contract = String(d0.contract || '--');
  out.basis = out.ltp > 0 && spot > 0 ? out.ltp - spot : 0;

  const fOpen = Number(d0.openPrice) || 0;
  const fHigh = Number(d0.highPrice) || 0;
  const fLow = Number(d0.lowPrice) || 0;
  out.vsOpen = fOpen > 0 && out.ltp > 0 ? out.ltp - fOpen : 0;
  out.dayRangePos = fHigh > fLow && out.ltp > 0 ? ((out.ltp - fLow) / (fHigh - fLow)) * 100 : 50;

  return out;
}

function extractIndicesInfo_(allIndices, constituents) {
  const res = {
    vix: { last: null, variation: null, percentChange: null },
    breadth: { advances: 0, declines: 0, unchanged: 0, allNseAdv: 0, allNseDec: 0, allNseUnch: 0, ffmcUpPct: null, ffmcWeightedChgPct: 0, topDrivers: [], indexName: 'ALL NSE' },
    keyIndices: [],
  };
  let allNseAdv = 0, allNseDec = 0, allNseUnch = 0;
  if (allIndices && Array.isArray(allIndices.data)) {
    allNseAdv = Number(allIndices.advances) || 0;
    allNseDec = Number(allIndices.declines) || 0;
    allNseUnch = Number(allIndices.unchanged) || 0;
    res.breadth.advances = allNseAdv;
    res.breadth.declines = allNseDec;
    res.breadth.unchanged = allNseUnch;
    res.breadth.allNseAdv = allNseAdv;
    res.breadth.allNseDec = allNseDec;
    res.breadth.allNseUnch = allNseUnch;
  }
  if (constituents && (constituents.advances != null || constituents.declines != null)) {
    res.breadth = {
      advances: Number(constituents.advances) || 0,
      declines: Number(constituents.declines) || 0,
      unchanged: Number(constituents.unchanged) || 0,
      allNseAdv: allNseAdv,
      allNseDec: allNseDec,
      allNseUnch: allNseUnch,
      ffmcUpPct: constituents.ffmcUpPct != null ? Number(constituents.ffmcUpPct) : null,
      ffmcWeightedChgPct: Number(constituents.ffmcWeightedChgPct) || 0,
      topDrivers: constituents.topDrivers || [],
      indexName: String(constituents.index || 'NIFTY 50'),
    };
  }
  if (!allIndices || !Array.isArray(allIndices.data)) return res;

  const mapTargets = {
    'NIFTY 50': 'NIFTY',
    'NIFTY BANK': 'BANKNIFTY',
    'NIFTY FIN SERVICE': 'FINNIFTY',
    'NIFTY FINANCIAL SERVICES': 'FINNIFTY',
    'NIFTY MIDCAP SELECT': 'MIDCPNIFTY',
    'NIFTY NEXT 50': 'NIFTYNXT50',
    'INDIA VIX': 'VIX',
  };

  allIndices.data.forEach((row) => {
    const name = String(row.index || row.indexSymbol || '').toUpperCase();
    if (name === 'INDIA VIX') {
      res.vix = {
        last: Number(row.last) || null,
        variation: Number(row.variation) || 0,
        percentChange: Number(row.percentChange) || 0,
      };
    }
    if (mapTargets[name]) {
      res.keyIndices.push({
        index: name,
        mappedSym: mapTargets[name],
        last: Number(row.last) || 0,
        variation: Number(row.variation) || 0,
        percentChange: Number(row.percentChange) || 0,
        open: Number(row.open) || 0,
        high: Number(row.high) || 0,
        low: Number(row.low) || 0,
        yearHigh: Number(row.yearHigh) || 0,
        yearLow: Number(row.yearLow) || 0,
      });
    }
  });
  return res;
}

function extractMarketStatus_(mktPayload, giftPayload, nseTimestamp, futures) {
  const out = { marketStatus: 'UNKNOWN', giftNifty: '--' };
  if (mktPayload && Array.isArray(mktPayload.marketState) && mktPayload.marketState.length) {
    const fo = mktPayload.marketState.find((m) => String(m.market).toLowerCase().indexOf('capital') >= 0) || {};
    const mstat = String(fo.marketStatus || 'UNKNOWN').toUpperCase();
    const mmsg = String(fo.marketStatusMessage || '').toUpperCase();
    out.marketStatus = mmsg.indexOf('CLOSE') >= 0 || mmsg.indexOf('HALT') >= 0 ? 'CLOSE' : mstat;
    const marketDate = String(fo.tradeDate || '').match(/\d{2}-[A-Za-z]{3}-\d{4}/);
    if (isMarketOpenStatus_(out.marketStatus) && marketDate && nseTimestamp &&
        !nseTimestamp.toUpperCase().startsWith(marketDate[0].toUpperCase())) out.marketStatus = 'STALE';
  }
  const foStatus = futures && futures.marketStatus;
  if (foStatus && foStatus.market === 'FO') {
    const sameDay = sessionDate_(foStatus.marketCurrentTradingDate) === sessionDate_(nseTimestamp);
    out.marketStatus = !sameDay ? 'STALE' : /close|halt/i.test(foStatus.marketStatusMessage || '') ?
      'CLOSE' : String(foStatus.marketOpenOrClose || 'UNKNOWN').toUpperCase();
  }
  const gift = asOfInput_(giftPayload, nseTimestamp, 'timestmp');
  const alt = asOfInput_(mktPayload && mktPayload.giftnifty, nseTimestamp, 'TIMESTMP');
  if (gift && gift.lastprice > 0) {
    out.giftNifty = Number(gift.lastprice).toFixed(1) + ' (' + fmtSigned_(gift.perchange || 0, 2) + '%)';
    out.giftTime = gift.timestmp;
  } else if (alt && alt.LASTPRICE > 0) {
    out.giftNifty = alt.LASTPRICE + ' (' + alt.PERCHANGE + '%)';
    out.giftTime = alt.TIMESTMP;
  }
  return out;
}

function extractSmartMoney_(sm) {
  if (!sm || typeof sm !== 'object') {
    return {
      fiiCashNet: 0, diiCashNet: 0, cashDate: '', partDate: '', volAsOf: '',
      fiiFutIdxNet: 0, fiiFutStkNet: 0, fiiCallNet: 0, fiiPutNet: 0,
      proFutIdxNet: 0, clientFutIdxNet: 0, diiFutIdxNet: 0,
      fiiFutIdxVolNet: 0, diiFutIdxVolNet: 0, proFutIdxVolNet: 0, clientFutIdxVolNet: 0,
      smartBias: 'NEUTRAL', banList: [], inBan: false,
    };
  }
  const part = sm.participant || {};
  const p = part.participants || {};
  const fii = p.FII || {};
  const pro = p.Pro || {};
  const cli = p.Client || {};
  const dii = p.DII || {};
  const pVol = sm.participantVol || {};
  const pv = pVol.participants || {};
  return {
    fiiCashNet: Number(sm.fiiCashNet) || 0,
    diiCashNet: Number(sm.diiCashNet) || 0,
    cashDate: String(sm.cashDate || ''),
    partDate: String(part.asOf || ''),
    volAsOf: String(pVol.asOf || ''),
    fiiFutIdxNet: Number(fii.futIdxNet) || 0,
    fiiFutStkNet: Number(fii.futStkNet) || 0,
    fiiCallNet: Number(fii.callNet) || 0,
    fiiPutNet: Number(fii.putNet) || 0,
    proFutIdxNet: Number(pro.futIdxNet) || 0,
    clientFutIdxNet: Number(cli.futIdxNet) || 0,
    diiFutIdxNet: Number(dii.futIdxNet) || 0,
    fiiFutIdxVolNet: Number((pv.FII || {}).futIdxNet) || 0,
    diiFutIdxVolNet: Number((pv.DII || {}).futIdxNet) || 0,
    proFutIdxVolNet: Number((pv.Pro || {}).futIdxNet) || 0,
    clientFutIdxVolNet: Number((pv.Client || {}).futIdxNet) || 0,
    smartBias: String(part.smartBias || 'NEUTRAL'),
    banList: Array.isArray(sm.banList) ? sm.banList : [],
    inBan: Boolean(sm.inBan),
  };
}

function computeTimeToExpiry_(expiryStr, nseTsStr) {
  const expMs = parseNseTimestamp_(expiryStr + ' 15:30:00');
  const nowMs = parseNseTimestamp_(nseTsStr);
  if (!expMs || !nowMs) throw new Error('Invalid NSE contract or tick time');
  const minutes = Math.max(5, (expMs - nowMs) / 60000);
  const days = minutes / (24 * 60);
  const years = minutes / (365 * 24 * 60);
  return {
    minutes: minutes,
    days: days,
    years: years,
    label: days < 1 ? Math.round(minutes) + 'm (0DTE)' : days.toFixed(1) + 'd',
  };
}

function parseNseDate_(dateStr, hh, mm, ss) {
  const hms = [hh, mm, ss].map((n) => String(n).padStart(2, '0')).join(':');
  return parseNseTimestamp_(dateStr + ' ' + hms) || Infinity;
}

function parseNseTimestamp_(tsStr) {
  // NSE contract info uses DD-MMM-YYYY but individual CE/PE legs use DD-MM-YYYY.
  const match = /^(\d{1,2})-([A-Za-z]{3}|\d{2})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(tsStr || '').trim());
  if (!match) return null;
  const month = match[2].length === 2 ? Number(match[2]) - 1 :
    ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(match[2].toLowerCase());
  const [, day, , year, hh, mm, ss] = match.map(Number);
  if (month < 0 || month > 11 || hh > 23 || mm > 59 || ss > 59) return null;
  const wall = Date.UTC(year, month, day, hh, mm, ss);
  return new Date(wall).getUTCDate() === day ? wall - 19800000 : null;
}

function computeMaxPain_(enriched) {
  if (!enriched.length) return 0;
  let bestStrike = enriched[0].strike;
  let minPain = Infinity;
  for (let i = 0; i < enriched.length; i++) {
    const settle = enriched[i].strike;
    let totalPain = 0;
    for (let j = 0; j < enriched.length; j++) {
      const r = enriched[j];
      if (settle > r.strike) totalPain += (settle - r.strike) * r.ce.oi;
      if (settle < r.strike) totalPain += (r.strike - settle) * r.pe.oi;
    }
    if (totalPain < minPain) {
      minPain = totalPain;
      bestStrike = settle;
    }
  }
  return bestStrike;
}

function computeGammaFlip_(enriched, spot) {
  let prev = null;
  let closestFlip = 0;
  let bestDist = Infinity;
  for (let i = 0; i < enriched.length; i++) {
    const r = enriched[i];
    if (prev && ((prev.netGexCr <= 0 && r.netGexCr >= 0) || (prev.netGexCr >= 0 && r.netGexCr <= 0))) {
      const dist = Math.abs(r.strike - spot);
      if (dist < bestDist) {
        bestDist = dist;
        closestFlip = r.strike;
      }
    }
    prev = r;
  }
  return closestFlip;
}

// Recovers the exchange clock even from cache records saved by earlier builds.
function exchangeHistory_(cached, expiry, day, tickMs) {
  const result = [];
  let last = 0;
  for (const row of cached) {
    if (!row || row.expiry !== expiry || row.day !== day) continue;
    const tsMs = parseNseTimestamp_(row.nseTimestamp);
    if (!tsMs || tsMs <= last || tsMs >= tickMs || tsMs < tickMs - 1200000) continue;
    result.push(Object.assign({}, row, {tsMs}));
    last = tsMs;
  }
  return result;
}

function priceDiff_(current, previous) {
  return current > 0 && previous > 0 ? (Math.round(current * 100) - Math.round(previous * 100)) / 100 : null;
}

function premiumSum_(ce, pe) {
  return ce > 0 && pe > 0 ? (Math.round(ce * 100) + Math.round(pe * 100)) / 100 : null;
}

function tickChange_(curr, prev) {
  const seconds = prev && curr.tsMs > prev.tsMs ? (curr.tsMs - prev.tsMs) / 1000 : null;
  return {
    seconds,
    spot: seconds ? priceDiff_(curr.spot, prev.spot) : null,
    atm: seconds ? priceDiff_(curr.atmStraddle, prev.atmStraddle) : null,
    rolled: !!(seconds && prev.atmStrike && prev.atmStrike !== curr.atmStrike)
  };
}

function sameStrikeChange_(strike, premium, ref) {
  if (!ref || !premium) return null;
  if (strike === ref.atmStrike) return priceDiff_(premium, ref.atmStraddle);
  if (ref.pairs) return priceDiff_(premium, ref.pairs[String(strike)]);
  const pair = ref.strikes && ref.strikes[String(strike)];
  const ce = unpackHistLeg_(pair, 'ce'), pe = unpackHistLeg_(pair, 'pe');
  return ce && pe ? priceDiff_(premium, premiumSum_(ce.ltp, pe.ltp)) : null;
}

function loadHistoryCache_(symbol) {
  try {
    const raw = CacheService.getScriptCache().get(CACHE_KEY_HISTORY + '_' + symbol);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveHistoryCache_(symbol, history, curr) {
  const compactStrikes = {};
  const centerIdx = findClosestIndex_(curr.enriched.map((r) => r.strike), curr.spot);
  const lo = Math.max(0, centerIdx - 12);
  const hi = Math.min(curr.enriched.length - 1, centerIdx + 12);
  for (let i = lo; i <= hi; i++) {
    const r = curr.enriched[i];
    compactStrikes[String(r.strike)] = {
      c: [r.ce.ltp, r.ce.oi, r.ce.vol],
      p: [r.pe.ltp, r.pe.oi, r.pe.vol],
    };
  }
  const nextHist = history.concat([{
    day: curr.day,
    expiry: curr.expiry,
    tsMs: curr.tsMs,
    nseTimestamp: curr.nseTimestamp || '',
    spot: curr.spot,
    atmStrike: curr.atmStrike || 0,
    avgAtmIv: curr.avgAtmIv || 0,
    futLtp: curr.futLtp || 0,
    futOi: curr.futOi,
    atmStraddle: curr.atmStraddle,
    netChgOi: curr.netChgOi, fullChain:true,
    pcrOi: curr.pcrOi,
    strikes: compactStrikes,
  }]);
  // Retain 20 minutes even at the 10 s cadence. Downsample strike details after
  // the newest two quotes so the five-minute comparison fits in one cache entry.
  while (nextHist.length > 125 || nextHist[0].tsMs < curr.tsMs - 1200000) nextHist.shift();
  let lastDetail = 0;
  for (let i = 0; i < nextHist.length - 2; i++) {
    const h = nextHist[i];
    if (!h.strikes) continue;
    if (h.tsMs < curr.tsMs - 390000 || h.tsMs - lastDetail < 25000) {
      // Preserve real nearby premiums for 15m comparisons across an ATM roll.
      h.pairs = {};
      const keys = Object.keys(h.strikes).sort((a,b) => Math.abs(a-h.atmStrike) - Math.abs(b-h.atmStrike));
      for (const key of keys.slice(0,9)) {
        const pair = h.strikes[key];
        const ce = unpackHistLeg_(pair, 'ce'), pe = unpackHistLeg_(pair, 'pe');
        if (ce && pe) h.pairs[key] = premiumSum_(ce.ltp, pe.ltp);
      }
      delete h.strikes;
    } else lastDetail = h.tsMs;
  }
  try {
    let packed = JSON.stringify(nextHist);
    for (let i = 0; packed.length > 98000 && i < nextHist.length - 2; i++) {
      if (!nextHist[i].pairs) continue;
      delete nextHist[i].pairs;
      packed = JSON.stringify(nextHist);
    }
    CacheService.getScriptCache().put(CACHE_KEY_HISTORY + '_' + symbol, packed, 21600);
  } catch (e) {}
}

function findSnapshotAge_(history, tickMs, ageMs, toleranceMs) {
  if (!history.length) return null;
  const target = tickMs - ageMs;
  let best = history[0];
  let bestDiff = Infinity;
  history.forEach((h) => {
    const diff = Math.abs(h.tsMs - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = h;
    }
  });
  return toleranceMs != null && bestDiff > toleranceMs ? null : best;
}

function computeSpotChopMetrics_(history, currSpot, chartMetrics, tickMs) {
  const spotScale = currSpot > 0 ? currSpot / 25000 : 1;
  const minChopPath = 28 * spotScale;
  const cutoff = tickMs - 900000;
  const pts = [];
  let lastTs = '';
  (history || []).forEach((h) => {
    if ((h.tsMs || 0) >= cutoff && h.spot > 0 && h.nseTimestamp !== lastTs) {
      pts.push(Number(h.spot));
      lastTs = h.nseTimestamp || '';
    }
  });
  if (currSpot > 0 && (!pts.length || pts[pts.length - 1] !== currSpot)) {
    pts.push(Number(currSpot));
  }
  if (pts.length < 12 && chartMetrics && Number(chartMetrics.pts15m) >= 6) {
    const cPath = Number(chartMetrics.path15m) || 0;
    const cEr = chartMetrics.er15m != null && Number.isFinite(Number(chartMetrics.er15m)) ? Number(chartMetrics.er15m) : 1;
    return {
      er15m: cEr,
      path15m: cPath,
      isChoppy: Number(chartMetrics.pts15m) >= 6 && cPath >= minChopPath && cEr < 0.28,
      fromChart: true,
    };
  }
  if (pts.length < 2) return { er15m: 1, path15m: 0, isChoppy: false };
  let pathLen = 0;
  for (let i = 1; i < pts.length; i++) {
    pathLen += Math.abs(pts[i] - pts[i - 1]);
  }
  const netMove = Math.abs(pts[pts.length - 1] - pts[0]);
  const er15m = pathLen > 0 ? netMove / pathLen : 1;
  return {
    er15m: er15m,
    path15m: pathLen,
    isChoppy: pts.length >= 6 && pathLen >= minChopPath && er15m < 0.28,
  };
}

function findClosestIndex_(arr, target) {
  let bestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < arr.length; i++) {
    const d = Math.abs(arr[i] - target);
    if (d < bestDiff) {
      bestDiff = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function buildUiStateSummary_(ctx) {
  return {
    ok: true,
    cycle: ctx.cycle,
    istNowStr: ctx.istNowStr,
    nseTimestamp: ctx.nseTimestamp,
    source: ctx.source,
    sourceQuote: ctx.sourceQuote,
    inputAudit: ctx.inputAudit,
    syncMs: ctx.syncMs,
    symbol: ctx.symbol,
    expiry: ctx.expiry,
    expiries: ctx.expiries.slice(0, 6),
    tteLabel: ctx.tte.label,
    spot: ctx.spot,
    revision: BUILD_ID,
    tickSeconds: ctx.change.seconds,
    ageAtSync: ctx.ageSeconds,
    dSpotTick: ctx.change.spot,
    dAtmTick: ctx.change.atm,
    atmRolled: ctx.change.rolled,
    futLtp: ctx.futObj.ltp,
    futBasis: ctx.futObj.basis,
    vix: ctx.indicesInfo.vix.last,
    vixChgPct: ctx.indicesInfo.vix.percentChange,
    atmStrike: ctx.atmStrike,
    atmCallLtp: ctx.enriched[ctx.atmIdx].ce.ltp || null,
    atmPutLtp: ctx.enriched[ctx.atmIdx].pe.ltp || null,
    atmStraddle: ctx.atmStraddle,
    pcrOi: ctx.pcrOi,
    totalNetGex: ctx.totalNetGex,
    maxPain: ctx.maxPain,
    callWall: ctx.callWall.strike,
    putWall: ctx.putWall.strike,
    ceScore: ctx.conviction.ceTotal,
    peScore: ctx.conviction.peTotal,
    verdict: ctx.conviction.verdict,
    verdictReason: ctx.conviction.verdictReason,
    verdictTone: ctx.conviction.verdictTone || 'neutral',
    statusLabel: ctx.mktInfo.marketStatus || 'UNKNOWN',
    isMarketOpen: isMarketOpenStatus_(ctx.mktInfo.marketStatus),
    giftNifty: ctx.mktInfo.giftNifty || '--',
    ivVsVwap: ctx.greekSummary ? ctx.greekSummary.ivVsVwap : null,
    rvPct: ctx.rvPct != null ? ctx.rvPct : null,
    vix5m: ctx.vixMetrics && ctx.vixMetrics.dSpot5m != null ? ctx.vixMetrics.dSpot5m : null,
    ffmcUpPct: ctx.indicesInfo.breadth.ffmcUpPct,
    allNseAdv: ctx.indicesInfo.breadth.allNseAdv || 0,
    allNseDec: ctx.indicesInfo.breadth.allNseDec || 0,
    smartBias: ctx.smartMoney ? ctx.smartMoney.smartBias : 'NEUTRAL',
    smartDate: ctx.smartMoney ? (ctx.smartMoney.partDate || ctx.smartMoney.cashDate || '') : '',
    fiiFutIdxNet: ctx.smartMoney ? ctx.smartMoney.fiiFutIdxNet : 0,
    fiiFutStkNet: ctx.smartMoney ? ctx.smartMoney.fiiFutStkNet : 0,
    fiiFutIdxVolNet: ctx.smartMoney ? ctx.smartMoney.fiiFutIdxVolNet : 0,
    blockNetCr: ctx.blockStatus.eligible ? ctx.liveInstFlow.blockNetCr : null,
    blockStatus: ctx.blockStatus,
    callsValCr: ctx.liveInstFlow ? ctx.liveInstFlow.callsValCr : 0,
    putsValCr: ctx.liveInstFlow ? ctx.liveInstFlow.putsValCr : 0,
    foOrdersToTrade: ctx.liveInstFlow ? (ctx.liveInstFlow.foOrdersToTrade || 0) : 0,
    idxOptPremRelPct: ctx.liveInstFlow ? (ctx.liveInstFlow.idxOptPremRelPct || 0) : 0,
    liveDecoder: ctx.liveDecoder ? {
      window: ctx.liveDecoder.window,
      regime: ctx.liveDecoder.regime,
      ceTag: ctx.liveDecoder.ceTag,
      peTag: ctx.liveDecoder.peTag,
      oiEfficiencyPct: ctx.liveDecoder.oiEfficiencyPct,
      flowQuality: ctx.liveDecoder.flowQuality,
      sweep: ctx.liveDecoder.sweep,
      summary: ctx.liveDecoder.summary,
    } : null,
    topCe: ctx.picks.ce[0] || null,
    topPe: ctx.picks.pe[0] || null,
    paper: ctx.paperSummary,
    entryStatus: ctx.paperSummary.detail,
  };
}

/* ========================================================================== */
/* 11. SIDEBAR RPC FUNCTIONS                                                  */
/* ========================================================================== */

function getSidebarState() {
  const props = PropertiesService.getScriptProperties();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const cfg = readConfig_(ss);
  const raw = props.getProperty(PROP_KEYS.LAST_STATE);
  const parsed = raw ? JSON.parse(raw) : { ok: true, cycle: 0, verdict: '⏳ WAITING' };
  if (!parsed.nseTimestamp) { parsed.ceScore = null; parsed.peScore = null; }
  if (!parsed.blockStatus || !parsed.blockStatus.eligible) parsed.blockNetCr = null;
  const quoteMs = parseNseTimestamp_(parsed.nseTimestamp);
  parsed.quoteMs = quoteMs;
  parsed.quoteAgeSeconds = quoteMs ? Math.floor((Date.now() - quoteMs) / 1000) : null;
  if (parsed.isMarketOpen && (!quoteMs || Date.now() - quoteMs > 180000)) {
    parsed.statusLabel = 'STALE';
    parsed.isMarketOpen = false;
    parsed.verdict = 'WAIT — STALE QUOTES';
    parsed.verdictTone = 'neutral';
    parsed.verdictReason = 'The NSE timestamp is more than three minutes old.';
    parsed.entryStatus = 'Paused · stale exchange quotes';
    parsed.topCe = null;
    parsed.topPe = null;
  }
  parsed.config = {
    symbol: cfg.symbol,
    assetType: cfg.assetType,
    expiryMode: cfg.expiryMode,
    paperEnabled: cfg.paperEnabled,
    intervalSec: cfg.intervalSec,
    threshold: cfg.entryThreshold,
    maxSpreadPct: cfg.maxSpreadPct,
    minDelta: cfg.minDelta,
    maxDelta: cfg.maxDelta,
  };
  return parsed;
}

function updateSidebarConfig(newSymbol, newExpiry, paperEnabled) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_NAMES.CONFIG);
  if (!sh) throw new Error('CONFIG sheet not found');
  const prevSym = String(sh.getRange('B2').getValue() || 'NIFTY').trim().toUpperCase();
  const sym = String(newSymbol || 'NIFTY').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9&.-]{0,29}$/.test(sym)) throw new Error('Invalid NSE symbol');
  const assetType = INDEX_SYMBOLS.has(sym) ? 'Indices' : 'Equity';
  const effExpiry = prevSym !== sym || !newExpiry ? 'AUTO_NEAREST' : String(newExpiry).trim();
  if (effExpiry !== 'AUTO_NEAREST' && !parseNseTimestamp_(effExpiry + ' 15:30:00')) throw new Error('Invalid expiry');
  sh.getRange('B2').setValue(sym);
  sh.getRange('B3').setValue(assetType);
  sh.getRange('B4').setNumberFormat('@').setValue(effExpiry);
  sh.getRange('B14').setValue(paperEnabled ? 'YES' : 'NO');
  SpreadsheetApp.flush();
  return getSidebarState();
}

/* ========================================================================== */
/* 12. FORMATTING HELPERS                                                     */
/* ========================================================================== */

function clamp_(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function fmtSigned_(v, dec) {
  const n = Number(v) || 0;
  return (n >= 0 ? '+' : '') + n.toFixed(dec);
}

function fmtLakh_(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 100000) return (n / 100000).toFixed(2) + 'L';
  if (Math.abs(n) >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(Math.round(n));
}

function formatIstTime_(d) {
  return Utilities.formatDate(d, 'Asia/Kolkata', 'HH:mm:ss');
}

function formatIstDateTime_(d) {
  return Utilities.formatDate(d, 'Asia/Kolkata', 'dd-MMM-yyyy HH:mm:ss');
}

function escapeHtml_(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
