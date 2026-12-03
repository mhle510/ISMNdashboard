/* ISMN QC Review - expert review of in situ soil moisture.
 * Phase 1 (local): open index.html; annotations are kept in this browser and exported as decisions.csv.
 * Phase 2 (shared): served by server/app.py; annotations are stored on the server for every reviewer.
 * The same page runs in both: it asks the server (api/health) and falls back to local mode. */
'use strict';
const $ = id => document.getElementById(id);
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const DATA = window.STATIONS || {stations: []};
const STNS = DATA.stations;
const BYID = Object.fromEntries(STNS.map(s => [s.id, s]));
const DEFAULT_DEPTHS = [5, 10, 20, 50, 100];
const X_RANGE = ['2001-01-01', '2025-12-31'];
const SCALE = 10000;

// ---- day categories (written by build_json.py) ----
const CAT = {
  '1': {name: 'Range check', col: '#d62728', sym: 'circle'},
  '2': {name: 'Stuck sensor', col: '#ff7f0e', sym: 'circle'},
  '3': {name: 'No valid soil T', col: '#9467bd', sym: 'circle'},
  '6': {name: 'Period consistency', col: '#8c564b', sym: 'circle'},
  '7': {name: 'Statistical outlier', col: '#e377c2', sym: 'circle'},
  '8': {name: 'Expert review', col: '#e6a800', sym: 'x-thin-open'},
};
const DEPTH_COLORS = {5: '#2a78d6', 10: '#17becf', 15: '#2ca02c', 20: '#9467bd', 30: '#8c564b', 50: '#e8710a', 100: '#d62728'};

// ---- flags (design document, section 6.5) and pipeline decisions ----
const FLAGS = [
  ['Range / plausibility', [['out_of_range_low', 'Below plausible minimum'], ['out_of_range_high', 'Above plausible maximum']]],
  ['Dubious dynamics', [['spike', 'Isolated implausible jump, then return'], ['step_change', 'Abrupt level shift not explained by rain'],
    ['flatline', 'Stuck / constant value'], ['noise', 'Excessive high-frequency scatter'],
    ['implausible_dynamics', 'Rise / fall rate inconsistent with physics'], ['no_response_to_rain', 'Expected wetting after rain absent']]],
  ['Environmental state', [['frozen_soil', 'Frozen soil (not liquid water)'], ['snow_influence', 'Snow cover affects the reading'],
    ['saturation_ponding', 'Standing water / saturation artifact'], ['dryout_decoupling', 'Sensor-soil decoupling (air gap, cracks)']]],
  ['Instrument / station event', [['sensor_failure', 'Malfunctioning sensor'], ['sensor_change', 'Sensor replaced, discontinuity'],
    ['calibration_drift', 'Gradual baseline drift'], ['maintenance_disturbance', 'Site visit / disturbance']]],
  ['Completeness', [['missing_gap', 'Period of missing data']]],
  ['Verdict / meta', [['good_confirmed', 'Data valid over this period'], ['suspect_unknown_cause', 'Dubious, cause not identified'],
    ['other', 'Other (free text)']]],
];
const FLAG_NAME = Object.fromEntries(FLAGS.flatMap(([, l]) => l));
const ACTIONS = {
  DELETE: {fam: 'remove', depth: 'opt', dates: 'opt', hint: 'removes these days (blank depth = all depths)'},
  RESTORE: {fam: 'keep', depth: 'opt', dates: 'opt', hint: 'brings back days removed by the period / outlier tests'},
  SET_PERIOD: {fam: 'period', depth: 'no', dates: 'need', hint: 'replaces the selected period of the station'},
  ADD_DEPTH: {fam: 'keep', depth: 'need', dates: 'no', hint: 'keeps a depth the algorithm did not select (add RESTORE for its removed days)'},
  DROP_DEPTH: {fam: 'remove', depth: 'need', dates: 'no', hint: 'removes a depth'},
  EXCLUDE_STATION: {fam: 'remove', depth: 'no', dates: 'no', hint: 'removes the whole station'},
  ACCEPT: {fam: 'keep', depth: 'no', dates: 'no', hint: 'station checked, keep the algorithm result'},
  NOTE: {fam: 'note', depth: 'opt', dates: 'opt', hint: 'comment only, not written to decisions.csv'},
};
const FAM_COL = {remove: '#d62728', keep: '#2e7d32', period: '#6f42c1', note: '#7f7f7f'};
const ACTION_ORDER = ['EXCLUDE_STATION', 'SET_PERIOD', 'ADD_DEPTH', 'DROP_DEPTH', 'RESTORE', 'DELETE', 'ACCEPT'];
function defaultAction(flag) {
  if (flag === 'good_confirmed') return 'ACCEPT';
  if (flag === 'missing_gap' || flag === 'other') return 'NOTE';
  return 'DELETE';
}

