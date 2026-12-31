/* global document, window, setInterval, clearInterval, URLSearchParams, Node */
/*
  NZXT "Lumen" Kraken Z3 web integration.
  Based on @najibra's Lumen (https://najibra.github.io/nzxtv2/lumen/).

  Inside NZXT CAM the page loads with ?kraken=1 and CAM calls
  window.nzxt.v1.onMonitoringDataUpdate; in a normal browser a configuration
  card is shown and the dashboard runs on simulated data.

  Rendering is strictly event-driven (no continuous requestAnimationFrame loop)
  and throttled to at most 1 Hz, only mutating the DOM when a displayed value
  or ring percentage actually changes. This minimizes USB 2.0 frame streaming
  to the Kraken Z3 LCD controller for long-term stability.
*/

(() => {
  const $ = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const cToF = (c) => (c * 9) / 5 + 32;

  const CX = 320, CY = 320, R = 300;
  const MIN_UPDATE_MS = 1000;

  /* ---------- diffed DOM updates (zero idle repaints) ---------- */

  const lastText = {};
  let lastRingPct = null;
  let lastUpdateMs = 0;

  function setValue(id, value) {
    if (typeof value !== 'number' || !isFinite(value)) return;
    const text = `${Math.round(value)}`;
    if (lastText[id] === text) return;
    lastText[id] = text;

    const el = $(id);
    if (!el) return;
    if (el.firstChild && el.firstChild.nodeType === Node.TEXT_NODE) {
      el.firstChild.nodeValue = text;
    } else {
      el.insertBefore(document.createTextNode(text), el.firstChild);
    }
  }

  function setRing(cpuTempC) {
    if (typeof cpuTempC !== 'number' || !isFinite(cpuTempC)) return;
    const pct = Math.round(clamp(cpuTempC, 0, 100));
    if (lastRingPct === pct) return;
    lastRingPct = pct;

    const frac = pct / 100;
    $('load-arc').setAttribute('stroke-dasharray', `${pct} 100`);
    const ang = ((-90 + frac * 360) * Math.PI) / 180;
    $('load-dot').setAttribute('cx', (CX + R * Math.cos(ang)).toFixed(1));
    $('load-dot').setAttribute('cy', (CY + R * Math.sin(ang)).toFixed(1));
  }

  function update(v) {
    setValue('cpu-value', v.cpuTempF);
    setValue('liquid-value', v.liquidF);
    setValue('gpu-value', v.gpuTempF);
    setValue('ram-value', v.ramPct);
    setValue('power-value', v.power);
    setRing(v.cpuTempC);
  }

  /* ---------- monitoring data mapping ---------- */

  const normLoad = (l) => (typeof l === 'number' ? (l > 1 ? l / 100 : l) : 0);
  const num = (...c) => c.find((x) => typeof x === 'number' && isFinite(x));

  const discreteGpuMatchers = [
    /nvidia/i,
    /geforce/i,
    /\brtx\b/i,
    /\bgtx\b/i,
    /\bquadro\b/i,
    /\bradeon\s+rx\b/i,
    /\bradeon\s+pro\b/i,
    /\brx\s*\d/i,
    /\barc\b/i,
  ];
  const integratedGpuMatchers = [
    /integrated/i,
    /\bintel\b/i,
    /\buhd\b/i,
    /\biris\b/i,
    /\bxe\b/i,
    /\bvega\b/i,
    /\bradeon\(tm\)\s+graphics\b/i,
    /\bradeon\s+graphics\b/i,
    /microsoft basic display/i,
    /virtual display/i,
  ];

  function gpuName(gpu) {
    return String(gpu.name || gpu.model || gpu.deviceName || gpu.displayName || gpu.adapter || '');
  }

  function gpuScore(gpu) {
    const name = gpuName(gpu);
    const load = normLoad(num(gpu.load, gpu.usage, gpu.utilization, gpu.loadPercent, 0)) * 100;
    const temperature = num(gpu.temperature, gpu.temp, 0) || 0;
    const power = num(gpu.power, gpu.powerDraw, gpu.watts, 0) || 0;
    let score = 0;

    if (discreteGpuMatchers.some((matcher) => matcher.test(name))) score += 1000;
    if (integratedGpuMatchers.some((matcher) => matcher.test(name))) score -= 1000;
    if (temperature > 0) score += 80;
    if (power > 0) score += 80 + Math.min(power, 350);
    if (load > 0) score += Math.min(load, 100);

    return score;
  }

  function pickGpu(gpus) {
    if (!Array.isArray(gpus) || gpus.length === 0) return {};
    const scored = [...gpus].sort((a, b) => gpuScore(b) - gpuScore(a));
    return scored[0] || {};
  }

  function mapMonitoring(data) {
    const cpu = (data.cpus && data.cpus[0]) || {};
    const gpu = pickGpu(data.gpus);
    const kraken = data.kraken || {};
    const ram = data.ram || {};

    const cpuTempC = num(cpu.temperature);
    const gpuTempC = num(gpu.temperature);
    const liquidC = num(kraken.liquidTemperature, kraken.temperature);

    const cpuTempF = cpuTempC !== undefined ? cToF(cpuTempC) : null;
    const gpuTempF = gpuTempC !== undefined ? cToF(gpuTempC) : null;
    const liquidF = liquidC !== undefined ? cToF(liquidC) : null;

    let ramPct = 0;
    if (typeof ram.totalSize === 'number' && ram.totalSize > 0 && typeof ram.inUse === 'number') {
      ramPct = (ram.inUse / ram.totalSize) * 100;
    }

    const power = num(cpu.power, undefined) !== undefined || num(gpu.power, undefined) !== undefined
      ? (num(cpu.power, 0) + num(gpu.power, 0))
      : 40 + normLoad(cpu.load) * 140 + normLoad(gpu.load) * 280;

    return { liquidF, cpuTempC, cpuTempF, gpuTempF, ramPct: clamp(ramPct, 0, 100), power };
  }

  /* ---------- bootstrap ---------- */

  const params = new URLSearchParams(window.location.search);
  const isKraken = params.get('kraken') === '1';
  let gotRealData = false;

  window.nzxt = {
    v1: {
      ...(window.nzxt && window.nzxt.v1),
      onMonitoringDataUpdate: (data) => {
        gotRealData = true;
        const now = Date.now();
        if (lastUpdateMs !== 0 && now - lastUpdateMs < MIN_UPDATE_MS) return;
        lastUpdateMs = now;
        update(mapMonitoring(data));
      },
    },
  };

  if (isKraken) {
    document.body.classList.add('kraken');
  } else {
    const config = $('config');
    config.hidden = false;
    const input = $('share-url');
    const url = window.location.origin + window.location.pathname;
    input.value = `nzxt-cam://action/load-web-integration?url=${encodeURIComponent(url)}`;
    input.addEventListener('click', () => input.select());
  }

  // simulated telemetry until the first real CAM update
  let t = 0;
  const demo = setInterval(() => {
    if (gotRealData) { clearInterval(demo); return; }
    t += 1;
    update(mapMonitoring({
      cpus: [{ temperature: 48 + 9 * Math.sin(t / 6), load: 0.35 + 0.25 * Math.sin(t / 4) }],
      gpus: [{ temperature: 42 + 6 * Math.cos(t / 7), load: 0.3 + 0.25 * Math.cos(t / 5) }],
      ram: { totalSize: 32768, inUse: 32768 * (0.2 + 0.06 * Math.sin(t / 8)) },
      kraken: { liquidTemperature: 31 + 2 * Math.sin(t / 9) },
    }));
  }, 1200);
})();
