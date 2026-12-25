'use strict';

const { getConfig } = require('./env');

const HUB_COORDS = {
  chicago:   { name: 'Chicago',     lat: 41.8781,  lon: -87.6298 },
  la:        { name: 'Los Angeles', lat: 33.7405,  lon: -118.2720 },
  halifax:   { name: 'Halifax',     lat: 44.6488,  lon: -63.5752 },
  santos:    { name: 'Santos',      lat: -23.9608, lon: -46.3336 },
  rotterdam: { name: 'Rotterdam',   lat: 51.9244,  lon: 4.4777 },
  hamburg:   { name: 'Hamburg',     lat: 53.5511,  lon: 9.9937 },
  dubai:     { name: 'Dubai',       lat: 25.0112,  lon: 55.0612 },
  mumbai:    { name: 'Mumbai',      lat: 18.9499,  lon: 72.9502 },
  delhi:     { name: 'Delhi ICD',   lat: 28.5245,  lon: 77.2917 },
  bengaluru: { name: 'Bengaluru',   lat: 12.9716,  lon: 77.5946 },
  chennai:   { name: 'Chennai',     lat: 13.0827,  lon: 80.2707 },
  singapore: { name: 'Singapore',   lat: 1.2644,   lon: 103.8220 },
  shanghai:  { name: 'Shanghai',    lat: 31.2304,  lon: 121.4737 },
  tokyo:     { name: 'Tokyo',       lat: 35.6762,  lon: 139.6503 },
  sydney:    { name: 'Sydney',      lat: -33.8688, lon: 151.2093 }
};

const MODE_PARAMS = {
  rail:  { speedKmh: 58,  costPerTonneKm: 0.042, baseFee: 620,  co2KgPerTonneKm: 0.028, detour: 1.18 },
  ocean: { speedKmh: 33,  costPerTonneKm: 0.021, baseFee: 890,  co2KgPerTonneKm: 0.015, detour: 1.28 },
  air:   { speedKmh: 760, costPerTonneKm: 0.340, baseFee: 1150, co2KgPerTonneKm: 0.560, detour: 1.04 },
  road:  { speedKmh: 66,  costPerTonneKm: 0.095, baseFee: 440,  co2KgPerTonneKm: 0.096, detour: 1.22 }
};

function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, h)));
}

function legMetrics(a, b, mode, tonnes) {
  const mp = MODE_PARAMS[mode] || MODE_PARAMS.road;
  const distKm = haversineKm(a, b) * mp.detour;
  const hours = distKm / mp.speedKmh + (mode === 'ocean' ? 12 : mode === 'rail' ? 4 : mode === 'air' ? 5 : 1.5);
  const cost = distKm * tonnes * mp.costPerTonneKm;
  const co2Kg = distKm * tonnes * mp.co2KgPerTonneKm;
  return { distKm, hours, cost, co2Kg };
}

function routeTotals(nodes, mode, tonnes) {
  const mp = MODE_PARAMS[mode] || MODE_PARAMS.road;
  let distKm = 0, hours = 0, cost = mp.baseFee, co2Kg = 0;
  const legs = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    const m = legMetrics(nodes[i], nodes[i + 1], mode, tonnes);
    distKm += m.distKm;
    hours += m.hours;
    cost += m.cost;
    co2Kg += m.co2Kg;
    legs.push({
      from: nodes[i].name,
      to: nodes[i + 1].name,
      distance_km: Math.round(m.distKm),
      hours: Math.round(m.hours * 10) / 10,
      co2_kg: Math.round(m.co2Kg)
    });
  }
  return {
    distance_km: Math.round(distKm),
    hours: Math.round(hours * 10) / 10,
    estimated_cost: Math.round(cost),
    co2_kg: Math.round(co2Kg),
    legs
  };
}

function edgeScore(a, b, mode, tonnes, goal) {
  const m = legMetrics(a, b, mode, tonnes);
  if (goal === 'fastest') return m.hours;
  if (goal === 'cheapest') return m.cost;
  if (goal === 'greenest') return m.co2Kg;
  return m.distKm * 0.55 + m.hours * 18 + m.co2Kg * 0.08;
}

function nearestNeighborOrder(origin, stops, mode, tonnes, goal) {
  const remaining = stops.slice();
  const ordered = [origin];
  while (remaining.length) {
    const last = ordered[ordered.length - 1];
    let bestIdx = 0;
    let bestCost = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const s = edgeScore(last, remaining[i], mode, tonnes, goal);
      if (s < bestCost) {
        bestCost = s;
        bestIdx = i;
      }
    }
    ordered.push(remaining.splice(bestIdx, 1)[0]);
  }
  return ordered;
}