// =====================================================================
// Annotation store: local (this browser) or shared (server API)
// =====================================================================
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } },
};
const Store = {
  mode: 'local', me: null, role: 'reviewer', token: null, cache: [],
  async init() {
    if (location.protocol !== 'file:') try {
      const r = await fetch('api/health', {cache: 'no-store'});
      if (r.ok && (await r.json()).ok) this.mode = 'shared';
    } catch (e) { /* file:// or no server -> local */ }
    if (this.mode === 'shared') {
      this.token = LS.get('ismnqc.token', null);
      if (!(await this.whoami())) await login();
      await this.reload();
    } else {
      this.me = LS.get('ismnqc.reviewer', null);
      if (!this.me) await login();
      this.cache = this.localAll();
    }
  },
  headers() { return {'Content-Type': 'application/json', Authorization: 'Bearer ' + (this.token || '')}; },
  async whoami() {
    if (!this.token) return false;
    const r = await fetch('api/me', {headers: this.headers()});
    if (!r.ok) return false;
    const u = await r.json(); this.me = u.name; this.role = u.role; return true;
  },
  localAll() {
    const mine = LS.get('ismnqc.annotations.v1', []);
    const hidden = new Set(LS.get('ismnqc.seed_removed', []));
    const seed = (window.SEED || []).filter(a => !hidden.has(a.id) && !mine.some(m => m.id === a.id));
    return seed.concat(mine);
  },
  async reload() {
    if (this.mode === 'shared') {
      const r = await fetch('api/annotations', {headers: this.headers()});
      this.cache = r.ok ? await r.json() : [];
    } else this.cache = this.localAll();
  },
  all() { return this.cache; },
  forStation(id) { return this.cache.filter(a => a.station_id === id); },
  canEdit(a) { return a.reviewer === this.me || this.role === 'admin'; },
  async save(a) {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    if (this.mode === 'shared') {
      const isNew = !a.id;
      const r = await fetch(isNew ? 'api/annotations' : 'api/annotations/' + encodeURIComponent(a.id),
        {method: isNew ? 'POST' : 'PATCH', headers: this.headers(), body: JSON.stringify(a)});
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
    } else {
      const mine = LS.get('ismnqc.annotations.v1', []);
      if (!a.id) { a.id = 'a-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); a.created_at = now; }
      a.updated_at = now; a.reviewer = a.reviewer || this.me;
      const i = mine.findIndex(m => m.id === a.id);
      if (i >= 0) mine[i] = a; else mine.push(a);
      LS.set('ismnqc.annotations.v1', mine);
    }
    await this.reload();
  },
  async remove(a) {
    if (this.mode === 'shared') {
      const r = await fetch('api/annotations/' + encodeURIComponent(a.id), {method: 'DELETE', headers: this.headers()});
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
    } else {
      LS.set('ismnqc.annotations.v1', LS.get('ismnqc.annotations.v1', []).filter(m => m.id !== a.id));
      if (String(a.id).startsWith('seed-')) LS.set('ismnqc.seed_removed', LS.get('ismnqc.seed_removed', []).concat([a.id]));
    }
    await this.reload();
  },
  async importRows(rows, source) {
    if (this.mode === 'shared') {
      const r = await fetch('api/import', {method: 'POST', headers: this.headers(), body: JSON.stringify({rows, source})});
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
      await this.reload(); return (await r.json()).added;
    }
    const mine = LS.get('ismnqc.annotations.v1', []);
    const key = a => [a.station_id, a.action, a.depth_cm, a.start, a.end, a.reviewer].join('|');
    const have = new Set(this.localAll().map(key));
    let added = 0;
    rows.forEach((a, i) => {
      if (have.has(key(a))) return;
      mine.push(Object.assign({id: 'i-' + Date.now().toString(36) + '-' + i, source}, a)); added++;
    });
    LS.set('ismnqc.annotations.v1', mine);
    await this.reload(); return added;
  },
};

async function login() {
  const dlg = $('dlg-login');
  const shared = Store.mode === 'shared';
  $('login-text').textContent = shared
    ? 'Shared server: enter the access token you received. Your annotations are stored on the server under your name.'
    : 'Local mode: annotations stay in this browser. Your name is written into decisions.csv as the reviewer.';
  $('login-token-row').hidden = !shared;
  $('login-name').parentElement.hidden = shared;
  return new Promise(resolve => {
    const done = async ev => {
      ev.preventDefault();
      if (shared) {
        Store.token = $('login-token').value.trim();
        if (await Store.whoami()) { LS.set('ismnqc.token', Store.token); dlg.close(); resolve(); }
        else $('login-msg').textContent = 'Token not accepted.';
      } else {
        const n = $('login-name').value.trim();
        if (!n) { $('login-msg').textContent = 'Please enter a name.'; return; }
        Store.me = n; LS.set('ismnqc.reviewer', n); dlg.close(); resolve();
      }
    };
    $('login-form').onsubmit = done;
    dlg.showModal();
  });
}

// =====================================================================
// Agreement rules
// =====================================================================
const famOf = a => (ACTIONS[a.action] || ACTIONS.NOTE).fam;
const spanOf = a => [a.start || '0000-01-01', a.end || a.start || '9999-12-31'];
function overlaps(a, b) {
  if (a.depth_cm != null && b.depth_cm != null && +a.depth_cm !== +b.depth_cm) return false;
  const [a0, a1] = spanOf(a), [b0, b1] = spanOf(b);
  return a0 <= b1 && b0 <= a1;
}
function conflict(a, b) {
  if (a.reviewer === b.reviewer || !overlaps(a, b)) return false;
  const fa = famOf(a), fb = famOf(b);
  if (fa === 'note' || fb === 'note') return false;
  if (fa === 'period' && fb === 'period') {                 // different periods (> 30 days apart)
    const d = (x, y) => Math.abs((new Date(x) - new Date(y)) / 864e5);
    return d(a.start, b.start) > 30 || d(a.end, b.end) > 30;
  }
  if (fa === 'period' || fb === 'period') return fa === 'remove' || fb === 'remove' ? (a.action === 'EXCLUDE_STATION' || b.action === 'EXCLUDE_STATION') : false;
  return fa !== fb;
}
function disagreeing(list) { return list.filter(a => list.some(b => conflict(a, b))); }
function majority(list) {
  const revs = new Set(list.filter(a => famOf(a) !== 'note').map(a => a.reviewer));
  return list.filter(a => {
    if (famOf(a) === 'note') return false;
    const agree = new Set(list.filter(b => famOf(b) === famOf(a) && overlaps(a, b)).map(b => b.reviewer));
    return agree.size > revs.size / 2;
  });
}
function stationState(id) {
  const l = Store.forStation(id);
  if (!l.length) return 'none';
  if (disagreeing(l).length) return 'dis';
  return l.some(a => a.reviewer === Store.me) ? 'mine' : 'others';
}

// =====================================================================
// Station data (one file per station, loaded on demand)
// =====================================================================
const cache = {};
window.__station = rec => { cache[rec.id] = rec; };
function loadStation(id) {
  if (cache[id]) return Promise.resolve(cache[id]);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'data/' + BYID[id].file;
    s.onload = () => cache[id] ? resolve(cache[id]) : reject(new Error('empty station file'));
    s.onerror = () => reject(new Error('could not load ' + s.src));
    document.head.appendChild(s);
  });
}
function decode(rec) {
  if (rec._dates) return;
  const t0 = new Date(rec.start + 'T00:00:00Z').getTime();
  rec._dates = Array.from({length: rec.n}, (_, i) => new Date(t0 + i * 864e5).toISOString().slice(0, 10));
  for (const d of rec.depths) {
    d._raw = d.raw.map(v => v === null ? null : v / SCALE);
    d._fin = d._raw.map((v, i) => d.cat[i] === '0' ? v : d.cat[i] === 'F' ? d.fill[i] / SCALE : null);
  }
}

