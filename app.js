/* CIRCE real-time page: reads data/index.json and data/<storm>/<time>.json (written by
   `python -m circe export-web`) and draws the summary, map, intensity, ensemble and table views.
   Values in the files are in knots; the page converts them to the units the reader picks. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Okabe-Ito colors (distinguishable with common color-vision deficiencies)
  const AID_COLORS = ['#E69F00', '#56B4E9', '#009E73', '#0072B2', '#D55E00', '#CC79A7', '#999999', '#8C6D31'];
  const P34_LEVELS = [5, 10, 20, 30, 40, 50, 60, 70, 80, 90];
  const P34_COLORS = ['#ffffcc', '#ffeda0', '#fed976', '#feb24c', '#fd8d3c', '#fc4e2a', '#e31a1c', '#bd0026',
                      '#800026', '#4d0019'];
  const UNITS = {
    kt: { f: 1, name: 'kt', long: 'knots' },
    mph: { f: 1.15078, name: 'mph', long: 'mph' },
    kmh: { f: 1.852, name: 'km/h', long: 'km/h' },
  };
  const MULTI = 'Multi-model';
  const ACTIVE_HOURS = 12;          // a storm with a forecast this recent counts as active
  const BASIN_GROUP = { AL: 'Atlantic', EP: 'Eastern/Central Pacific', CP: 'Eastern/Central Pacific',
    WP: 'Western Pacific', IO: 'North Indian Ocean', SH: 'Southern Hemisphere' };
  const OVERVIEW = [[0, -180], [50, -10]];   // Atlantic and eastern/central Pacific
  const ENS_NAMES = { EPS: 'European (ECMWF)', GEFS: 'U.S. (GEFS)' };
  let ensPicked = null;             // the ensemble the reader chose; until then the multi-model ensemble

  // Category scales (thresholds in kt, highest first): [kt, long name, short name]
  const SAFFIR = [[137, 'Category 5 hurricane', 'Cat 5'], [113, 'Category 4 hurricane', 'Cat 4'],
    [96, 'Category 3 hurricane', 'Cat 3'], [83, 'Category 2 hurricane', 'Cat 2'], [64, 'Category 1 hurricane', 'Cat 1'],
    [34, 'tropical storm', 'TS'], [0, 'tropical depression', 'TD']];
  const SCALES = {
    WP: [[130, 'super typhoon', 'STY'], [64, 'typhoon', 'TY'], [34, 'tropical storm', 'TS'], [0, 'tropical depression', 'TD']],
    SH: [[64, 'hurricane-strength cyclone', 'HU'], [34, 'tropical storm', 'TS'], [0, 'tropical depression', 'TD']],
    IO: [[64, 'hurricane-strength cyclone', 'HU'], [34, 'tropical storm', 'TS'], [0, 'tropical depression', 'TD']],
  };
  const scale = (basin) => SCALES[basin] || SAFFIR;

  let index = null;
  let doc = null;
  let map = null;
  const layers = {};
  let tiles = null;
  let p34Renderer = null;
  let cellIndex = new Map();
  let pointTip = null;

  // ---------------------------------------------------------------------------------- helpers
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const toDate = (t) => new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10)));
  const fmtDate = (d, year) => `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` +
    `${year ? ' ' + d.getUTCFullYear() : ''}, ${String(d.getUTCHours()).padStart(2, '0')}:00 UTC`;
  const fmtShort = (d) => `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ` +
    `${String(d.getUTCHours()).padStart(2, '0')}Z`;
  const fmtTime = (t) => fmtDate(toDate(t), true);
  const validDate = (t, h) => new Date(toDate(t).getTime() + h * 3600e3);
  const label = (s) => (s.name ? `${s.name} (${s.storm.toUpperCase()})` : s.storm.toUpperCase());
  const stormName = (s) => s.name || s.storm.toUpperCase();
  const ok = (v) => v !== null && v !== undefined && Number.isFinite(v);
  const pts = (lat, lon) => lat.map((y, i) => [y, lon[i]]).filter((p) => ok(p[0]) && ok(p[1]));
  const p34Color = (p) => {
    let c = null;
    P34_LEVELS.forEach((l, i) => { if (p >= l) c = P34_COLORS[i]; });
    return c;
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // units: values in the files are kt
  let unit = 'mph';
  const U = () => UNITS[unit];
  const cv = (v) => (ok(v) ? v * U().f : null);
  const cva = (a) => a.map(cv);
  const w = (v) => (ok(v) ? `${Math.round(cv(v))}` : '–');           // number in the chosen unit
  const wu = (v) => (ok(v) ? `${w(v)} ${U().name}` : '–');            // with the unit

  function category(v, basin) {
    if (!ok(v)) return null;
    const [, long, short] = scale(basin).find(([t]) => v >= t);
    let equiv = '';
    if (SCALES[basin] && v >= 64 && (basin === 'SH' || basin === 'IO')) {
      equiv = SAFFIR.find(([t]) => v >= t)[2];
    }
    return { long, short, equiv, level: SAFFIR.findIndex(([t]) => v >= t) };
  }
  const catText = (v, basin) => {
    const c = category(v, basin);
    return c ? `${c.long}${c.equiv ? ` (${c.equiv} equivalent)` : ''}` : '';
  };
  const article = (s) => (/^[aeiou8]/i.test(s) ? 'an' : 'a');
  const badge = (v, basin) => {
    const c = category(v, basin);
    return c ? `<span class="cat cat-${6 - c.level}">${esc(c.equiv ? `${c.short} · ${c.equiv}` : c.short)}</span>` : '';
  };

  async function getJSON(url) {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    return r.json();
  }

  // ---------------------------------------------------------------------------------- selection
  const isActive = (s) => Date.now() - toDate(s.latest).getTime() <= ACTIVE_HOURS * 3600e3;
  const activeStorms = () => index.storms.filter(isActive);

  function fillStorms() {
    // grouped by season and basin, newest first; active storms marked
    const groups = new Map();
    index.storms.forEach((s) => {
      const g = `${s.year || s.storm.slice(-4)} ${BASIN_GROUP[s.basin] || s.basin}`;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(s);
    });
    const head = activeStorms().length ? '' : '<option value="">No active storms: choose one</option>';
    $('storm').innerHTML = head + [...groups].map(([g, list]) => `<optgroup label="${esc(g)}">` +
      list.map((s) => `<option value="${esc(s.storm)}">${esc(label(s))}${isActive(s) ? ' (active)' : ''}</option>`)
        .join('') + '</optgroup>').join('');
  }

  function setQuietParts(quiet) {
    ['summary', 'past'].forEach((id) => { if (quiet) $(id).hidden = true; });
    if (!quiet) $('summary').hidden = false;
    document.querySelectorAll('.int-card, .ens-card, .table-card').forEach((e) => { e.hidden = quiet; });
    const none = !activeStorms().length;
    $('no-active').hidden = !none;
    $('no-active').classList.toggle('small', !quiet);
  }

  // No storm selected (and none active): an empty overview map with the "no active" label
  function showQuiet() {
    doc = null;
    $('storm').value = '';
    $('time').innerHTML = '';
    timesFor = null;
    fittedFor = null;
    $('time').disabled = true;
    $('prev').disabled = true;
    $('next').disabled = true;
    history.replaceState(null, '', location.pathname + location.search);
    document.title = 'CIRCE: hurricane intensity and wind guidance (experimental)';
    setQuietParts(true);
    Object.values(layers).forEach((g) => g.clearLayers());
    cellIndex = new Map();
    if (pointTip) map.closeTooltip(pointTip);
    $('point-info').innerHTML = '';
    map.invalidateSize();
    map.fitBounds(OVERVIEW, { animate: false });
    $('map').setAttribute('aria-label', 'Map of the Atlantic and eastern and central Pacific with no active tropical cyclones.');
    const last = index.storms[0];
    $('headline').innerHTML = `<p class="lead">There are <strong>no active tropical cyclones</strong> in the Atlantic or
      the eastern and central Pacific right now.</p>
      <p>CIRCE checks the National Hurricane Center&rsquo;s data every few hours. The most recent storm was
      ${esc(label(last))}, last forecast ${esc(fmtTime(last.latest))}. Choose any storm from the list above to look back
      at its forecasts and what really happened.</p>`;
    $('generated').textContent = `Data checked ${index.generated.replace('T', ' ').replace('Z', ' UTC')}.`;
  }

  function fillTimes(storm) {
    const s = index.storms.find((x) => x.storm === storm);
    $('time').innerHTML = s.times.slice().reverse().map((t) =>
      `<option value="${t}">${esc(fmtTime(t))}</option>`).join('');
  }

  function updateButtons() {
    const sel = $('time');
    $('next').disabled = sel.selectedIndex <= 0;
    $('prev').disabled = sel.selectedIndex >= sel.options.length - 1;
  }

  // Forecasts already fetched (promises, most recently used last) so stepping back and forth is instant
  const docCache = new Map();
  const DOC_CACHE_MAX = 60;
  function fetchDoc(storm, t) {
    const key = `${storm}/${t}`;
    let p = docCache.get(key);
    if (p) docCache.delete(key);
    else {
      p = getJSON(`data/${key}.json`);
      p.catch(() => docCache.delete(key));
    }
    docCache.set(key, p);
    if (docCache.size > DOC_CACHE_MAX) docCache.delete(docCache.keys().next().value);
    return p;
  }

  let fittedFor = null; // storm the map view was last fitted to
  let timesFor = null;  // storm whose times fill the time list
  let showSeq = 0;      // only the newest request draws, whatever order the files arrive in
  async function show(storm, time) {
    const seq = ++showSeq;
    if (!storm && !activeStorms().length) { showQuiet(); return; }
    const s = index.storms.find((x) => x.storm === storm) || activeStorms()[0] || index.storms[0];
    $('time').disabled = false;
    if ($('storm').value !== s.storm) $('storm').value = s.storm;
    if (timesFor !== s.storm || $('time').options.length !== s.times.length) { fillTimes(s.storm); timesFor = s.storm; }
    const t = s.times.includes(time) ? time : s.latest;
    $('time').value = t;
    updateButtons();
    history.replaceState(null, '', `#${s.storm}/${t}`);
    let next;
    try {
      next = await fetchDoc(s.storm, t);
    } catch (err) {
      if (seq === showSeq) $('headline').innerHTML = `<p class="empty">Could not load this forecast (${esc(err.message)}).</p>`;
      return;
    }
    if (seq !== showSeq) return;
    // draw once per frame: holding an arrow key skips the frames it outruns instead of queueing them
    requestAnimationFrame(() => {
      if (seq !== showSeq) return;
      doc = next;
      if (!localStorage.getItem('circe-units')) {
        unit = ['AL', 'EP', 'CP'].includes(doc.basin) ? 'mph' : 'kmh';
        $('units').value = unit;
      }
      document.title = `${stormName(doc)} · CIRCE experimental guidance`;
      setQuietParts(false);
      drawAll();
      prefetchAround(s, t);
    });
  }

  // fetch the neighbouring times in the background
  function prefetchAround(s, t) {
    const i = s.times.indexOf(t);
    [1, -1, 2, -2].forEach((d) => { const u = s.times[i + d]; if (u) fetchDoc(s.storm, u); });
  }

  // step through forecast times: +1 later, -1 earlier (the list runs newest first)
  function step(dir) {
    const sel = $('time');
    if (sel.disabled) return;
    const i = sel.selectedIndex - dir;
    if (i < 0 || i >= sel.options.length) return;
    sel.selectedIndex = i;
    show($('storm').value, sel.value);
  }

  function drawAll() {
    document.querySelectorAll('.u-ts').forEach((e) => { e.textContent = wu(34); });
    drawPast();
    drawHeadline();
    drawSummary();
    drawMap();
    drawIntensity();
    fillEnsembles();
    drawEnsemble();
    drawTable();
  }

  // ---------------------------------------------------------------------------------- text
  const consAt = (h) => {
    const c = doc.consensus;
    const i = doc.hours.indexOf(h);
    if (!c || i < 0) return {};
    return { v: c.ibus[i], lo: c.lo66 && c.lo66[i], hi: c.hi66 && c.hi66[i], lo90: c.lo90 && c.lo90[i],
      hi90: c.hi90 && c.hi90[i] };
  };

  function peakOf() {
    const c = doc.consensus;
    if (!c) return null;
    let best = null;
    c.ibus.forEach((v, i) => { if (ok(v) && (!best || v > best.v)) best = { v, h: doc.hours[i] }; });
    return best;
  }

  function drawPast() {
    const past = doc.verification && doc.verification.time.length;
    $('past').hidden = !past;
    if (past) {
      $('past').innerHTML = `<strong>This is a past forecast</strong> from ${esc(fmtTime(doc.time))}. ` +
        'The dashed observed track on the map and the &ldquo;What actually happened&rdquo; line on the charts show ' +
        'what the storm really did, so you can see how the forecast turned out.';
    }
  }

  function drawHeadline() {
    const name = stormName(doc);
    const v0 = doc.observed.vmax;
    const past = doc.verification && doc.verification.time.length;
    const now = past ? `At ${fmtTime(doc.time)}, ${esc(name)} was` : `${esc(name)} is`;
    const parts = [`<p class="lead">${now} ${article(catText(v0, doc.basin))} <strong>${esc(catText(v0, doc.basin))}</strong>
      with maximum sustained winds near <strong>${wu(v0)}</strong>.</p>`];
    const d1 = consAt(24);
    if (ok(d1.v)) {
      const diff = d1.v - v0;
      const trend = diff >= 10 ? 'strengthen' : diff <= -10 ? 'weaken' : 'stay about the same strength';
      parts.push(`<p>CIRCE expects it to <strong>${trend}</strong> over the next day, to about <strong>${wu(d1.v)}</strong>
        (${esc(catText(d1.v, doc.basin))})${ok(d1.lo) ? `, most likely between ${w(d1.lo)} and ${wu(d1.hi)}` : ''}.</p>`);
    }
    const pk = peakOf();
    const d3 = consAt(72);
    if (pk && pk.v > v0 + 5 && pk.h > 24) {
      parts.push(`<p>It is forecast to peak near <strong>${wu(pk.v)}</strong> (${esc(catText(pk.v, doc.basin))})
        around ${esc(fmtDate(validDate(doc.time, pk.h)))}.</p>`);
    } else if (ok(d3.v)) {
      parts.push(`<p>In 3 days it is forecast to be about <strong>${wu(d3.v)}</strong>
        (${esc(catText(d3.v, doc.basin))}).</p>`);
    }
    if (doc.p34) {
      const nEns = (doc.p34.sources || []).length;
      parts.push(`<p>The map shows where winds of ${wu(34)} or more could reach in the next 5 days, from
        ${doc.p34.members} corrected ensemble forecasts${nEns > 1 ? ` (the multi-model ensemble of ${nEns} ensembles)` : ''}.</p>`);
    }
    $('headline').innerHTML = parts.join('');
  }

  function drawSummary() {
    const v0 = doc.observed.vmax;
    const tile = (k, v, extra) => `<div class="stat"><div class="k">${k}</div>
      <div class="v">${ok(v) ? `${w(v)} <small>${U().name}</small>` : '–'}</div>
      <div class="x">${badge(v, doc.basin)}${extra ? ` <span>${extra}</span>` : ''}</div></div>`;
    const rng = (o) => (ok(o.lo) ? `likely ${w(o.lo)}–${w(o.hi)}` : '');
    const pk = peakOf();
    $('summary').innerHTML = [
      tile('Now', v0, ''),
      tile('In 24 hours', consAt(24).v, rng(consAt(24))),
      tile('In 3 days', consAt(72).v, rng(consAt(72))),
      tile('In 5 days', consAt(120).v, rng(consAt(120))),
      pk && pk.v > v0 ? tile('Highest forecast', pk.v, `at ${pk.h} h`) : '',
    ].join('');
    $('generated').textContent = `Data generated ${doc.generated.replace('T', ' ').replace('Z', ' UTC')}.`;
  }

  // ---------------------------------------------------------------------------------- map
  function setTiles() {
    if (tiles) map.removeLayer(tiles);
    // Esri canvas basemaps: free for light, attributed use and need no API key.
    const style = dark.matches ? 'Dark_Gray_Base' : 'Light_Gray_Base';
    tiles = L.tileLayer(`https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_${style}/MapServer/tile/{z}/{y}/{x}`, {
      attribution: 'Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ', maxZoom: 10,
    }).addTo(map);
  }

  function initMap() {
    map = L.map('map', { preferCanvas: true, worldCopyJump: false, zoomSnap: 1, keyboard: true,
      zoomAnimation: !reduceMotion, fadeAnimation: !reduceMotion, markerZoomAnimation: !reduceMotion });
    setTiles();
    // Probability cells: opaque on their own pane, with the pane's opacity, so neighbouring cells don't leave seams
    map.createPane('p34').style.opacity = 0.62;
    map.getPane('p34').style.zIndex = 390;
    p34Renderer = L.canvas({ pane: 'p34', padding: 0.2 });
    ['p34', 'members', 'aids', 'best'].forEach((k) => { layers[k] = L.layerGroup(); });
    document.querySelectorAll('#map-toggles input').forEach((box) => {
      box.addEventListener('change', () => toggleLayer(box.dataset.layer, box.checked));
    });
    pointTip = L.tooltip({ direction: 'top', offset: [0, -8], className: 'point-tip' });
    map.on('mousemove', (ev) => pointAt(ev.latlng, false));
    map.on('mouseout', () => map.closeTooltip(pointTip));
    map.on('click', (ev) => pointAt(ev.latlng, true));
    $('p34-legend').innerHTML = '<span class="lab title">Chance of tropical-storm-force winds</span>' +
      P34_LEVELS.map((l, i) => `<span class="item"><span class="sw" style="background:${P34_COLORS[i]}"></span>${l}%</span>`)
        .join('') + '<span class="key"><span class="item"><span class="line best"></span>Observed</span>' +
      '<span class="item"><span class="line best dash"></span>Observed after forecast</span>' +
      '<span class="item"><span class="line member"></span>Possible path</span></span>';
  }

  function toggleLayer(k, on) {
    if (on) layers[k].addTo(map); else map.removeLayer(layers[k]);
  }

  function cellAt(latlng) {
    if (!doc || !doc.p34 || !map.hasLayer(layers.p34)) return null;
    const { lat0, lon0, res } = doc.p34;
    const i = Math.round((latlng.lat - lat0) / res);
    for (const lon of [latlng.lng, latlng.lng + 360, latlng.lng - 360]) {
      const c = cellIndex.get(`${i},${Math.round((lon - lon0) / res)}`);
      if (c) return c;
    }
    return null;
  }

  function mapSources() {
    const s = (doc.p34 && doc.p34.sources) || [];
    if (!s.length) return '';
    const parts = s.map((x) => `${ENS_NAMES[x.ensemble] || x.ensemble} (${x.members} forecasts)`);
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
    return s.length > 1
      ? `Multi-model ensemble: ${list}, each ensemble counted equally.`
      : `${list}; no other ensemble had a forecast for this time.`;
  }

  function pointText(c) {
    const [, , p, early, worst] = c;
    const lines = [`<strong>${p}%</strong> chance of tropical-storm-force winds (${wu(34)} or more) in the next 5 days`];
    if (early === undefined) return lines[0];
    lines.push(early >= 0
      ? `Earliest reasonable arrival: <strong>${esc(fmtShort(validDate(doc.time, early)))}</strong> (${early} h)`
      : 'Earliest reasonable arrival: none (chance under 10%)');
    lines.push(worst >= 34
      ? `Reasonable worst case (1 in 20): <strong>${wu(worst)}</strong>${category(worst, doc.basin) ? ` (${esc(catText(worst, doc.basin))})` : ''}`
      : 'Reasonable worst case: below tropical-storm force');
    return lines.join('<br>');
  }

  function pointAt(latlng, pin) {
    const c = cellAt(latlng);
    if (!c) {
      map.closeTooltip(pointTip);
      return;
    }
    pointTip.setLatLng(latlng).setContent(pointText(c));
    if (!map.hasLayer(pointTip)) pointTip.addTo(map);
    if (pin) {
      const lon = ((latlng.lng + 540) % 360) - 180;
      const where = `${Math.abs(latlng.lat).toFixed(1)}°${latlng.lat >= 0 ? 'N' : 'S'} ` +
        `${Math.abs(lon).toFixed(1)}°${lon >= 0 ? 'E' : 'W'}`;
      $('point-info').innerHTML = `At ${where}: ` +
        pointText(c).replace(/<br>/g, '. ') + '.';
    }
  }

  function drawMap() {
    Object.values(layers).forEach((g) => g.clearLayers());
    cellIndex = new Map();
    if (pointTip) map.closeTooltip(pointTip);
    $('map-sources').textContent = doc.p34 ? `Models used: ${mapSources()}` : '';
    $('point-info').innerHTML = doc.p34 ? 'Point at (or tap) the shaded area to see the chance of tropical-storm-force ' +
      'winds there, when they could first arrive, and how strong they could get.' : '';
    const bounds = [];
    const best = css('--best');
    let pmax = 0;
    if (doc.p34) {
      const { lat0, lon0, res, cells } = doc.p34;
      cellIndex = new Map(cells.map((c) => [`${c[0]},${c[1]}`, c]));
      cells.forEach(([i, j, p]) => {
        const y = lat0 + i * res;
        const x = lon0 + j * res;
        pmax = Math.max(pmax, p);
        L.rectangle([[y - res / 2, x - res / 2], [y + res / 2, x + res / 2]],
          { renderer: p34Renderer, stroke: true, weight: 1, color: p34Color(p), fillColor: p34Color(p), fillOpacity: 1,
            interactive: false }).addTo(layers.p34);
      });
    }
    (doc.member_tracks || []).forEach((m) => {
      const line = pts(m.lat, m.lon);
      if (line.length > 1) {
        L.polyline(line, { color: css('--member'), weight: 1, opacity: 0.4 })
          .bindTooltip(m.vmax ? `${esc(m.tech)}: ${wu(m.vmax[m.vmax.length - 1])} at ${m.hours[m.hours.length - 1]} h`
            : `${esc(m.tech)}, to ${m.hours[m.hours.length - 1]} h`, { sticky: true })
          .addTo(layers.members);
        line.forEach((p) => bounds.push(p));
      }
    });
    doc.aids.forEach((a, k) => {
      const line = pts([doc.observed.lat, ...a.lat], [doc.observed.lon, ...a.lon]);
      L.polyline(line, { color: AID_COLORS[k % AID_COLORS.length], weight: 2.5, opacity: 0.95 })
        .bindTooltip(esc(a.model), { sticky: true }).addTo(layers.aids);
    });
    const hist = pts(doc.history.lat, doc.history.lon);
    L.polyline(hist, { color: best, weight: 3 }).addTo(layers.best);
    doc.history.time.forEach((t, i) => {
      if (!ok(doc.history.lat[i])) return;
      L.circleMarker([doc.history.lat[i], doc.history.lon[i]], { radius: 3, color: best, fillOpacity: 1, weight: 1 })
        .bindTooltip(`${esc(fmtTime(t))}: ${wu(doc.history.vmax[i])}`).addTo(layers.best);
    });
    hist.forEach((p) => bounds.push(p));
    if (doc.verification && doc.verification.time.length) {
      const ver = pts([doc.observed.lat, ...doc.verification.lat], [doc.observed.lon, ...doc.verification.lon]);
      L.polyline(ver, { color: best, weight: 2.5, dashArray: '6 6' }).bindTooltip('What the storm actually did', { sticky: true })
        .addTo(layers.best);
      ver.forEach((p) => bounds.push(p));
    }
    L.circleMarker([doc.observed.lat, doc.observed.lon], { radius: 8, color: '#fff', weight: 2, fillColor: '#d9480f',
      fillOpacity: 1 }).bindTooltip(`${esc(stormName(doc))} at the forecast time: ${wu(doc.observed.vmax)}`).addTo(layers.best);
    bounds.push([doc.observed.lat, doc.observed.lon]);
    document.querySelectorAll('#map-toggles input').forEach((box) => toggleLayer(box.dataset.layer, box.checked));
    map.invalidateSize();
    // keep the view still while stepping through one storm's times (easier to watch it loop);
    // fit again for a new storm, or when the storm has moved out of view
    const here = L.latLng(doc.observed.lat, doc.observed.lon);
    if (bounds.length && (fittedFor !== doc.storm || !map.getBounds().pad(-0.1).contains(here))) {
      map.fitBounds(L.latLngBounds(bounds).pad(0.08), { animate: !reduceMotion });
      fittedFor = doc.storm;
    }
    const n = (doc.member_tracks || []).length;
    $('map').setAttribute('aria-label', `Map of ${stormName(doc)}'s observed track` +
      (n ? ` and ${n} possible paths from corrected ensemble forecasts` : '') +
      (doc.p34 ? `, shaded by the chance of tropical-storm-force winds within 5 days (highest ${pmax}%)` : '') + '.');
  }

  // ---------------------------------------------------------------------------------- charts
  function thresholds() {
    const s = scale(doc.basin).filter(([t]) => t > 0).slice().reverse();
    return s.map(([t, , short]) => [t, short]);
  }

  function baseLayout(ytitle, ymaxKt) {
    const ink = css('--ink');
    const line = css('--line');
    const muted = css('--muted');
    const th = thresholds().filter(([t]) => t <= (ymaxKt || 999) * 1.02);
    return {
      margin: { l: 52, r: 44, t: 8, b: 30 },
      paper_bgcolor: 'rgba(0,0,0,0)', plot_bgcolor: 'rgba(0,0,0,0)',
      font: { color: ink, size: 13, family: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif' },
      xaxis: { gridcolor: line, zeroline: false, dtick: 24, ticksuffix: ' h', fixedrange: true,
        title: { text: 'Hours from forecast time', font: { size: 12, color: muted }, standoff: 4 } },
      yaxis: { title: { text: `${ytitle} (${U().name})` }, gridcolor: line, zeroline: false, rangemode: 'tozero',
        fixedrange: true },
      legend: { orientation: 'h', x: 0, y: -0.2, yanchor: 'top', font: { size: 12 } },
      hovermode: 'x unified',
      hoverlabel: { bgcolor: css('--card'), bordercolor: css('--line'), font: { size: 13, color: ink } },
      shapes: th.map(([v]) => ({ type: 'line', xref: 'paper', x0: 0, x1: 1, y0: cv(v), y1: cv(v),
        line: { color: muted, width: 1, dash: 'dot' }, opacity: 0.6 })),
      annotations: th.map(([v, s]) => ({ xref: 'paper', x: 1, xanchor: 'left', y: cv(v), yanchor: 'bottom', text: s,
        showarrow: false, font: { size: 11, color: muted } })),
    };
  }

  function band(x0, lo0, hi0, color, name, group) {
    // one closed outline along the top and back along the bottom; hours missing either edge (a forecast
    // that ends early) are left out, since a gap inside the outline splits the fill into pieces
    const keep = x0.map((_, i) => ok(lo0[i]) && ok(hi0[i]));
    const x = x0.filter((_, i) => keep[i]);
    const lo = lo0.filter((_, i) => keep[i]);
    const hi = hi0.filter((_, i) => keep[i]);
    return { x: [...x, ...x.slice().reverse()], y: [...cva(hi), ...cva(lo).reverse()], fill: 'toself', mode: 'lines',
      fillcolor: color, line: { width: 0 }, name, legendgroup: group, hoverinfo: 'skip', type: 'scatter' };
  }

  const fmtH = (h) => `${h} h, ${fmtDate(validDate(doc.time, h))}`;
  const PLOT_CONFIG = { displaylogo: false, responsive: true, modeBarButtonsToRemove: ['lasso2d', 'select2d'] };

  function verificationTrace(markers = true) {
    if (!(doc.verification && doc.verification.time.length)) return null;
    const t0 = toDate(doc.time).getTime();
    const hrs = doc.verification.time.map((t) => (toDate(t).getTime() - t0) / 3600e3);
    return { x: [0, ...hrs], y: cva([doc.observed.vmax, ...doc.verification.vmax]), name: 'What actually happened',
      mode: markers ? 'lines+markers' : 'lines', type: 'scatter', line: { color: css('--best'), width: 2.5 },
      marker: { size: 5 },
      hovertemplate: `observed %{y:.0f} ${U().name}<extra></extra>` };
  }

  const hasAidDetail = () => doc.aids.some((a) => a.ibus);

  function drawIntensity() {
    const H = [0, ...doc.hours];
    const v0 = doc.observed.vmax;
    const traces = [];
    const c = doc.consensus;
    let ymax = v0;
    const grow = (a) => a.forEach((v) => { if (ok(v)) ymax = Math.max(ymax, v); });
    if (c && c.lo90) {
      traces.push(band(H, [v0, ...c.lo90], [v0, ...c.hi90], css('--band90'), 'Possible range (9 in 10)', 'r'));
      grow(c.hi90);
    }
    if (c && c.lo66) traces.push(band(H, [v0, ...c.lo66], [v0, ...c.hi66], css('--band66'), 'Likely range (2 in 3)', 'r'));
    if ($('show-aids').checked && hasAidDetail()) {
      doc.aids.forEach((a, k) => {
        traces.push({ x: H, y: cva([v0, ...a.ibus]), name: `${a.model} (corrected)`, mode: 'lines', type: 'scatter',
          line: { color: AID_COLORS[k % AID_COLORS.length], width: 1.5 }, legendgroup: a.model,
          hovertemplate: `${a.model} %{y:.0f}<extra></extra>` });
        grow(a.ibus);
      });
    }
    if (c && $('show-raw').checked) {
      traces.push({ x: H, y: cva([v0, ...c.raw]), name: 'Uncorrected model average', mode: 'lines', type: 'scatter',
        line: { color: css('--raw'), width: 2, dash: 'dash' }, hovertemplate: `uncorrected %{y:.0f}<extra></extra>` });
      grow(c.raw);
    }
    if (c) {
      traces.push({ x: H, y: cva([v0, ...c.ibus]), name: 'CIRCE forecast', mode: 'lines+markers', type: 'scatter',
        line: { color: css('--cons'), width: 4 }, marker: { size: 7 }, customdata: H.map(fmtH),
        hovertemplate: `CIRCE %{y:.0f} ${U().name}<extra></extra>` });
    }
    const ver = verificationTrace();
    if (ver) { traces.push(ver); grow(doc.verification.vmax); }
    Plotly.react('intensity', traces, baseLayout('Sustained wind', ymax), PLOT_CONFIG);
    const d3 = consAt(72);
    $('intensity').setAttribute('aria-label', `Intensity forecast chart. CIRCE forecasts ${wu(v0)} now, ` +
      `${wu(consAt(24).v)} in 24 hours and ${wu(d3.v)} in 72 hours. The forecast table below lists every value.`);
  }

  function fillEnsembles() {
    const sel = $('ensemble');
    const names = Object.keys(doc.ensembles || {});
    sel.innerHTML = names.map((n) => {
      const e = doc.ensembles[n];
      const what = n === MULTI ? `Multi-model (all ${e.members})` : `${ENS_NAMES[n] || n}, ${e.members}`;
      return `<option value="${esc(n)}">${esc(what)}</option>`;
    }).join('');
    sel.value = names.includes(ensPicked) ? ensPicked : names.includes(MULTI) ? MULTI : (names[0] || '');
    sel.disabled = !names.length;
    $('show-traces').disabled = !names.length;
    // the public files have no per-aid or per-member intensities: hide the toggles that need them
    $('show-aids').closest('label').hidden = !hasAidDetail();
    $('show-traces').closest('label').hidden = !names.some((n) => doc.ensembles[n].traces);
  }

  function drawEnsemble() {
    const name = $('ensemble').value;
    const e = doc.ensembles && doc.ensembles[name];
    if (!e) {
      Plotly.purge('ens-chart');
      $('ens-chart').innerHTML = '<p class="empty">No corrected ensemble forecasts for this storm and time.</p>';
      $('ens-chart').setAttribute('aria-label', 'No ensemble forecasts');
      return;
    }
    if ($('ens-chart').querySelector('.empty')) $('ens-chart').innerHTML = '';   // never wipe a live plot
    const H = e.hours;
    const showRaw = $('show-ens-raw').checked;   // uncorrected members: off unless the reader asks
    let ymax = 0;
    (showRaw ? [e.raw['90'], e.ibus['90']] : [e.ibus['90']])
      .forEach((a) => a.forEach((v) => { if (ok(v)) ymax = Math.max(ymax, v); }));
    const traces = showRaw ? [
      band(H, e.raw['10'], e.raw['90'], css('--raw-band'), 'Uncorrected, middle 80%', 'raw'),
      { x: H, y: cva(e.raw['50']), name: 'Uncorrected, middle', mode: 'lines', type: 'scatter', legendgroup: 'raw',
        line: { color: css('--raw'), width: 2, dash: 'dash' }, hovertemplate: 'uncorrected %{y:.0f}<extra></extra>' },
    ] : [];
    traces.push(band(H, e.ibus['10'], e.ibus['90'], css('--ibus-band'), 'Corrected, middle 80%', 'ibus'),
      band(H, e.ibus['25'], e.ibus['75'], css('--ibus-band'), 'Corrected, middle 50%', 'ibus'));
    if ($('show-traces').checked && e.traces) {
      Object.entries(e.traces).forEach(([m, y]) => traces.push({ x: H, y: cva(y), mode: 'lines', type: 'scatter',
        showlegend: false, line: { color: css('--ibus'), width: 0.6 }, opacity: 0.4, hoverinfo: 'skip', name: m }));
    }
    traces.push({ x: H, y: cva(e.ibus['50']), name: 'Corrected, middle', mode: 'lines', type: 'scatter',
      legendgroup: 'ibus', line: { color: css('--ibus'), width: 3.5 }, hovertemplate: 'corrected %{y:.0f}<extra></extra>' });
    const ver = verificationTrace(false);
    if (ver) { traces.push(ver); doc.verification.vmax.forEach((v) => { if (ok(v)) ymax = Math.max(ymax, v); }); }
    Plotly.react('ens-chart', traces, baseLayout('Sustained wind', ymax), PLOT_CONFIG);
    const i72 = H.indexOf(72);
    $('ens-chart').setAttribute('aria-label', `${name} ensemble intensity chart. At 72 hours the corrected forecasts are ` +
      `centered on ${wu(e.ibus['50'][i72])} (middle half ${w(e.ibus['25'][i72])} to ${wu(e.ibus['75'][i72])})` +
      (showRaw ? `; uncorrected they are centered on ${wu(e.raw['50'][i72])}.` : '.'));
  }

  // ---------------------------------------------------------------------------------- table
  function drawTable() {
    const c = doc.consensus;
    const ens = doc.ensembles || {};
    const e = ens[MULTI] || Object.values(ens)[0];
    const eName = ens[MULTI] ? 'Ensembles' : (Object.keys(ens)[0] || 'Ensemble');
    const rows = doc.hours.map((h, i) => {
      const med = e ? e.ibus['50'][e.hours.indexOf(h)] : null;
      const v = c ? c.ibus[i] : null;
      return `<tr><th scope="row">${esc(fmtShort(validDate(doc.time, h)))}<span class="hr">${h} h</span></th>
        <td class="main">${w(v)}</td>
        <td class="c">${badge(v, doc.basin)}</td>
        <td>${c && c.lo66 ? `${w(c.lo66[i])}–${w(c.hi66[i])}` : '–'}</td>
        <td>${c && c.lo90 ? `${w(c.lo90[i])}–${w(c.hi90[i])}` : '–'}</td>
        <td>${c ? w(c.raw[i]) : '–'}</td>
        <td>${w(med)}</td></tr>`;
    }).join('');
    $('table').innerHTML = `<caption>Maximum sustained winds in ${U().long}. Uncorrected: the model average before correction. ${esc(eName)}: the middle of the corrected ${ens[MULTI] ? 'multi-model ' : ''}ensemble.</caption>
      <thead><tr><th scope="col">Time (UTC)</th><th scope="col">CIRCE</th><th scope="col" class="c">Category</th>
      <th scope="col">Likely (2 in 3)</th><th scope="col">Possible (9 in 10)</th><th scope="col">Uncorrected</th>
      <th scope="col">${esc(eName)}</th></tr></thead><tbody>${rows}</tbody>`;
  }

  // ---------------------------------------------------------------------------------- start
  async function start() {
    const saved = localStorage.getItem('circe-units');
    if (saved && UNITS[saved]) unit = saved;
    $('units').value = unit;
    try {
      index = await getJSON('data/index.json');
    } catch (err) {
      $('headline').innerHTML = '<p class="empty">No forecasts have been published yet.</p>';
      return;
    }
    if (!index.storms.length) {
      $('headline').innerHTML = '<p class="lead">There are <strong>no active tropical cyclones</strong> right now.</p>';
      return;
    }
    initMap();
    fillStorms();
    $('storm').addEventListener('change', () => show($('storm').value));
    $('time').addEventListener('change', () => show($('storm').value, $('time').value));
    $('prev').addEventListener('click', () => step(-1));
    $('next').addEventListener('click', () => step(1));
    // Left/Right arrow keys step through forecast times (hold to loop). Captured before the map sees
    // them; Shift+arrows still pan the map, and arrows keep their usual job in form fields.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target.closest && e.target.closest('input, textarea, [contenteditable], select:not(#time)')) return;
      e.preventDefault();
      e.stopPropagation();
      step(e.key === 'ArrowRight' ? 1 : -1);
    }, true);
    $('units').addEventListener('change', () => {
      unit = $('units').value;
      localStorage.setItem('circe-units', unit);
      if (doc) drawAll();
    });
    $('show-raw').addEventListener('change', drawIntensity);
    $('show-aids').addEventListener('change', drawIntensity);
    $('show-traces').addEventListener('change', drawEnsemble);
    $('show-ens-raw').addEventListener('change', drawEnsemble);
    $('ensemble').addEventListener('change', () => { ensPicked = $('ensemble').value; drawEnsemble(); });
    dark.addEventListener('change', () => { setTiles(); if (doc) drawAll(); });
    const [storm, time] = location.hash.slice(1).split('/');
    const known = index.storms.some((x) => x.storm === storm);
    show(known ? storm : (activeStorms()[0] || {}).storm, time);
  }

  start();
})();