function twoOptOpen(nodes, mode, tonnes, goal) {
  // Keep index 0 (origin) fixed; optimize stop order
  const best = nodes.slice();
  function totalScore(arr) {
    let sum = 0;
    for (let i = 0; i < arr.length - 1; i++) sum += edgeScore(arr[i], arr[i + 1], mode, tonnes, goal);
    return sum;
  }
  let bestScore = totalScore(best);
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 40) {
    improved = false;
    for (let i = 1; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const candidate = best.slice(0, i).concat(best.slice(i, j + 1).reverse(), best.slice(j + 1));
        const sc = totalScore(candidate);
        if (sc + 1e-6 < bestScore) {
          best.splice(0, best.length, ...candidate);
          bestScore = sc;
          improved = true;
        }
      }
    }
  }
  return best;
}

async function maybeLlmNote(summaryText) {
  const cfg = getConfig().ai;
  if (cfg.geminiKey) {
    try {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=' + encodeURIComponent(cfg.geminiKey);
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: 'Write a 2-sentence concise dispatch advisor recommendation based on: ' + summaryText }] }] })
      });
      if (r.ok) {
        const j = await r.json();
        const txt = j.candidates?.[0]?.content?.parts?.[0]?.text;
        if (txt) return { engine: 'haversine-2opt+gemini', note: txt.trim() };
      }
    } catch (_) {}
  }
  return {
    engine: 'haversine-2opt-local',
    note: summaryText
  };
}

function resolveStop(entry) {
  if (typeof entry === 'string') {
    const key = entry.trim().toLowerCase();
    return HUB_COORDS[key] || null;
  }
  if (entry && Number.isFinite(Number(entry.lat)) && Number.isFinite(Number(entry.lon))) {
    return { name: String(entry.name || 'Custom Stop'), lat: Number(entry.lat), lon: Number(entry.lon) };
  }
  return null;
}

async function optimizeRoute(input) {
  const mode = MODE_PARAMS[input.mode] ? input.mode : 'road';
  const tonnes = Math.max(0.5, Math.min(500, Number(input.weight_tonnes) || 12));
  const goal = ['balanced', 'fastest', 'cheapest', 'greenest'].includes(input.goal) ? input.goal : 'balanced';

  const origin = resolveStop(input.origin);
  if (!origin) throw new Error('Invalid origin hub or coordinates');
  const rawStops = Array.isArray(input.stops) ? input.stops : [];
  const stops = rawStops.map(resolveStop).filter(Boolean);
  if (stops.length < 1) throw new Error('Provide at least 1 destination stop');

  const baselineNodes = [origin].concat(stops);
  const nnNodes = nearestNeighborOrder(origin, stops, mode, tonnes, goal);
  const candA = twoOptOpen(nnNodes, mode, tonnes, goal);
  const candB = twoOptOpen(baselineNodes, mode, tonnes, goal);
  const scoreOf = (arr) => {
    let s = 0;
    for (let i = 0; i < arr.length - 1; i++) s += edgeScore(arr[i], arr[i + 1], mode, tonnes, goal);
    return s;
  };
  const optNodes = scoreOf(candA) <= scoreOf(candB) ? candA : candB;

  const baseline = routeTotals(baselineNodes, mode, tonnes);
  const optimized = routeTotals(optNodes, mode, tonnes);

  const bestAlt = ['rail', 'ocean', 'air', 'road'].map((m) => ({
    mode: m,
    ...routeTotals(optNodes, m, tonnes)
  }));

  const savedKm = Math.max(0, baseline.distance_km - optimized.distance_km);
  const savedPct = baseline.distance_km > 0 ? Math.round((savedKm / baseline.distance_km) * 1000) / 10 : 0;
  const savedHrs = Math.max(0, Math.round((baseline.hours - optimized.hours) * 10) / 10);
  const savedUsd = Math.max(0, baseline.estimated_cost - optimized.estimated_cost);
  const savedCo2 = Math.max(0, baseline.co2_kg - optimized.co2_kg);

  const rec = `Optimized ${mode.toUpperCase()} sequence (${optNodes.map((n) => n.name).join(' → ')}) saves ${savedKm.toLocaleString('en-US')} km (${savedPct}%), ${savedHrs} hrs, $${savedUsd.toLocaleString('en-US')}, and ${savedCo2.toLocaleString('en-US')} kg CO₂e versus the input order.`;
  const advisory = await maybeLlmNote(rec);

  return {
    mode,
    goal,
    weight_tonnes: tonnes,
    engine: advisory.engine,
    advisory: advisory.note,
    baseline_sequence: baselineNodes.map((n) => ({ name: n.name, lat: n.lat, lon: n.lon })),
    optimized_sequence: optNodes.map((n) => ({ name: n.name, lat: n.lat, lon: n.lon })),
    baseline,
    optimized,
    savings: {
      distance_km: savedKm,
      distance_pct: savedPct,
      hours: savedHrs,
      estimated_cost: savedUsd,
      co2_kg: savedCo2
    },
    mode_comparison: bestAlt
  };
}

module.exports = { HUB_COORDS, MODE_PARAMS, haversineKm, optimizeRoute };