// =====================================================================
// UI state
// =====================================================================
const UI = {
  sid: null, rec: null, depths: [], layout: 'sep', selMode: 'span', editing: null,
  net: '', query: '',
};

// ---- map and work queue ----
function stateColor(st) { return st === 'mine' ? '#2a78d6' : st === 'dis' ? '#e8710a' : st === 'others' ? '#6c9bd2' : '#9a9a94'; }
function shownStations() {
  const q = UI.query.toLowerCase();
  return STNS.filter(s => (!UI.net || s.net === UI.net) && (!q || s.id.toLowerCase().includes(q) || (s.name || '').toLowerCase().includes(q)));
}
function drawMap() {
  const sh = shownStations().filter(s => s.lat != null);
  const sel = BYID[UI.sid];
  const pts = {
    type: 'scattergeo', mode: 'markers', lat: sh.map(s => s.lat), lon: sh.map(s => s.lon),
    text: sh.map(s => `${s.id}<br>${s.depths.join(', ')} cm` + (s.kept ? '' : '<br>not in final product')),
    customdata: sh.map(s => s.id), hovertemplate: '%{text}<extra></extra>',
    marker: {size: 8, color: sh.map(s => stateColor(stationState(s.id))), line: {width: 0.5, color: css('--surface')},
             symbol: sh.map(s => s.kept ? 'circle' : 'circle-open')},
  };
  const ring = {type: 'scattergeo', mode: 'markers', hoverinfo: 'skip', lat: sel ? [sel.lat] : [], lon: sel ? [sel.lon] : [],
    marker: {size: 17, color: 'rgba(0,0,0,0)', line: {width: 2, color: css('--ink')}}};
  const layout = {
    margin: {l: 0, r: 0, t: 0, b: 0}, paper_bgcolor: css('--surface'), showlegend: false, dragmode: 'pan',
    geo: {scope: 'north america', resolution: 50, fitbounds: sh.length ? 'locations' : false,
          showland: true, landcolor: css('--land'), showcountries: true, countrycolor: css('--axis'),
          showsubunits: true, subunitcolor: css('--grid'), coastlinecolor: css('--axis'), bgcolor: css('--surface'), showframe: false},
  };
  Plotly.react('map', [pts, ring], layout, {displaylogo: false, responsive: true, scrollZoom: true});
}
function drawQueue() {
  const groups = {none: [], mine: [], dis: [], others: []};
  for (const s of shownStations()) groups[stationState(s.id)].push(s);
  const chip = s => {
    const n = Store.forStation(s.id).length;
    return `<span class="chip${s.id === UI.sid ? ' sel' : ''}" data-id="${s.id}">${s.id}${n ? `<span class="n">${n}</span>` : ''}</span>`;
  };
  const sect = (title, l) => `<div class="qhead">${title} (${l.length})</div><div class="chips">${l.map(chip).join('') || '<span class="hint">none</span>'}</div>`;
  $('queue').innerHTML = sect('Disagreeing annotations', groups.dis) + sect('Annotated by you', groups.mine)
    + sect('Annotated by others only', groups.others) + sect('No annotation', groups.none);
  $('queue').querySelectorAll('.chip').forEach(c => c.onclick = () => selectStation(c.dataset.id));
}
function refreshLeft() { drawMap(); drawQueue(); }

