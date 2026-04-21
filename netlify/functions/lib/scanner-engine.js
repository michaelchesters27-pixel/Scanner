const { DateTime } = require('luxon');
const { createSupabaseAdmin } = require('./supabase');
const { DEFAULT_SETTINGS, mergeSettings } = require('./default-settings');
const { ema, atr, pipSize, pipsBetween, round } = require('./math');

const PAIR = 'EUR/USD';
const SCANNER_CODE = 'eurusd-continuation-master';
const APP_TZ = process.env.APP_TIMEZONE || 'Europe/London';

function jsonHeaders() {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
}

function parseTimeToMinutes(text) {
  const [h, m] = String(text || '00:00').split(':').map((v) => Number(v || 0));
  return h * 60 + m;
}

function nowLocal() {
  return DateTime.now().setZone(APP_TZ);
}

function weekdayAllowed(settings, local) {
  if (settings.weekendScanning) return true;
  return local.weekday >= 1 && local.weekday <= 5;
}

function insideWindow(local, startText, endText) {
  const minutes = local.hour * 60 + local.minute;
  const start = parseTimeToMinutes(startText);
  const end = parseTimeToMinutes(endText);
  return minutes >= start && minutes < end;
}

function getScheduleState(settings, local) {
  const weekday = weekdayAllowed(settings, local);
  const activeWindow = weekday && settings.activeSessions.some((s) => insideWindow(local, s.start, s.end));
  const monitorWindow = weekday && settings.monitorEnabled && insideWindow(local, settings.monitorStart, settings.monitorEnd);
  return {
    activeWindow,
    monitorWindow,
    createIdeas: activeWindow,
    canMonitor: activeWindow || monitorWindow,
    mode: activeWindow ? 'ACTIVE' : monitorWindow ? 'MONITOR' : 'IDLE',
  };
}

function isAlignedMinute(local, intervalMin) {
  const safe = Math.max(1, Number(intervalMin || 1));
  return local.minute % safe === 0;
}

function isDueTrigger(trigger, settings, local, force = false) {
  if (force) return true;
  const schedule = getScheduleState(settings, local);
  if (trigger === 'MANUAL') return true;
  if (trigger === 'ACTIVE') return schedule.activeWindow && isAlignedMinute(local, settings.activeScanIntervalMin);
  if (trigger === 'MONITOR') return schedule.monitorWindow && isAlignedMinute(local, settings.monitorScanIntervalMin);
  return schedule.activeWindow || schedule.monitorWindow;
}

function computeNextScanText(settings, local) {
  const allCandidates = [];
  function pushAligned(base, interval) {
    let candidate = base.plus({ minutes: 1 }).startOf('minute');
    while (candidate.minute % interval !== 0) candidate = candidate.plus({ minutes: 1 });
    allCandidates.push(candidate);
  }

  const schedule = getScheduleState(settings, local);
  if (schedule.activeWindow) pushAligned(local, settings.activeScanIntervalMin);
  if (schedule.monitorWindow) pushAligned(local, settings.monitorScanIntervalMin);

  for (let dayOffset = 0; dayOffset < 8; dayOffset += 1) {
    const day = local.plus({ days: dayOffset }).startOf('day');
    if (!weekdayAllowed(settings, day)) continue;
    for (const s of settings.activeSessions) {
      const [sh, sm] = s.start.split(':').map(Number);
      const start = day.set({ hour: sh, minute: sm, second: 0, millisecond: 0 });
      if (start > local) allCandidates.push(start);
    }
    if (settings.monitorEnabled) {
      const [mh, mm] = settings.monitorStart.split(':').map(Number);
      const start = day.set({ hour: mh, minute: mm, second: 0, millisecond: 0 });
      if (start > local) allCandidates.push(start);
    }
  }

  if (!allCandidates.length) return '--';
  allCandidates.sort((a, b) => a.toMillis() - b.toMillis());
  return allCandidates[0].toFormat('HH:mm');
}

