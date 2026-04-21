const DEFAULT_SETTINGS = {
  pair: 'EUR/USD',
  biasTimeframe: '1h',
  setupTimeframe: '15min',
  triggerTimeframe: '5min',
  monitorTimeframe: '1min',
  activeSessions: [
    { start: '08:00', end: '11:00' },
    { start: '13:00', end: '16:00' },
  ],
  activeScanIntervalMin: 2,
  monitorEnabled: true,
  monitorStart: '16:00',
  monitorEnd: '22:00',
  monitorScanIntervalMin: 60,
  weekendScanning: false,
  biasEmaFast: 20,
  biasEmaSlow: 50,
  valueEmaLength: 20,
  useVwap: true,
  atrLength: 14,
  h1StructureLookback: 3,
  m15ImpulseLookback: 8,
  m15ImpulseMinAtrMultiple: 0.8,
  m15PullbackMinRetracePct: 0.2,
  m15PullbackMaxRetracePct: 0.65,
  valueZoneTolerancePips: 4,
  triggerSweepLookback: 6,
  triggerCloseThroughZone: true,
  triggerBodyPctMin: 0.45,
  triggerWickPctMin: 0.3,
  entryBufferPips: 0.2,
  stopBufferPips: 0.2,
  stopAtrSanityMultiple: 0.8,
  ideaValidityMinutes: 15,
  tp1RR: 1.5,
  tp2RR: 2.5,
  buildingThresholdPct: 60,
};

function mergeSettings(stored = {}) {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    activeSessions: Array.isArray(stored.activeSessions) && stored.activeSessions.length
      ? stored.activeSessions.map((s, idx) => ({
          start: s?.start || DEFAULT_SETTINGS.activeSessions[idx]?.start || '08:00',
          end: s?.end || DEFAULT_SETTINGS.activeSessions[idx]?.end || '11:00',
        }))
      : DEFAULT_SETTINGS.activeSessions,
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  mergeSettings,
};