// ---- station ----
async function selectStation(id) {
  UI.sid = id; UI.editing = null;
  try { UI.rec = await loadStation(id); } catch (e) { $('ts').innerHTML = `<div class="empty">${e.message}</div>`; return; }
  decode(UI.rec);
  const avail = UI.rec.depths.map(d => d.cm);
  const def = avail.filter(d => DEFAULT_DEPTHS.includes(d));
  UI.depths = def.length ? def : avail.slice(0, 5);
  try { history.replaceState(null, '', '#' + encodeURIComponent(id)); } catch (e) { /* file:// */ }
  renderStation(); refreshLeft();
}
function renderStation(resetRange = true) {
  const r = UI.rec, s = BYID[r.id];
  $('st-title').textContent = `${r.id} · ${r.net} · ${r.lat != null ? r.lat.toFixed(2) : '?'}, ${r.lon != null ? r.lon.toFixed(2) : '?'}`;
  const a = r.algo, f = r.final;
  $('st-meta').innerHTML = [
    a ? `Algorithm: ${a.status}${a.from ? ` ${a.from} to ${a.to}` : ''}${a.depths.length ? ` · ${a.depths.join(', ')} cm` : ''}${a.reason ? ` · ${a.reason}` : ''}` : 'Algorithm: no result',
    f ? `Final product: ${f.from} to ${f.to} · ${f.depths.join(', ')} cm${f.actions ? ` · review: ${f.actions}` : ''}` : (s.kept ? '' : 'Not in the final product'),
  ].filter(Boolean).join('<br>');
  $('controls').hidden = false; $('ann-box').hidden = false; $('sel-hint').hidden = false;
  $('depths').innerHTML = '<span class="small muted" style="margin-right:8px">Depths</span>' + r.depths.map(d => {
    const n = Store.forStation(r.id).filter(x => +x.depth_cm === d.cm).length;
    return `<label><input type="checkbox" value="${d.cm}"${UI.depths.includes(d.cm) ? ' checked' : ''}> ${d.cm} cm <span class="hint">· ${n} annotation${n === 1 ? '' : 's'}</span></label>`;
  }).join('');
  $('depths').querySelectorAll('input').forEach(i => i.onchange = () => {
    UI.depths = [...$('depths').querySelectorAll('input:checked')].map(x => +x.value); drawChart();
  });
  $('f-depth').innerHTML = '<option value="">All depths (station)</option>' + r.depths.map(d => `<option value="${d.cm}">${d.cm} cm</option>`).join('');
  if (UI.depths.length === 1) $('f-depth').value = UI.depths[0];
  drawEvidence(); drawChart(resetRange); drawTable(); checkForm();
}
function drawEvidence() {
  const r = UI.rec;
  const tag = (txt, col) => `<span class="tag" style="background:${col}">${txt}</span>`;
  const tcol = {useful: '#2e7d32', doubtful: '#c98a00', suspect: '#c0392b'};
  const ccol = {passed: '#2e7d32', flagged: '#c0392b', not_evaluable: '#8a8a84'};
  $('evidence').innerHTML = '<b>Algorithm evidence</b> · ' + r.depths.filter(d => UI.depths.includes(d.cm)).map(d => {
    const t = d.trend ? tag('trend ' + d.trend.class + (d.trend.change ? ' ' + d.trend.change : ''), tcol[d.trend.class] || '#8a8a84') : '';
    const c = d.coupling ? tag('coupling ' + d.coupling.status.replace('_', ' ') + (d.coupling.reference ? ' (ref)' : ''), ccol[d.coupling.status] || '#8a8a84')
      + (d.coupling.failed.length ? ` <span class="small">failed: ${d.coupling.failed.join(', ')}</span>` : '')
      + (d.coupling.na.length ? ` <span class="small">not computable: ${d.coupling.na.join(', ')}</span>` : '') : '';
    const b = d.breaks.length ? ` <span class="small">sensor change: ${d.breaks.map(x => x.date).join(', ')}</span>` : '';
    return `<span style="white-space:nowrap"><b>${d.cm} cm</b> ${t} ${c}${b}</span>`;
  }).join(' &nbsp;·&nbsp; ');
}