async function fetchSeries(interval, outputsize = 200) {
  const key = process.env.TWELVEDATA_API_KEY;
  if (!key) throw new Error('Missing TWELVEDATA_API_KEY');
  const url = new URL('https://api.twelvedata.com/time_series');
  url.searchParams.set('symbol', PAIR);
  url.searchParams.set('interval', interval);
  url.searchParams.set('outputsize', String(outputsize));
  url.searchParams.set('timezone', 'UTC');
  url.searchParams.set('apikey', key);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Twelve Data HTTP ${res.status}`);
  const json = await res.json();
  if (json.status === 'error') throw new Error(json.message || 'Twelve Data error');
  const values = Array.isArray(json.values) ? json.values.slice().reverse() : [];
  return values.map((row) => ({
    datetime: row.datetime,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume || 0),
  }));
}

function toUtcIso(sqlDatetime) {
  return DateTime.fromSQL(sqlDatetime, { zone: 'utc' }).toISO();
}

function localFromUtcIso(iso) {
  return DateTime.fromISO(iso, { zone: 'utc' }).setZone(APP_TZ);
}

function sessionVwap(candles, local) {
  const sessionStart = local.startOf('day');
  const rows = candles.filter((c) => DateTime.fromSQL(c.datetime, { zone: 'utc' }).setZone(APP_TZ) >= sessionStart);
  const eligible = rows.length ? rows : candles.slice(-48);
  let pv = 0;
  let vol = 0;
  for (const c of eligible) {
    const typical = (c.high + c.low + c.close) / 3;
    const v = Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 1;
    pv += typical * v;
    vol += v;
  }
  return vol ? pv / vol : eligible.at(-1)?.close ?? null;
}

function detectH1Bias(h1, settings) {
  const closes = h1.map((c) => c.close);
  const fastArr = ema(closes, settings.biasEmaFast);
  const slowArr = ema(closes, settings.biasEmaSlow);
  const latest = h1.at(-1);
  const fast = fastArr.at(-1);
  const slow = slowArr.at(-1);
  const sepPips = fast != null && slow != null ? pipsBetween(fast, slow, PAIR) : 0;
  const lookback = Math.max(2, Number(settings.h1StructureLookback || 3));
  const swings = h1.slice(-(lookback + 1));
  let higherLows = true;
  let higherHighs = true;
  let lowerLows = true;
  let lowerHighs = true;
  for (let i = 1; i < swings.length; i += 1) {
    higherLows = higherLows && swings[i].low >= swings[i - 1].low;
    higherHighs = higherHighs && swings[i].high >= swings[i - 1].high;
    lowerLows = lowerLows && swings[i].low <= swings[i - 1].low;
    lowerHighs = lowerHighs && swings[i].high <= swings[i - 1].high;
  }
  const bullish = !!latest && !!fast && !!slow && latest.close > fast && latest.close > slow && fast > slow && higherLows && higherHighs;
  const bearish = !!latest && !!fast && !!slow && latest.close < fast && latest.close < slow && fast < slow && lowerLows && lowerHighs;
  const flat = sepPips < 4;
  return {
    bias: bullish ? 'BULLISH' : bearish ? 'BEARISH' : 'NEUTRAL',
    bullish,
    bearish,
    flat,
    emaFast: round(fast),
    emaSlow: round(slow),
    separationPips: Number(sepPips.toFixed(1)),
  };
}

function between(value, a, b) {
  return value >= Math.min(a, b) && value <= Math.max(a, b);
}

function percentage(part, total) {
  if (!total) return 0;
  return part / total;
}

function getLastClosed(candles) {
  if (!candles || !candles.length) return null;
  return candles.at(-1);
}

function detectM15Setup(m15, settings, bias, vwap) {
  const closes = m15.map((c) => c.close);
  const emaArr = ema(closes, settings.valueEmaLength);
  const atrArr = atr(m15, settings.atrLength);
  const latest = getLastClosed(m15);
  const zoneMid = settings.useVwap ? (((emaArr.at(-1) || latest?.close || 0) + (vwap || latest?.close || 0)) / 2) : (emaArr.at(-1) || latest?.close || 0);
  const pip = pipSize(PAIR);
  const tolerance = Number(settings.valueZoneTolerancePips || 4) * pip;
  const zoneLow = zoneMid - tolerance;
  const zoneHigh = zoneMid + tolerance;
  const atrNow = atrArr.at(-1) || null;
  const lookback = Math.max(6, Number(settings.m15ImpulseLookback || 8));
  const bars = m15.slice(-lookback);

  const base = {
    bias,
    atr: round(atrNow),
    valueEma: round(emaArr.at(-1)),
    vwap: round(vwap),
    zoneMid: round(zoneMid),
    zoneLow: round(zoneLow),
    zoneHigh: round(zoneHigh),
    impulse: false,
    impulsePips: 0,
    pullbackIntoValue: false,
    pullbackRetracePct: null,
    controlledPullback: false,
    breakoutAreaRetest: false,
    direction: bias === 'BULLISH' ? 'BUY' : bias === 'BEARISH' ? 'SELL' : null,
    impulseStart: null,
    impulseEnd: null,
  };
  if (!latest || !atrNow || bars.length < 6 || bias === 'NEUTRAL') return base;

  if (bias === 'BULLISH') {
    const scope = bars.slice(0, -2);
    const lowRow = scope.reduce((best, c, idx) => (best == null || c.low < best.row.low ? { idx, row: c } : best), null);
    const highRow = scope.reduce((best, c, idx) => (best == null || c.high > best.row.high ? { idx, row: c } : best), null);
    if (!lowRow || !highRow || highRow.idx <= lowRow.idx) return base;
    const impulseLow = lowRow.row.low;
    const impulseHigh = highRow.row.high;
    const move = impulseHigh - impulseLow;
    const movePips = move / pip;
    const retrace = impulseHigh - latest.low;
    const retracePct = percentage(retrace, move);
    const breakoutArea = impulseHigh - move * 0.25;
    base.impulse = move >= atrNow * Number(settings.m15ImpulseMinAtrMultiple || 0.8);
    base.impulsePips = Number(movePips.toFixed(1));
    base.pullbackIntoValue = latest.low <= zoneHigh;
    base.pullbackRetracePct = Number((retracePct * 100).toFixed(1));
    base.controlledPullback = retracePct >= Number(settings.m15PullbackMinRetracePct || 0.2) && retracePct <= Number(settings.m15PullbackMaxRetracePct || 0.65) && latest.low > impulseLow;
    base.breakoutAreaRetest = latest.low <= breakoutArea;
    base.impulseStart = round(impulseLow);
    base.impulseEnd = round(impulseHigh);
    return base;
  }

  const scope = bars.slice(0, -2);
  const highRow = scope.reduce((best, c, idx) => (best == null || c.high > best.row.high ? { idx, row: c } : best), null);
  const lowRow = scope.reduce((best, c, idx) => (best == null || c.low < best.row.low ? { idx, row: c } : best), null);
  if (!lowRow || !highRow || lowRow.idx <= highRow.idx) return base;
  const impulseHigh = highRow.row.high;
  const impulseLow = lowRow.row.low;
  const move = impulseHigh - impulseLow;
  const movePips = move / pip;
  const retrace = latest.high - impulseLow;
  const retracePct = percentage(retrace, move);
  const breakoutArea = impulseLow + move * 0.25;
  base.impulse = move >= atrNow * Number(settings.m15ImpulseMinAtrMultiple || 0.8);
  base.impulsePips = Number(movePips.toFixed(1));
  base.pullbackIntoValue = latest.high >= zoneLow;
  base.pullbackRetracePct = Number((retracePct * 100).toFixed(1));
  base.controlledPullback = retracePct >= Number(settings.m15PullbackMinRetracePct || 0.2) && retracePct <= Number(settings.m15PullbackMaxRetracePct || 0.65) && latest.high < impulseHigh;
  base.breakoutAreaRetest = latest.high >= breakoutArea;
  base.impulseStart = round(impulseHigh);
  base.impulseEnd = round(impulseLow);
  return base;
}

function detectM5Trigger(m5, settings, setup, bias) {
  const pip = pipSize(PAIR);
  const latest = getLastClosed(m5);
  const prev = m5.at(-2);
  const atrArr = atr(m5, settings.atrLength);
  const atrNow = atrArr.at(-1) || setup.atr || null;
  const lookback = Math.max(4, Number(settings.triggerSweepLookback || 6));
  const history = m5.slice(-(lookback + 2), -1);
  const valueMid = setup.zoneMid;

  const context = {
    direction: bias === 'BULLISH' ? 'BUY' : bias === 'BEARISH' ? 'SELL' : null,
    sweep: false,
    reclaim: false,
    bodyPct: null,
    wickPct: null,
    actionable: false,
    orderType: null,
    trigger: null,
    stop: null,
    riskPips: null,
    reason: null,
  };
  if (!latest || !prev || !atrNow || !history.length || bias === 'NEUTRAL') return context;

  const range = Math.max(latest.high - latest.low, pip);
  const bodyPct = Math.abs(latest.close - latest.open) / range;
  context.bodyPct = Number((bodyPct * 100).toFixed(1));

  if (bias === 'BULLISH') {
    const priorLow = Math.min(...history.map((c) => c.low));
    const wick = Math.min(latest.open, latest.close) - latest.low;
    const wickPct = wick / range;
    context.wickPct = Number((wickPct * 100).toFixed(1));
    context.sweep = latest.low < priorLow || between(latest.low, setup.zoneLow, setup.zoneHigh) || latest.low < setup.zoneLow;
    context.reclaim = latest.close > latest.open && latest.close > valueMid && (!settings.triggerCloseThroughZone || latest.close > setup.zoneHigh);
    context.orderType = 'BUY_STOP';
    context.trigger = round(latest.high + Number(settings.entryBufferPips || 0.2) * pip);
    const structureStop = latest.low - Number(settings.stopBufferPips || 0.2) * pip;
    const maxRisk = atrNow * Math.max(0.4, Number(settings.stopAtrSanityMultiple || 0.8));
    const rawRisk = context.trigger - structureStop;
    if (rawRisk <= maxRisk * 1.4) {
      context.stop = round(structureStop);
    } else {
      context.stop = round(context.trigger - maxRisk);
    }
    const riskPips = (context.trigger - context.stop) / pip;
    context.riskPips = Number(riskPips.toFixed(1));
    context.actionable = setup.impulse && setup.pullbackIntoValue && setup.controlledPullback && context.sweep && context.reclaim && bodyPct >= Number(settings.triggerBodyPctMin || 0.45) && wickPct >= Number(settings.triggerWickPctMin || 0.3) && context.trigger > latest.close;
    context.reason = 'M5 low sweep into value followed by bullish reclaim';
    return context;
  }

  const priorHigh = Math.max(...history.map((c) => c.high));
  const wick = latest.high - Math.max(latest.open, latest.close);
  const wickPct = wick / range;
  context.wickPct = Number((wickPct * 100).toFixed(1));
  context.sweep = latest.high > priorHigh || between(latest.high, setup.zoneLow, setup.zoneHigh) || latest.high > setup.zoneHigh;
  context.reclaim = latest.close < latest.open && latest.close < valueMid && (!settings.triggerCloseThroughZone || latest.close < setup.zoneLow);
  context.orderType = 'SELL_STOP';
  context.trigger = round(latest.low - Number(settings.entryBufferPips || 0.2) * pip);
  const structureStop = latest.high + Number(settings.stopBufferPips || 0.2) * pip;
  const maxRisk = atrNow * Math.max(0.4, Number(settings.stopAtrSanityMultiple || 0.8));
  const rawRisk = structureStop - context.trigger;
  if (rawRisk <= maxRisk * 1.4) {
    context.stop = round(structureStop);
  } else {
    context.stop = round(context.trigger + maxRisk);
  }
  const riskPips = (context.stop - context.trigger) / pip;
  context.riskPips = Number(riskPips.toFixed(1));
  context.actionable = setup.impulse && setup.pullbackIntoValue && setup.controlledPullback && context.sweep && context.reclaim && bodyPct >= Number(settings.triggerBodyPctMin || 0.45) && wickPct >= Number(settings.triggerWickPctMin || 0.3) && context.trigger < latest.close;
  context.reason = 'M5 high sweep into value followed by bearish rejection';
  return context;
}

function buildTradeFromTrigger(triggerCtx, settings) {
  if (!triggerCtx.actionable || triggerCtx.trigger == null || triggerCtx.stop == null) {
    return {
      direction: triggerCtx.direction,
      orderType: triggerCtx.orderType,
      entry: null,
      stop: null,
      tp1: null,
      tp2: null,
      rrPrimary: Number(settings.tp1RR || 1.5),
      rrExtended: Number(settings.tp2RR || 2.5),
      actionable: false,
      validUntil: null,
    };
  }

  const risk = Math.abs(triggerCtx.trigger - triggerCtx.stop);
  const bullish = triggerCtx.direction === 'BUY';
  const tp1 = bullish
    ? triggerCtx.trigger + risk * Number(settings.tp1RR || 1.5)
    : triggerCtx.trigger - risk * Number(settings.tp1RR || 1.5);
  const tp2 = bullish
    ? triggerCtx.trigger + risk * Number(settings.tp2RR || 2.5)
    : triggerCtx.trigger - risk * Number(settings.tp2RR || 2.5);

  return {
    direction: triggerCtx.direction,
    orderType: triggerCtx.orderType,
    entry: round(triggerCtx.trigger),
    stop: round(triggerCtx.stop),
    tp1: round(tp1),
    tp2: round(tp2),
    rrPrimary: Number(settings.tp1RR || 1.5),
    rrExtended: Number(settings.tp2RR || 2.5),
    actionable: true,
    validUntil: DateTime.utc().plus({ minutes: Number(settings.ideaValidityMinutes || 15) }).toISO(),
  };
}

function buildChecklist(schedule, bias, setup, triggerCtx, settings) {
  const items = [
    { key: 'window', label: 'Inside active trade window', passed: schedule.activeWindow },
    { key: 'bias', label: 'H1 bias is clear', passed: bias.bias !== 'NEUTRAL' && !bias.flat },
    { key: 'stack', label: 'H1 EMA stack is aligned', passed: (bias.bullish || bias.bearish) && !bias.flat },
    { key: 'impulse', label: 'M15 impulse exists', passed: setup.impulse },
    { key: 'pullback', label: 'M15 pullback into value', passed: setup.pullbackIntoValue },
    { key: 'control', label: 'M15 pullback remains controlled', passed: setup.controlledPullback },
    { key: 'sweep', label: 'M5 sweep is present', passed: triggerCtx.sweep },
    { key: 'reclaim', label: 'M5 reclaim / rejection confirms', passed: triggerCtx.reclaim },
    { key: 'entry', label: 'Pending-order structure is valid', passed: triggerCtx.actionable },
  ];
  const passed = items.filter((item) => item.passed).length;
  const percent = Math.round((passed / items.length) * 100);
  return { items, passed, percent, building: percent >= Number(settings.buildingThresholdPct || 60) };
}

function buildScannerState(schedule, bias, triggerCtx, checklist) {
  if (schedule.monitorWindow && !schedule.activeWindow) return 'MONITORING';
  if (!schedule.activeWindow) return 'OFF_WINDOW';
  if (triggerCtx.actionable) return triggerCtx.direction === 'BUY' ? 'BUY_STOP_IDEA' : 'SELL_STOP_IDEA';
  if (checklist.building && bias.bias !== 'NEUTRAL') return 'BUILDING';
  return 'NO_TRADE';
}

function buildSummary(state, schedule, bias, setup, triggerCtx) {
  const bits = [];
  bits.push(`Mode ${schedule.mode}`);
  bits.push(`Bias ${bias.bias}`);
  if (setup.impulsePips) bits.push(`M15 impulse ${setup.impulsePips} pips`);
  if (setup.pullbackRetracePct != null) bits.push(`Retrace ${setup.pullbackRetracePct}%`);
  if (state === 'BUY_STOP_IDEA') return `Buy Stop idea ready. ${bits.join('. ')}. ${triggerCtx.reason}.`;
  if (state === 'SELL_STOP_IDEA') return `Sell Stop idea ready. ${bits.join('. ')}. ${triggerCtx.reason}.`;
  if (state === 'BUILDING') return `Continuation structure is building. ${bits.join('. ')}.`;
  if (state === 'MONITORING') return `Monitor mode only. Existing ideas are being tracked until 22:00 UK. ${bits.join('. ')}.`;
  if (state === 'OFF_WINDOW') return `Scanner is outside the active setup windows. ${bits.join('. ')}.`;
  return `No qualifying continuation setup on this scan. ${bits.join('. ')}.`;
}

function formatSessionLabel(schedule, local, settings) {
  if (schedule.activeWindow) return 'ACTIVE';
  if (schedule.monitorWindow) return 'MONITOR';
  if (!weekdayAllowed(settings, local)) return 'WEEKEND_OFF';
  return 'IDLE';
}

function buildReasoning(bias, setup, triggerCtx, schedule) {
  const lines = [
    `Schedule mode: ${schedule.mode}`,
    `H1 bias: ${bias.bias}${bias.flat ? ' (compressed)' : ''}`,
    `M15 impulse: ${setup.impulse ? `yes, ${setup.impulsePips} pips` : 'not strong enough'}`,
    `M15 pullback: ${setup.pullbackIntoValue ? 'inside value zone' : 'not inside value zone'}${setup.pullbackRetracePct != null ? `, retrace ${setup.pullbackRetracePct}%` : ''}`,
    `M5 sweep: ${triggerCtx.sweep ? 'yes' : 'no'}`,
    `M5 reclaim/reject: ${triggerCtx.reclaim ? 'yes' : 'no'}`,
    `Pending order valid: ${triggerCtx.actionable ? 'yes' : 'no'}`,
  ];
  return lines.join('. ');
}

async function ensureSettingsRow(supabase) {
  const { data } = await supabase.from('scanner_settings').select('*').eq('id', 1).maybeSingle();
  if (data) return data;
  const insert = {
    id: 1,
    scanner_code: SCANNER_CODE,
    settings: DEFAULT_SETTINGS,
    is_default_profile: true,
    updated_at: new Date().toISOString(),
  };
  await supabase.from('scanner_settings').upsert(insert, { onConflict: 'id' });
  return insert;
}

async function loadSettings(supabase) {
  const row = await ensureSettingsRow(supabase);
  const settings = mergeSettings(row.settings || {});
  return { row, settings, isDefaultProfile: !!row.is_default_profile };
}

async function loadStateRow(supabase) {
  const { data } = await supabase.from('scanner_state').select('*').eq('id', 1).maybeSingle();
  return data || null;
}

async function saveSettingsToDb(supabase, incoming, reset = false) {
  const next = reset ? DEFAULT_SETTINGS : mergeSettings(incoming);
  const payload = {
    id: 1,
    scanner_code: SCANNER_CODE,
    settings: next,
    is_default_profile: reset ? true : JSON.stringify(next) === JSON.stringify(DEFAULT_SETTINGS),
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('scanner_settings').upsert(payload, { onConflict: 'id' });
  if (error) throw new Error(error.message);
  return payload;
}

function recentBarsSince(m1Bars, sinceIso) {
  if (!sinceIso) return m1Bars.slice(-180);
  const since = DateTime.fromISO(sinceIso, { zone: 'utc' }).minus({ minutes: 1 });
  return m1Bars.filter((bar) => DateTime.fromSQL(bar.datetime, { zone: 'utc' }) >= since);
}

function evaluateTradeRow(row, bars, nowUtcIso) {
  let status = row.status;
  let triggeredAt = row.triggered_at || null;
  let tp1HitAt = row.tp1_hit_at || null;
  let tp2HitAt = row.tp2_hit_at || null;
  let closedAt = row.closed_at || null;
  let outcomePrice = row.outcome_price || null;
  let outcomeNote = row.outcome_note || null;
  const isBuy = row.direction === 'BUY';
  const entry = Number(row.entry);
  const stop = Number(row.stop);
  const tp1 = Number(row.tp1);
  const tp2 = Number(row.tp2);
  const expiry = row.expiry_time ? DateTime.fromISO(row.expiry_time, { zone: 'utc' }) : null;

  for (const bar of bars) {
    const barTime = DateTime.fromSQL(bar.datetime, { zone: 'utc' });
    const touchedEntry = isBuy ? bar.high >= entry : bar.low <= entry;
    const touchedStop = isBuy ? bar.low <= stop : bar.high >= stop;
    const touchedTp1 = isBuy ? bar.high >= tp1 : bar.low <= tp1;
    const touchedTp2 = isBuy ? bar.high >= tp2 : bar.low <= tp2;

    if (status === 'WAITING') {
      if (expiry && barTime > expiry) {
        status = 'EXPIRED';
        closedAt = barTime.toISO();
        outcomeNote = 'Idea expired before trigger';
        break;
      }
      if (touchedEntry) {
        status = 'TRIGGERED';
        triggeredAt = barTime.toISO();
        outcomePrice = entry;
        if (touchedTp1) {
          status = 'WIN';
          tp1HitAt = barTime.toISO();
          if (touchedTp2) tp2HitAt = barTime.toISO();
          closedAt = barTime.toISO();
          outcomePrice = tp1;
          outcomeNote = touchedTp2 ? 'TP1 and TP2 reached after trigger' : 'TP1 hit first after trigger';
          break;
        }
        if (touchedStop) {
          status = 'LOSS';
          closedAt = barTime.toISO();
          outcomePrice = stop;
          outcomeNote = 'Stop loss hit after trigger';
          break;
        }
      } else if (touchedStop) {
        status = 'INVALIDATED';
        closedAt = barTime.toISO();
        outcomePrice = stop;
        outcomeNote = 'Setup invalidated before trigger';
        break;
      }
    } else if (status === 'TRIGGERED') {
      if (touchedTp1) {
        status = 'WIN';
        tp1HitAt = barTime.toISO();
        if (touchedTp2) tp2HitAt = barTime.toISO();
        closedAt = barTime.toISO();
        outcomePrice = tp1;
        outcomeNote = touchedTp2 ? 'TP1 and TP2 reached after trigger' : 'TP1 hit first after trigger';
        break;
      }
      if (touchedStop) {
        status = 'LOSS';
        closedAt = barTime.toISO();
        outcomePrice = stop;
        outcomeNote = 'Stop loss hit after trigger';
        break;
      }
    } else if (status === 'WIN') {
      if (!tp2HitAt && touchedTp2) {
        tp2HitAt = barTime.toISO();
        outcomeNote = 'TP1 hit first; TP2 later reached';
        break;
      }
    }
  }

  if (status === 'WAITING' && expiry && DateTime.fromISO(nowUtcIso, { zone: 'utc' }) > expiry) {
    status = 'EXPIRED';
    closedAt = nowUtcIso;
    outcomeNote = 'Idea expired before trigger';
  }

  return {
    status,
    triggered_at: triggeredAt,
    tp1_hit_at: tp1HitAt,
    tp2_hit_at: tp2HitAt,
    closed_at: closedAt,
    outcome_price: outcomePrice,
    outcome_note: outcomeNote,
    last_checked_at: nowUtcIso,
    updated_at: new Date().toISOString(),
  };
}

async function updateExistingTradeOutcomes(supabase, m1Bars, nowUtcIso) {
  const { data: rows, error } = await supabase
    .from('trade_ideas')
    .select('*')
    .in('status', ['WAITING', 'TRIGGERED', 'WIN']);
  if (error || !rows) return;
  for (const row of rows) {
    const bars = recentBarsSince(m1Bars, row.last_checked_at || row.scan_time);
    if (!bars.length) continue;
    const next = evaluateTradeRow(row, bars, nowUtcIso);
    const changed = Object.keys(next).some((key) => next[key] !== row[key]);
    if (changed) {
      await supabase.from('trade_ideas').update(next).eq('id', row.id);
    }
  }
}

function buildStats(rows) {
  const totalIdeas = rows.filter((r) => ['WAITING', 'TRIGGERED', 'WIN', 'LOSS', 'EXPIRED', 'INVALIDATED'].includes(r.status)).length;
  const wins = rows.filter((r) => r.status === 'WIN').length;
  const losses = rows.filter((r) => r.status === 'LOSS').length;
  const active = rows.filter((r) => ['WAITING', 'TRIGGERED'].includes(r.status)).length;
  const expired = rows.filter((r) => r.status === 'EXPIRED').length;
  const invalidated = rows.filter((r) => r.status === 'INVALIDATED').length;
  const building = rows.filter((r) => r.status === 'BUILDING').length;
  return {
    totalIdeas,
    wins,
    losses,
    active,
    expired,
    invalidated,
    building,
    winRate: wins + losses ? Number(((wins / (wins + losses)) * 100).toFixed(1)) : 0,
  };
}

async function persistDashboard(supabase, payload, canStoreIdea) {
  const stateUpsert = {
    id: 1,
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: payload.state,
    direction: payload.trade.direction,
    order_type: payload.trade.orderType,
    bias: payload.bias,
    session: payload.session,
    entry: payload.trade.entry,
    stop: payload.trade.stop,
    tp1: payload.trade.tp1,
    tp2: payload.trade.tp2,
    rr_primary: payload.trade.rrPrimary,
    rr_extended: payload.trade.rrExtended,
    progress_percent: payload.progress.percent,
    summary: payload.summary,
    key_levels: payload.levels,
    checklist: payload.checklist,
    reasoning: payload.reasoning,
    last_scan_time: payload.scanTimeUtc,
    raw_payload: payload,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('scanner_state').upsert(stateUpsert, { onConflict: 'id' });
  if (error) throw new Error(error.message);

  const shouldStore = canStoreIdea && ['BUY_STOP_IDEA', 'SELL_STOP_IDEA', 'BUILDING'].includes(payload.state);
  if (shouldStore) {
    const candleKey = payload.latestM5CandleTimeUtc || payload.scanTimeUtc;
    const fingerprint = [payload.state, payload.trade.direction || 'NA', payload.trade.entry || 'NA', candleKey.slice(0, 16)].join('-');
    const { data: existing } = await supabase.from('trade_ideas').select('id').eq('fingerprint', fingerprint).maybeSingle();
    if (!existing) {
      const isIdea = payload.state === 'BUY_STOP_IDEA' || payload.state === 'SELL_STOP_IDEA';
      await supabase.from('trade_ideas').insert({
        scanner_code: SCANNER_CODE,
        pair: PAIR,
        state: payload.state,
        status: isIdea ? 'WAITING' : 'BUILDING',
        direction: payload.trade.direction,
        order_type: payload.trade.orderType,
        bias: payload.bias,
        session: payload.session,
        entry: payload.trade.entry,
        stop: payload.trade.stop,
        tp1: payload.trade.tp1,
        tp2: payload.trade.tp2,
        rr_primary: payload.trade.rrPrimary,
        rr_extended: payload.trade.rrExtended,
        progress_percent: payload.progress.percent,
        summary: payload.summary,
        checklist: payload.checklist,
        reasoning: payload.reasoning,
        fingerprint,
        latest_candle_time: payload.latestM5CandleTimeUtc,
        expiry_time: isIdea ? payload.trade.validUntil : null,
        last_checked_at: payload.scanTimeUtc,
        scan_time: payload.scanTimeUtc,
      });
    }
  }

  await supabase.from('scanner_runs').insert({
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: payload.state,
    progress_percent: payload.progress.percent,
    summary: payload.summary,
    scan_time: payload.scanTimeUtc,
  });

  const { data: history } = await supabase
    .from('trade_ideas')
    .select('*')
    .order('scan_time', { ascending: false })
    .limit(30);
  const { data: statsRows } = await supabase.from('trade_ideas').select('status');
  return { history: history || [], stats: buildStats(statsRows || []) };
}

function buildClosedDashboard(local, settings, isDefaultProfile, stateRow, history = [], stats = buildStats([])) {
  const schedule = getScheduleState(settings, local);
  const raw = stateRow?.raw_payload || {};
  return {
    ok: true,
    scanner: {
      name: 'EUR/USD Continuation Scanner',
      code: SCANNER_CODE,
      pair: PAIR,
      state: stateRow?.state || (schedule.monitorWindow ? 'MONITORING' : 'OFF_WINDOW'),
      summary: stateRow?.summary || 'Scanner is outside the active setup windows.',
      nextScanText: computeNextScanText(settings, local),
      marketOpen: weekdayAllowed(settings, local),
      activeWindow: schedule.activeWindow,
      monitorWindow: schedule.monitorWindow,
      canOpenNewTrades: schedule.createIdeas,
      bias: stateRow?.bias || '--',
      trendContext: raw.levels?.trendContext || '--',
      pullbackContext: raw.levels?.pullbackContext || '--',
      confirmationContext: raw.levels?.confirmationContext || '--',
      targetModel: `TP1 ${settings.tp1RR}R / TP2 ${settings.tp2RR}R`,
      lastScanAt: stateRow?.last_scan_time || null,
      price: raw.levels?.currentPrice ?? null,
      session: formatSessionLabel(schedule, local, settings),
      progressPercent: stateRow?.progress_percent ?? 0,
      checklist: stateRow?.checklist || [],
      trade: {
        direction: stateRow?.direction || null,
        orderType: stateRow?.order_type || null,
        entry: stateRow?.entry || null,
        stop: stateRow?.stop || null,
        tp1: stateRow?.tp1 || null,
        tp2: stateRow?.tp2 || null,
        rrPrimary: stateRow?.rr_primary || null,
        rrExtended: stateRow?.rr_extended || null,
        validUntil: raw.trade?.validUntil || null,
        actionable: ['BUY_STOP_IDEA', 'SELL_STOP_IDEA'].includes(stateRow?.state),
      },
      levels: stateRow?.key_levels || {},
      reasoning: stateRow?.reasoning || '--',
      stats,
      ideas: history,
      settingsProfile: isDefaultProfile ? 'DEFAULT' : 'CUSTOM',
    },
  };
}

function normaliseIncomingSettings(incoming = {}) {
  const clean = { ...incoming };
  const keys = [
    'activeScanIntervalMin','monitorScanIntervalMin','biasEmaFast','biasEmaSlow','valueEmaLength','atrLength','h1StructureLookback',
    'm15ImpulseLookback','m15ImpulseMinAtrMultiple','m15PullbackMinRetracePct','m15PullbackMaxRetracePct','valueZoneTolerancePips',
    'triggerSweepLookback','triggerBodyPctMin','triggerWickPctMin','entryBufferPips','stopBufferPips','stopAtrSanityMultiple','ideaValidityMinutes','tp1RR','tp2RR','buildingThresholdPct'
  ];
  for (const key of keys) {
    if (clean[key] !== undefined) clean[key] = Number(clean[key]);
  }
  clean.monitorEnabled = !!clean.monitorEnabled;
  clean.weekendScanning = !!clean.weekendScanning;
  clean.useVwap = !!clean.useVwap;
  clean.triggerCloseThroughZone = !!clean.triggerCloseThroughZone;
  return clean;
}

async function runScan({ trigger = 'MANUAL', force = false } = {}) {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  const local = nowLocal();
  if (!isDueTrigger(trigger, settings, local, force)) {
    const stateRow = await loadStateRow(supabase);
    const { data: history } = await supabase.from('trade_ideas').select('*').order('scan_time', { ascending: false }).limit(30);
    const { data: statsRows } = await supabase.from('trade_ideas').select('status');
    return {
      ok: true,
      skipped: true,
      mode: trigger,
      message: 'Trigger fired but no scan was due at this time.',
      dashboard: buildClosedDashboard(local, settings, isDefaultProfile, stateRow, history || [], buildStats(statsRows || [])),
    };
  }

  const [h1, m15, m5, m1] = await Promise.all([
    fetchSeries(settings.biasTimeframe, 220),
    fetchSeries(settings.setupTimeframe, 220),
    fetchSeries(settings.triggerTimeframe, 220),
    fetchSeries(settings.monitorTimeframe, 500),
  ]);

  const bias = detectH1Bias(h1, settings);
  const currentPrice = round(m1.at(-1)?.close ?? m5.at(-1)?.close ?? null);
  const vwap = sessionVwap(m15, local);
  const setup = detectM15Setup(m15, settings, bias.bias, vwap);
  const triggerCtx = detectM5Trigger(m5, settings, setup, bias.bias);
  const trade = buildTradeFromTrigger(triggerCtx, settings);
  const schedule = getScheduleState(settings, local);
  const checklist = buildChecklist(schedule, bias, setup, triggerCtx, settings);
  const state = buildScannerState(schedule, bias, triggerCtx, checklist);
  const summary = buildSummary(state, schedule, bias, setup, triggerCtx);
  const latestM5CandleTimeUtc = m5.at(-1)?.datetime ? toUtcIso(m5.at(-1).datetime) : null;
  const scanTimeUtc = DateTime.utc().toISO();

  await updateExistingTradeOutcomes(supabase, m1, scanTimeUtc);

  const payload = {
    ok: true,
    scanTimeUtc,
    latestM5CandleTimeUtc,
    state,
    summary,
    bias: bias.bias,
    session: formatSessionLabel(schedule, local, settings),
    progress: checklist,
    checklist: checklist.items,
    trade,
    levels: {
      currentPrice,
      h1EmaFast: bias.emaFast,
      h1EmaSlow: bias.emaSlow,
      separationPips: bias.separationPips,
      vwap: round(vwap),
      valueEma: setup.valueEma,
      atr: setup.atr,
      zoneLow: setup.zoneLow,
      zoneHigh: setup.zoneHigh,
      impulsePips: setup.impulsePips,
      retracePct: setup.pullbackRetracePct,
      trendContext: bias.flat ? 'EMAs are compressed' : bias.bias === 'NEUTRAL' ? 'Higher timeframe mixed' : 'Higher timeframe aligned',
      pullbackContext: setup.pullbackIntoValue ? 'M15 value zone tested' : 'No clean M15 value test yet',
      confirmationContext: triggerCtx.reclaim ? 'M5 sweep and reclaim confirmed' : 'Waiting for M5 sweep/reclaim',
    },
    reasoning: buildReasoning(bias, setup, triggerCtx, schedule),
  };

  const { history, stats } = await persistDashboard(supabase, payload, schedule.createIdeas);
  return {
    ok: true,
    mode: force ? 'FORCED' : trigger,
    message: summary,
    dashboard: {
      ok: true,
      scanner: {
        name: 'EUR/USD Continuation Scanner',
        code: SCANNER_CODE,
        pair: PAIR,
        state,
        summary,
        nextScanText: computeNextScanText(settings, local),
        marketOpen: weekdayAllowed(settings, local),
        activeWindow: schedule.activeWindow,
        monitorWindow: schedule.monitorWindow,
        canOpenNewTrades: schedule.createIdeas,
        bias: bias.bias,
        trendContext: payload.levels.trendContext,
        pullbackContext: payload.levels.pullbackContext,
        confirmationContext: payload.levels.confirmationContext,
        targetModel: `TP1 ${settings.tp1RR}R / TP2 ${settings.tp2RR}R`,
        lastScanAt: scanTimeUtc,
        price: currentPrice,
        session: payload.session,
        progressPercent: checklist.percent,
        checklist: checklist.items,
        trade,
        levels: payload.levels,
        reasoning: payload.reasoning,
        stats,
        ideas: history,
        settingsProfile: isDefaultProfile ? 'DEFAULT' : 'CUSTOM',
      },
    },
  };
}

async function loadDashboardState() {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  const local = nowLocal();
  const stateRow = await loadStateRow(supabase);
  const { data: history } = await supabase.from('trade_ideas').select('*').order('scan_time', { ascending: false }).limit(30);
  const { data: statsRows } = await supabase.from('trade_ideas').select('status');
  const stats = buildStats(statsRows || []);

  if (!stateRow) return buildClosedDashboard(local, settings, isDefaultProfile, null, history || [], stats);
  const raw = stateRow.raw_payload || {};
  const schedule = getScheduleState(settings, local);
  return {
    ok: true,
    scanner: {
      name: 'EUR/USD Continuation Scanner',
      code: SCANNER_CODE,
      pair: PAIR,
      state: stateRow.state,
      summary: stateRow.summary,
      nextScanText: computeNextScanText(settings, local),
      marketOpen: weekdayAllowed(settings, local),
      activeWindow: schedule.activeWindow,
      monitorWindow: schedule.monitorWindow,
      canOpenNewTrades: schedule.createIdeas,
      bias: stateRow.bias,
      trendContext: raw.levels?.trendContext || '--',
      pullbackContext: raw.levels?.pullbackContext || '--',
      confirmationContext: raw.levels?.confirmationContext || '--',
      targetModel: `TP1 ${settings.tp1RR}R / TP2 ${settings.tp2RR}R`,
      lastScanAt: stateRow.last_scan_time,
      price: raw.levels?.currentPrice ?? null,
      session: stateRow.session,
      progressPercent: stateRow.progress_percent || 0,
      checklist: stateRow.checklist || [],
      trade: {
        direction: stateRow.direction,
        orderType: stateRow.order_type,
        entry: stateRow.entry,
        stop: stateRow.stop,
        tp1: stateRow.tp1,
        tp2: stateRow.tp2,
        rrPrimary: stateRow.rr_primary,
        rrExtended: stateRow.rr_extended,
        validUntil: raw.trade?.validUntil || null,
        actionable: ['BUY_STOP_IDEA', 'SELL_STOP_IDEA'].includes(stateRow.state),
      },
      levels: stateRow.key_levels || {},
      reasoning: stateRow.reasoning || raw.reasoning || '--',
      stats,
      ideas: history || [],
      settingsProfile: isDefaultProfile ? 'DEFAULT' : 'CUSTOM',
    },
  };
}

async function loadRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const { settings, isDefaultProfile } = await loadSettings(supabase);
  return { ok: true, settings, defaults: DEFAULT_SETTINGS, isDefaultProfile };
}

async function saveRuntimeSettings(incoming) {
  const supabase = createSupabaseAdmin();
  const row = await saveSettingsToDb(supabase, normaliseIncomingSettings(incoming), false);
  return { ok: true, settings: mergeSettings(row.settings), defaults: DEFAULT_SETTINGS, isDefaultProfile: !!row.is_default_profile };
}

async function resetRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const row = await saveSettingsToDb(supabase, {}, true);
  return { ok: true, settings: mergeSettings(row.settings), defaults: DEFAULT_SETTINGS, isDefaultProfile: true };
}

module.exports = {
  jsonHeaders,
  runScan,
  loadDashboardState,
  loadRuntimeSettings,
  saveRuntimeSettings,
  resetRuntimeSettings,
};
