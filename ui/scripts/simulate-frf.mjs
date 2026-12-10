#!/usr/bin/env node
// SIMULATED, not measured: writes src/components/tune/fixtures/shaketune/frf_simulated.json, a `frf` block in the
// vo-services result's format from the 2nd-order plant model, to test the tuner's measured-plant view without a printer.
// Run: node scripts/simulate-frf.mjs
import { writeFileSync } from 'node:fs'
const fn = 76.6, zeta = 0.091, tau = 0.0025
const freqs = [], mag_db = [], phase_deg = [], coherence = []
for (let f = 5; f <= 200.001; f += 0.5) {
  const r = f / fn
  const re = 1 - r * r, im = 2 * zeta * r
  freqs.push(+f.toFixed(1))
  mag_db.push(+(20 * Math.log10(Math.hypot(1, im) / Math.hypot(re, im)) + 0.3 * Math.sin(f / 3)).toFixed(4)) // small ripple, so it reads as data
  phase_deg.push(+(((Math.atan2(im, 1) - Math.atan2(im, re)) * 180) / Math.PI).toFixed(3))
  // low below 12 Hz (little excitation) and above 160 Hz (sensor roll-off)
  coherence.push(+(f < 12 ? 0.4 + f / 30 : f > 160 ? Math.max(0.3, 0.95 - (f - 160) / 30) : 0.97).toFixed(3))
}
const out = { simulated: true, note: 'SIMULATED from the 2nd-order plant model (fn 76.6 Hz, zeta 0.091); not a printer measurement', freqs, mag_db, phase_deg, se_db: freqs.map(() => 0.1), se_deg: freqs.map(() => 1), coherence, m: freqs.map(() => 16), distortion_db: freqs.map(() => -40), delay_s: tau, delay_steps: [], flipped: false, warnings: [] }
writeFileSync(new URL('../src/components/tune/fixtures/shaketune/frf_simulated.json', import.meta.url), JSON.stringify(out) + '\n')