// ---- chart ----
function visibleAnnotations() {
  if (!$('show-ann').checked) return [];
  let l = Store.forStation(UI.sid);
  if ($('only-dis').checked) l = disagreeing(l);
  if ($('only-major').checked) l = majority(l);
  return l;
}
function drawChart(resetRange) {
  const r = UI.rec;
  const ds = r.depths.filter(d => UI.depths.includes(d.cm));
  if (!ds.length) { Plotly.purge('ts'); $('ts').innerHTML = '<div class="empty">Tick at least one depth.</div>'; return; }
  if ($('ts').querySelector('.empty')) $('ts').innerHTML = '';
  const X = r._dates, ovl = UI.layout === 'ovl';
  const np = ovl ? 1 : ds.length, gap = 0.045, h = (1 - gap * (np - 1)) / np;
  const yname = i => i === 0 ? 'y' : 'y' + (i + 1);
  const ref = i => (i === 0 ? 'y' : 'y' + (i + 1)) + ' domain';
  const showRaw = $('show-raw').checked, showAlgo = $('show-algo').checked, showFrz = $('show-frozen').checked;
  const traces = [], shapes = [], annos = [];
  const raw = css('--axis'), ink = css('--ink'), grid = css('--grid');
  const legendSeen = new Set();
  const lg = key => { const s = !legendSeen.has(key); legendSeen.add(key); return s; };
  // soil moisture is physical only in 0-1 m3/m3: each panel runs from 0 to just above its highest valid value
  const ok = v => v !== null && v >= 0 && v <= 1;
  const pmax = Array(np).fill(0);
  ds.forEach((d, k) => {
    const p = ovl ? 0 : k;
    for (const a of showRaw ? [d._fin, d._raw] : [d._fin]) for (const v of a) if (ok(v) && v > pmax[p]) pmax[p] = v;
  });
  const prange = pmax.map(m => [0, Math.min(1, Math.max(0.1, Math.ceil(m * 1.08 * 20) / 20))]);
  ds.forEach((d, k) => {
    const p = ovl ? 0 : k, ya = yname(p), col = ovl ? (DEPTH_COLORS[d.cm] || ink) : ink;
    if (showRaw) traces.push({type: 'scatter', mode: 'lines', x: X, y: d._raw.map(v => ok(v) ? v : null), yaxis: ya, name: ovl ? `Raw ${d.cm} cm` : 'Raw SM',
      legendgroup: 'raw', showlegend: lg('raw' + (ovl ? d.cm : '')), line: {color: raw, width: 0.8}, opacity: ovl ? 0.5 : 1,
      hovertemplate: `%{x}<br>raw %{y:.3f}<extra>${d.cm} cm</extra>`});
    traces.push({type: 'scatter', mode: 'lines', x: X, y: d._fin, yaxis: ya, name: ovl ? `Final ${d.cm} cm` : 'Final SM',
      legendgroup: 'fin' + (ovl ? d.cm : ''), showlegend: lg('fin' + (ovl ? d.cm : '')), line: {color: col, width: 1.2},
      hovertemplate: `%{x}<br>final %{y:.3f}<extra>${d.cm} cm</extra>`});
    if (showRaw) {
      for (const [c, m] of Object.entries(CAT)) {
        const xs = [], ys = [], real = [], [lo, hi] = prange[p];
        for (let i = 0; i < d.cat.length; i++) if (d.cat[i] === c && d._raw[i] !== null) {
          xs.push(X[i]); real.push(d._raw[i]); ys.push(Math.min(Math.max(d._raw[i], lo), hi));   // outside the axis: on its edge
        }
        if (xs.length) traces.push({type: 'scatter', mode: 'markers', x: xs, y: ys, customdata: real, cliponaxis: false, yaxis: ya, name: 'Removed: ' + m.name,
          legendgroup: 'c' + c, showlegend: lg('c' + c), marker: {color: m.col, size: m.sym === 'circle' ? 4 : 6, symbol: m.sym, line: {color: m.col, width: 1}},
          hovertemplate: `%{x}<br>%{customdata:.3f}<extra>${m.name} · ${d.cm} cm</extra>`});
      }
      const xs = [], ys = [];
      for (let i = 0; i < d.cat.length; i++) if (d.cat[i] === 'F') { xs.push(X[i]); ys.push(d._fin[i]); }
      if (xs.length) traces.push({type: 'scatter', mode: 'markers', x: xs, y: ys, yaxis: ya, name: 'Gap-filled', legendgroup: 'F', showlegend: lg('F'),
        marker: {color: '#17becf', size: 6, symbol: 'triangle-up'}, hovertemplate: `%{x}<br>filled %{y:.3f}<extra>${d.cm} cm</extra>`});
    }
    if (showFrz && (!ovl || k === 0)) for (const [i0, i1] of d.frz)
      shapes.push({type: 'rect', xref: 'x', yref: ref(p), x0: X[i0], x1: X[Math.min(i1 + 1, X.length - 1)], y0: 0, y1: 1,
        fillcolor: 'rgba(31,119,180,0.16)', line: {width: 0}, layer: 'below'});
    if (showAlgo) for (const b of d.breaks)
      shapes.push({type: 'line', xref: 'x', yref: ref(p), x0: b.date, x1: b.date, y0: 0, y1: 1, line: {color: '#e8710a', width: 1.4, dash: 'dash'}});
    if (!ovl || k === 0) {
      const t = d.coupling ? ` · coupling ${d.coupling.status.replace('_', ' ')}` : '';
      const tr = d.trend ? ` · trend ${d.trend.class}` : '';
      annos.push({text: ovl ? ds.map(x => `<span style="color:${DEPTH_COLORS[x.cm]}">${x.cm} cm</span>`).join('  ') : `<b>${d.cm} cm</b>${tr}${t}`,
        xref: 'paper', yref: ref(p), x: 0, y: 1, xanchor: 'left', yanchor: 'bottom', showarrow: false, font: {size: 12, color: ink}});
    }
  });
  // algorithm period (all panels) and final period
  for (let p = 0; p < np; p++) {
    if (showAlgo && r.algo && r.algo.from) shapes.push({type: 'rect', xref: 'x', yref: ref(p), x0: r.algo.from, x1: r.algo.to, y0: 0, y1: 1,
      fillcolor: 'rgba(201,138,0,0.07)', line: {color: 'rgba(201,138,0,0.55)', width: 1}, layer: 'below'});
    if (showAlgo && r.final && r.final.from) for (const xx of [r.final.from, r.final.to])
      shapes.push({type: 'line', xref: 'x', yref: ref(p), x0: xx, x1: xx, y0: 0, y1: 1, line: {color: '#2e7d32', width: 1.6, dash: 'dot'}});
  }
  // previous annotations
  const panelOf = cm => ovl ? 0 : ds.findIndex(d => d.cm === +cm);
  const stack = {};
  for (const a of visibleAnnotations()) {
    const col = FAM_COL[famOf(a)];
    const x0 = a.start || X[0], x1 = a.end || a.start || X[X.length - 1];
    const panels = a.depth_cm == null ? [...Array(np).keys()] : [panelOf(a.depth_cm)].filter(p => p >= 0);
    for (const p of panels) {
      if (a.start) shapes.push({type: 'rect', xref: 'x', yref: ref(p), x0, x1: x1 === x0 ? addDays(x0, 1) : x1, y0: 0.0, y1: 1,
        fillcolor: col, opacity: famOf(a) === 'period' ? 0.06 : 0.14, line: {color: col, width: 1}, layer: 'above'});
      annos.push({text: `${a.reviewer}: ${a.action}${a.flag ? ' · ' + (a.flag === 'other' ? a.flag_other || 'other' : a.flag) : ''}`,
        xref: a.start ? 'x' : 'paper', yref: ref(p), x: a.start ? x0 : 0.995, y: a.start ? 0.98 : 0.98 - 0.09 * (stack[p] = (stack[p] || 0) + 1) + 0.09, xanchor: a.start ? 'left' : 'right', yanchor: 'top', showarrow: false,
        font: {size: 10.5, color: col}, bgcolor: css('--surface'), opacity: 0.9});
    }
  }
  // current selection
  const fs = $('f-start').value, fe = UI.selMode === 'point' ? fs : $('f-end').value;
  if (fs && fe) {
    const dep = $('f-depth').value;
    const panels = dep === '' ? [...Array(np).keys()] : [panelOf(dep)].filter(p => p >= 0);
    for (const p of panels) shapes.push({type: 'rect', xref: 'x', yref: ref(p), x0: fs, x1: fe === fs ? addDays(fs, 1) : fe, y0: 0, y1: 1,
      fillcolor: 'rgba(42,120,214,0.20)', line: {color: '#2a78d6', width: 1.5}});
  }
  // a line at every 1 January
  for (let y = 2001; y <= 2026; y++) shapes.push({type: 'line', xref: 'x', yref: 'paper', x0: `${y}-01-01`, x1: `${y}-01-01`, y0: 0, y1: 1,
    line: {color: grid, width: 1}, layer: 'below'});
  const layout = {
    height: Math.max(360, 70 + np * (ovl ? 420 : 190)),
    margin: {l: 58, r: 16, t: 28, b: 40}, paper_bgcolor: css('--surface'), plot_bgcolor: css('--surface'),
    font: {color: ink, size: 12}, hovermode: 'closest', shapes, annotations: annos,
    dragmode: UI.selMode === 'span' ? 'select' : 'zoom', selectdirection: 'h',
    legend: {orientation: 'h', x: 0, y: -0.06, yanchor: 'top', font: {size: 11}},
    xaxis: {type: 'date', anchor: yname(np - 1), range: X_RANGE, showgrid: false, linecolor: raw, tickfont: {size: 11}},
  };
  for (let p = 0; p < np; p++) {
    const top = 1 - p * (h + gap);
    layout['yaxis' + (p === 0 ? '' : p + 1)] = {domain: [top - h, top], title: {text: 'm³/m³', font: {size: 11}},
      gridcolor: grid, zeroline: false, linecolor: raw, tickfont: {size: 11}, range: prange[p], fixedrange: true};
  }
  // the time zoom is kept by plotly while you work (uirevision); Reset axes and double-click go back to 2001-2025
  layout.uirevision = resetRange ? 'r' + Date.now() : (($('ts')._fullLayout || {}).uirevision || 'keep');
  layout.legend.y = -40 / layout.height;
  Plotly.react('ts', traces, layout, {displaylogo: false, responsive: true, doubleClick: 'reset', modeBarButtonsToRemove: ['lasso2d', 'autoScale2d']});
  bindChart();
}
function addDays(d, n) { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }
const day = x => String(x).slice(0, 10);
let bound = false;
function bindChart() {
  if (bound) return;
  const el = $('ts'); bound = true;
  el.on('plotly_relayout', ev => {                     // span mode: box selection (kept in layout.selections)
    if (UI.selMode !== 'span' || !ev || !ev.selections || !ev.selections.length) return;
    const s = ev.selections[ev.selections.length - 1];
    let a = day(s.x0), b = day(s.x1); if (a > b) [a, b] = [b, a];
    $('f-start').value = a; $('f-end').value = b;
    setTimeout(() => { Plotly.relayout(el, {selections: []}); drawChart(); checkForm(); }, 0);
  });
  el.on('plotly_click', ev => {                        // point mode: one day
    if (UI.selMode !== 'point' || !ev || !ev.points || !ev.points.length) return;
    $('f-start').value = day(ev.points[0].x); drawChart(); checkForm();
  });
}

// ---- annotation form ----
function fillFormLists() {
  $('f-flag').innerHTML = FLAGS.map(([g, l]) => `<optgroup label="${g}">` + l.map(([k, t]) => `<option value="${k}">${t} (${k})</option>`).join('') + '</optgroup>').join('');
  $('f-action').innerHTML = Object.keys(ACTIONS).map(k => `<option value="${k}">${k}</option>`).join('');
  $('f-flag').value = 'spike'; $('f-action').value = defaultAction('spike');
}
function readForm() {
  const conf = document.querySelector('input[name=conf]:checked');
  const act = $('f-action').value, A = ACTIONS[act];
  const dep = $('f-depth').value;
  let start = $('f-start').value || null, end = UI.selMode === 'point' ? start : ($('f-end').value || null);
  if (A.dates === 'no') { start = null; end = null; }
  return {
    station_id: UI.sid, depth_cm: A.depth === 'no' || dep === '' ? null : +dep, start, end, action: act,
    flag: $('f-flag').value, flag_other: $('f-flag').value === 'other' ? $('f-other').value.trim() : '',
    confidence: conf ? conf.value : '', note: $('f-note').value.trim(), reviewer: Store.me,
  };
}
function checkForm() {
  const a = readForm(), A = ACTIONS[a.action];
  let err = '';
  if (A.depth === 'need' && a.depth_cm == null) err = `${a.action} needs one depth (Apply to series).`;
  else if (A.dates === 'need' && !(a.start && a.end)) err = `${a.action} needs a start and an end date.`;
  else if (a.start && a.end && a.start > a.end) err = 'Start is after end.';
  else if (a.flag === 'other' && !a.flag_other) err = 'Type the other flag.';
  $('f-msg').className = 'msg err'; $('f-msg').textContent = err;
  $('f-action-hint').textContent = A.hint + (A.dates === 'no' ? ' (dates not used)' : '') + (A.depth === 'no' ? ' (depth not used)' : '');
  $('w-other').hidden = a.flag !== 'other';
  $('btn-save').disabled = !!err;
  $('btn-save').textContent = UI.editing ? 'Save changes' : 'Save annotation';
  return !err;
}
function clearForm() {
  UI.editing = null; $('f-start').value = ''; $('f-end').value = ''; $('f-note').value = ''; $('f-other').value = '';
  checkForm(); drawChart();
}
async function saveForm() {
  if (!checkForm()) return;
  const a = readForm();
  if (UI.editing) Object.assign(a, {id: UI.editing.id, created_at: UI.editing.created_at, reviewer: UI.editing.reviewer});
  try { await Store.save(a); } catch (e) { $('f-msg').className = 'msg err'; $('f-msg').textContent = 'Not saved: ' + e.message; return; }
  clearForm();
  renderStationKeep(); refreshLeft();
  $('f-msg').className = 'msg ok'; $('f-msg').textContent = 'Saved.';
}
function renderStationKeep() { renderStation(false); }
function editAnnotation(a) {
  UI.editing = a;
  $('f-depth').value = a.depth_cm == null ? '' : a.depth_cm;
  $('f-start').value = a.start || ''; $('f-end').value = a.end || '';
  $('f-flag').value = FLAG_NAME[a.flag] ? a.flag : 'other';
  $('f-other').value = a.flag_other || (FLAG_NAME[a.flag] ? '' : a.flag || '');
  $('f-action').value = a.action;
  const c = document.querySelector(`input[name=conf][value="${a.confidence || 'medium'}"]`); if (c) c.checked = true;
  $('f-note').value = a.note || '';
  setSelMode(a.start && a.start === a.end ? 'point' : 'span');
  checkForm(); drawChart();
  $('ann-box').scrollIntoView({behavior: 'smooth', block: 'start'});
}
function drawTable() {
  const l = Store.forStation(UI.sid).slice().sort((a, b) => (a.start || '').localeCompare(b.start || ''));
  const dis = new Set(disagreeing(l).map(a => a.id));
  if (!l.length) { $('ann-table').innerHTML = '<p class="hint">No annotation yet.</p>'; return; }
  $('ann-table').innerHTML = '<table><tr><th>Reviewer</th><th>Depth</th><th>From</th><th>To</th><th>Decision</th><th>Flag</th><th>Confidence</th><th>Note</th><th></th></tr>'
    + l.map(a => `<tr${dis.has(a.id) ? ' style="background:rgba(232,113,10,.08)"' : ''}>
      <td>${esc(a.reviewer)}${a.source ? `<br><span class="hint">${esc(a.source)}</span>` : ''}</td>
      <td>${a.depth_cm == null ? 'all' : a.depth_cm + ' cm'}</td><td>${a.start || '–'}</td><td>${a.end || '–'}</td>
      <td><span class="tag" style="background:${FAM_COL[famOf(a)]}">${a.action}</span>${dis.has(a.id) ? '<br><span class="small" style="color:#e8710a">disagreement</span>' : ''}</td>
      <td>${esc(a.flag === 'other' ? a.flag_other || 'other' : a.flag || '')}</td><td>${esc(a.confidence || '')}</td><td>${esc(a.note || '')}</td>
      <td style="white-space:nowrap">${Store.canEdit(a) ? `<button data-e="${esc(a.id)}">Edit</button> <button class="danger" data-d="${esc(a.id)}">Delete</button>` : ''}</td></tr>`).join('')
    + '</table>';
  $('ann-table').querySelectorAll('[data-e]').forEach(b => b.onclick = () => editAnnotation(l.find(a => a.id === b.dataset.e)));
  $('ann-table').querySelectorAll('[data-d]').forEach(b => b.onclick = async () => {
    const a = l.find(x => x.id === b.dataset.d);
    try { await Store.remove(a); } catch (e) { alertMsg('Not deleted: ' + e.message); return; }
    renderStationKeep(); refreshLeft();
  });
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c])); }
function alertMsg(t) { $('f-msg').className = 'msg err'; $('f-msg').textContent = t; }
function setSelMode(m) {
  UI.selMode = m;
  $('mode-seg').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === m));
  $('w-end').hidden = m === 'point';
  $('l-start').textContent = m === 'point' ? 'Date' : 'Start date';
}

// =====================================================================
// decisions.csv  (station_id, action, depth_cm, from, to, comment, reviewer, date_reviewed)
// =====================================================================
const DEC_COLS = ['station_id', 'action', 'depth_cm', 'from', 'to', 'comment', 'reviewer', 'date_reviewed'];
function toDecisions(list) {
  const q = v => { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const rows = list.filter(a => a.action !== 'NOTE' && ACTION_ORDER.includes(a.action)).slice().sort((a, b) =>
    a.station_id.localeCompare(b.station_id) || ACTION_ORDER.indexOf(a.action) - ACTION_ORDER.indexOf(b.action) || (a.start || '').localeCompare(b.start || ''));
  const out = [DEC_COLS.join(',')];
  for (const a of rows) {
    const A = ACTIONS[a.action];
    const flag = a.flag === 'other' ? a.flag_other || 'other' : a.flag;
    const comment = [flag, a.confidence && 'confidence ' + a.confidence, a.note].filter(Boolean).join('; ');
    out.push([a.station_id, a.action, A.depth === 'no' ? '' : (a.depth_cm == null ? '' : a.depth_cm),
      A.dates === 'no' ? '' : a.start || '', A.dates === 'no' ? '' : a.end || '', comment, a.reviewer,
      (a.updated_at || a.created_at || '').slice(0, 10)].map(q).join(','));
  }
  return out.join('\n') + '\n';
}
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  const h = rows.shift().map(x => x.trim());
  return rows.filter(r => r.some(x => x.trim())).map(r => Object.fromEntries(h.map((k, i) => [k, (r[i] || '').trim()])));
}
function fromDecisions(rows, fallbackReviewer) {
  return rows.filter(r => r.station_id && r.action && (ACTIONS[r.action.toUpperCase()])).map(r => {
    const act = r.action.toUpperCase();
    return {station_id: r.station_id, action: act, depth_cm: r.depth_cm ? +r.depth_cm : null,
      start: r.from || null, end: r.to || null, flag: act === 'ACCEPT' ? 'good_confirmed' : '', confidence: '',
      note: r.comment || '', reviewer: r.reviewer || fallbackReviewer, created_at: r.date_reviewed || ''};
  });
}
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], {type: 'text/csv'})); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

// =====================================================================
// wiring
// =====================================================================
function setTheme(t) {
  document.documentElement.dataset.theme = t; LS.set('ismnqc.theme', t);
  if (UI.rec) drawChart(); refreshLeft();
}
async function start() {
  setTheme(LS.get('ismnqc.theme', window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  const nets = [...new Set(STNS.map(s => s.net))].sort();
  $('net-filter').innerHTML += nets.map(n => `<option>${n}</option>`).join('');
  $('hdr-sub').textContent = `${STNS.length} stations · data built ${DATA.built || '?'}`;
  fillFormLists();
  await Store.init();
  $('mode-badge').textContent = Store.mode === 'shared' ? 'Shared server' : 'Local (this browser only)';
  $('mode-badge').className = 'badge ' + Store.mode;
  $('who').innerHTML = `<span class="small muted">Reviewer:</span> <b>${esc(Store.me)}</b>${Store.role === 'admin' ? ' <span class="badge">admin</span>' : ''}`
    + (Store.mode === 'local' ? ' <button id="btn-who" class="small">Change</button>' : ' <button id="btn-out" class="small">Sign out</button>');
  if ($('btn-who')) $('btn-who').onclick = async () => { await login(); location.reload(); };
  if ($('btn-out')) $('btn-out').onclick = () => { LS.set('ismnqc.token', null); location.reload(); };
  $('search').oninput = e => { UI.query = e.target.value; refreshLeft(); };
  $('search').onkeydown = e => { if (e.key === 'Enter') { const s = shownStations(); if (s.length) selectStation(s[0].id); } };
  $('net-filter').onchange = e => { UI.net = e.target.value; refreshLeft(); };
  $('layout-seg').querySelectorAll('button').forEach(b => b.onclick = () => {
    UI.layout = b.dataset.v; $('layout-seg').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); drawChart();
  });
  $('mode-seg').querySelectorAll('button').forEach(b => b.onclick = () => { setSelMode(b.dataset.v); drawChart(); checkForm(); });
  ['show-raw', 'show-algo', 'show-frozen', 'show-ann', 'only-major', 'only-dis'].forEach(id => $(id).onchange = () => drawChart());
  ['f-start', 'f-end', 'f-depth'].forEach(id => $(id).onchange = () => { drawChart(); checkForm(); });
  $('f-flag').onchange = () => { if (!UI.editing) $('f-action').value = defaultAction($('f-flag').value); checkForm(); };
  ['f-action', 'f-other'].forEach(id => $(id).oninput = $(id).onchange = () => checkForm());
  document.querySelectorAll('input[name=conf]').forEach(r => r.onchange = checkForm);
  $('btn-save').onclick = saveForm; $('btn-clear').onclick = clearForm;
  $('btn-theme').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  $('btn-export').onclick = () => download(`decisions_${new Date().toISOString().slice(0, 10)}.csv`, toDecisions(Store.all()));
  $('btn-import').onclick = () => $('file-import').click();
  $('file-import').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const n = await Store.importRows(fromDecisions(parseCSV(await f.text()), f.name.replace(/\.csv$/, '')), 'import: ' + f.name);
      $('hdr-sub').textContent = `${STNS.length} stations · imported ${n} new rows from ${f.name}`;
    } catch (err) { $('hdr-sub').textContent = 'Import failed: ' + err.message; }
    e.target.value = ''; refreshLeft(); if (UI.rec) renderStationKeep();
  };
  drawMap();
  document.getElementById('map').on('plotly_click', ev => { const id = ev.points && ev.points[0] && ev.points[0].customdata; if (id) selectStation(id); });
  drawQueue();
  const h = decodeURIComponent(location.hash.slice(1));
  if (h && BYID[h]) selectStation(h);
}
start();
