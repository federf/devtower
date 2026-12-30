// Time log: the timer in the top bar (what is running, elapsed, pause/resume, today's total,
// recurring blocks), ▶ per task and the "Tiempo" view to add or fix entries. Relies on window.cockpit.
import { atTime, clockOf, dayOf, endAfter, parseDuration, parseTime } from './time-input.js';

const C = window.cockpit;
const { state, api, esc } = C;

state.clock = null; // { running, last, todayHours, labels, blocks }
let menuOpen = false;
let busy = false;
const quick = { label: 'desarrollo', description: '' };
const emptyDraft = () => ({ label: 'desarrollo', description: '', date: '', start: '', end: '', duration: '' }); // date '' = today
const L = { days: 1, entries: null, suggestions: [], err: '', draft: emptyDraft() };

const el = document.createElement('div');
el.id = 'timer';
document.querySelector('#top-tools')?.before(el); // topbar: left of the action buttons

const request = async (url, body) => {
  const res = await api(url, body);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
};
const pad = (n) => String(n).padStart(2, '0');
const elapsed = (start) => {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(start)) / 1000));
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
};
const duration = (hours) => { const min = Math.round(hours * 60); return `${Math.floor(min / 60)}:${pad(min % 60)}`; };
const hoursOf = (e) => (Date.parse(e.end || new Date()) - Date.parse(e.start)) / 3_600_000;
const todayLabel = () => `hoy ${duration((state.clock?.todayHours || 0) + (state.clock?.running ? hoursOf(state.clock.running) : 0))}`;
const options = (selected) => Object.entries(state.clock?.labels || {})
  .map(([id, name]) => `<option value="${id}" ${id === selected ? 'selected' : ''}>${esc(name)}</option>`).join('');

const draw = () => {
  const c = state.clock;
  if (!c) { el.hidden = true; return; }
  el.hidden = false;
  if (menuOpen && el.contains(document.activeElement) && document.activeElement.matches('input, select')) return; // typing
  const r = c.running;
  const blocks = c.blocks.map((b, i) => `<button data-tm="block" data-i="${i}" title="${b.count} veces en 4 semanas">
    <span>${esc(b.description)}</span><small class="tag" data-label="${b.label}">${esc(b.project)}</small></button>`).join('');
  el.innerHTML = `${r
    ? `<span class="tdot"></span><span class="tdesc" data-tm="menu" title="${esc(r.description)} · ${esc(r.project)} (clic para cambiar)">${esc(r.description)}</span><b class="telapsed" data-tm="menu" title="Cambiar de registro">${elapsed(r.start)}</b>
       <button class="tbtn" data-tm="stop" title="Pausar el timer" ${busy ? 'disabled' : ''}>⏸</button>`
    : `<button class="tbtn play" data-tm="menu" title="Iniciar o reanudar un registro" ${busy ? 'disabled' : ''}>▶</button>
       <span class="tdesc muted">${c.last ? `Último: ${esc(c.last.description)}` : 'Sin timer'}</span>`}
    <span class="ttoday">${todayLabel()}</span>
    <div class="tmenu" ${menuOpen ? '' : 'hidden'}>
      ${r ? `<form class="tsince"><label>Empezó a las <input type="time" name="since" value="${clockOf(r.start)}" required></label>
        <button class="btn sm">Cambiar</button></form>` : ''}
      <form class="tnew"><select name="label" data-label="${quick.label}">${options(quick.label)}</select>
        <input name="description" placeholder="¿En qué estás?" value="${esc(quick.description)}" autocomplete="off">
        <button class="btn sm primary">▶</button></form>
      ${c.last ? `<button data-tm="resume" class="resume"><span>▶ Reanudar: ${esc(c.last.description)}</span><small class="tag" data-label="${c.last.label}">${esc(c.last.project)}</small></button>` : ''}
      ${blocks ? `<div class="tmhead">Tus bloques frecuentes</div>${blocks}` : ''}
    </div>`;
};

const loadEntries = async () => {
  try { L.entries = (await request(`/api/time/entries?days=${Math.max(7, L.days)}`)).entries; L.err = ''; }
  catch (e) { L.err = e.message; }
};
// reading every transcript is slower than the log: the view does not wait for it
const loadSuggestions = async () => {
  try { L.suggestions = (await request('/api/time/suggestions')).suggestions; C.render(); }
  catch (e) { L.err = e.message; }
};
const load = async () => {
  try { state.clock = await request('/api/time'); }
  catch (e) { L.err = e.message; }
  if (state.view === 'time') { await loadEntries(); loadSuggestions(); }
  draw();
  C.render(); // task buttons and the Tiempo view reflect the log
};

const act = async (fn) => {
  busy = true; menuOpen = false; document.activeElement?.blur?.(); draw();
  try { await fn(); } catch (e) { C.toast(e.message); }
  busy = false;
  await load();
};
const start = async (body) => { const r = await request('/api/time/start', body); C.toast(`▶ ${r.running.description}`); };
C.startTaskTimer = (key) => act(() => start({ key }));
C.stopTimer = () => act(async () => { await request('/api/time/stop', {}); C.toast('Timer pausado'); });

// ▶ / ⏸ button for a task (task panel); the board card only shows the running mark
C.timerButton = (key) => {
  if (!state.clock) return '';
  const r = state.clock.running;
  return r?.ticket === key
    ? `<button class="btn sm primary" data-act="timer-stop" title="Pausar el timer">⏸ ${elapsed(r.start)}</button>`
    : `<button class="btn sm" data-act="timer-task" data-key="${esc(key)}" title="Iniciar el timer para esta tarea">▶ Timer</button>`;
};
C.timerMark = (key) => (state.clock?.running?.ticket === key ? '<span class="tag ok" title="Timer corriendo">● registrando</span>' : '');

// ------------------------------------------------------------------ view "Tiempo"

const RANGES = [[1, 'Hoy'], [7, '7 días'], [28, '28 días'], [90, '90 días']];
// the current range; a running entry always shows, even if it started before it
const inRange = (e) => L.days !== 1 || !e.end || dayOf(e.start) === dayOf(new Date());
const dayTitle = (day) => {
  const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
  if (day === dayOf(new Date())) return 'Hoy';
  if (day === dayOf(yesterday)) return 'Ayer';
  return atTime(day, { h: 12, m: 0 }).toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'short' });
};
const sum = (list) => list.reduce((s, e) => s + hoursOf(e), 0);

const timeInput = (name, value, title, extra = '') => `<input name="${name}" class="t-time" value="${esc(value)}" title="${title}" placeholder="--:--" inputmode="numeric" autocomplete="off" ${extra}>`;

const row = (e) => `<div class="tlog-row" data-id="${e.id}">
  <input name="description" class="t-desc" value="${esc(e.description)}" title="${esc(e.description)}" autocomplete="off">
  <select name="label" class="t-label" data-label="${e.label}">${options(e.label)}</select>
  <span class="t-range">${timeInput('start', clockOf(e.start), 'Inicio')}<i>–</i>${e.end ? timeInput('end', clockOf(e.end), 'Fin') : '<em>en curso</em>'}
    <sup>${e.end && dayOf(e.end) !== dayOf(e.start) ? '+1' : ''}</sup></span>
  <input name="date" type="date" class="t-date" value="${dayOf(e.start)}" title="Día">
  ${e.end ? `<input name="duration" class="t-dur" value="${duration(hoursOf(e))}" title="Duración" autocomplete="off">` : `<b class="t-dur">${duration(hoursOf(e))}</b>`}
  <button class="btn sm ghost" data-tl="resume" data-id="${e.id}" title="Seguir con esto">▶</button>
  <button class="btn sm ghost" data-tl="delete" data-id="${e.id}" title="Borrar">✕</button></div>`;

const suggestion = (s, i) => `<div class="tlog-row suggestion"><span class="t-desc clip" title="${esc(s.description)}">${s.kind === 'gap' ? 'Hueco sin actividad en Claude' : esc(s.description)}</span>
  <span class="tag" data-label="${s.label}">${s.kind === 'gap' ? '¿Meet?' : esc(state.clock?.labels[s.label] || s.label)}</span>
  <span class="t-range">${clockOf(s.start)}<i>–</i>${clockOf(s.end)}</span><span class="t-date">${dayTitle(dayOf(s.start))}</span><b class="t-dur">${duration(hoursOf(s))}</b>
  <button class="btn sm ghost" data-tl="accept" data-i="${i}" title="Registrar tal cual">✓</button>
  <button class="btn sm ghost" data-tl="adjust" data-i="${i}" title="Ajustar antes de registrar">✎</button>
  <button class="btn sm ghost" data-tl="dismiss" data-i="${i}" title="No registrar">✕</button></div>`;

// with no times the bar starts the timer; with them it adds a finished entry
const manual = () => Boolean(L.draft.start || L.draft.end || L.draft.duration);
const actionLabel = () => (manual() ? '+ Agregar' : '▶ Iniciar');

C.renderers = C.renderers || {};
C.renderers.time = () => {
  if (!L.entries) return `<div class="empty">${L.err ? esc(L.err) : 'Cargando registro…'}</div>`;
  const d = L.draft;
  const list = L.entries.filter(inRange);
  const days = new Map();
  list.forEach((e) => days.set(dayOf(e.start), [...(days.get(dayOf(e.start)) || []), e]));
  const byLabel = Object.entries(state.clock?.labels || {}).map(([id, name]) => [id, name, sum(list.filter((e) => e.label === id))]).filter(([, , h]) => h > 0);
  const found = L.suggestions.map((s, i) => [s, i]).filter(([s]) => L.days !== 1 || dayOf(s.start) === dayOf(new Date()));
  return `<div class="time-view">
    <form class="tlog-form">
      <input name="description" class="t-desc" placeholder="¿En qué estás trabajando?" value="${esc(d.description)}" autocomplete="off">
      <select name="label" data-label="${d.label}">${options(d.label)}</select>
      <span class="t-range">${timeInput('start', d.start, 'Inicio')}<i>–</i>${timeInput('end', d.end, 'Fin')}</span>
      <input name="date" type="date" class="t-date" value="${d.date || dayOf(new Date())}" title="Día">
      <input name="duration" class="t-dur" value="${esc(d.duration)}" placeholder="0:00" title="Duración" autocomplete="off">
      <button class="btn primary">${actionLabel()}</button>
    </form>
    ${L.err ? `<div class="banner err">${esc(L.err)}</div>` : ''}
    <div class="tlog-head"><div class="seg">${RANGES.map(([n, name]) => `<button class="${L.days === n ? 'on' : ''}" data-tl="days" data-days="${n}">${name}</button>`).join('')}</div>
      <span class="spacer"></span>${byLabel.map(([id, name, h]) => `<span class="tag" data-label="${id}">${esc(name)} ${duration(h)}</span>`).join('')}<b>Total ${duration(sum(list))}</b></div>
    ${[...days].map(([day, items]) => `<div class="tlog-day"><header><span>${esc(dayTitle(day))}</span><b>${duration(sum(items))}</b></header>${items.map(row).join('')}</div>`).join('')
      || `<div class="empty">${L.days === 1 ? 'Todavía no registraste nada hoy.' : 'Sin registros en este período.'}</div>`}
    ${found.length ? `<div class="tlog-day"><header title="Armadas con tus mensajes a Claude. No cuentan hasta que las confirmes."><span>Sugerencias (${found.length})</span></header>${found.map(([s, i]) => suggestion(s, i)).join('')}</div>` : ''}
  </div>`;
};

// keeps the focus where the user moved to, since every render rebuilds the rows
const redraw = () => {
  const a = document.activeElement;
  const id = a?.closest?.('.tlog-row')?.dataset.id;
  const name = a?.name;
  if (a?.closest?.('.time-view')) a.blur();
  C.render();
  if (id && name) document.querySelector(`.tlog-row[data-id="${id}"] [name="${name}"]`)?.focus();
};

// one field of a saved entry changed: everything else keeps its exact value
const edit = async (id, name, value) => {
  const e = L.entries.find((x) => x.id === id);
  if (!e) return;
  let { start, end, label, description } = e;
  try {
    if (name === 'label') label = value;
    if (name === 'description') description = value;
    if (name === 'start' || name === 'end') {
      const time = parseTime(value);
      if (!time) throw new Error('Hora no válida (ej. 930 o 9:30)');
      if (name === 'end') end = endAfter(start, time).toISOString();
      else {
        const from = atTime(dayOf(start), time);
        if (!end && from > new Date()) from.setDate(from.getDate() - 1); // running past midnight
        start = from.toISOString();
      }
    }
    if (name === 'date' && value) {
      const shift = atTime(value, { h: 12, m: 0 }) - atTime(dayOf(start), { h: 12, m: 0 });
      const move = (iso) => { const d = new Date(iso); d.setDate(d.getDate() + Math.round(shift / 86_400_000)); return d.toISOString(); };
      start = move(start); end = end && move(end);
    }
    if (name === 'duration') {
      const minutes = parseDuration(value);
      if (!minutes) throw new Error('Duración no válida (ej. 45 o 1:30)');
      end = new Date(Date.parse(start) + minutes * 60_000).toISOString();
    }
    await request('/api/time/entries', { id, label, description, start, end: end || '' });
  } catch (error) { C.toast(error.message); }
  await load();
  redraw();
};

// the bar at the top: typing a time or a duration fills in the other one
const sync = (changed) => {
  const d = L.draft;
  const start = parseTime(d.start);
  const end = parseTime(d.end);
  if (start) d.start = clockOf(atTime(dayOf(new Date()), start));
  if (end) d.end = clockOf(atTime(dayOf(new Date()), end));
  const minutes = parseDuration(d.duration);
  if (changed === 'duration' && minutes) {
    d.duration = duration(minutes / 60);
    const from = start ? atTime(dayOf(new Date()), start) : new Date(Date.now() - minutes * 60_000);
    d.start = clockOf(from); d.end = clockOf(new Date(from.getTime() + minutes * 60_000));
  } else if (start && end) {
    const from = atTime(dayOf(new Date()), start);
    d.duration = duration((endAfter(from, end) - from) / 3_600_000);
  }
  const form = document.querySelector('.tlog-form');
  ['start', 'end', 'duration'].forEach((name) => { form.elements[name].value = d[name]; });
  form.querySelector('button.primary').textContent = actionLabel();
};

const add = async () => {
  const d = L.draft;
  if (!manual()) return start({ label: d.label, description: d.description });
  const from = parseTime(d.start);
  const to = parseTime(d.end);
  if (!from || !to) throw new Error('Completá inicio y fin (ej. 930 y 11)');
  const begin = atTime(d.date || dayOf(new Date()), from);
  return request('/api/time/entries', { label: d.label, description: d.description, start: begin.toISOString(), end: endAfter(begin, to).toISOString() });
};

document.addEventListener('change', (e) => {
  const input = e.target.closest('.time-view [name]');
  if (!input) return;
  const rowEl = input.closest('.tlog-row');
  if (rowEl) edit(rowEl.dataset.id, input.name, input.value);
  else if (['start', 'end', 'duration'].includes(input.name)) sync(input.name);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.closest?.('.tlog-row')) { e.preventDefault(); e.target.blur(); }
});

let shown = false;
const afterRender = C.afterRender;
C.afterRender = () => {
  afterRender?.();
  const now = state.view === 'time';
  if (now && !shown) loadEntries().then(() => { C.render(); loadSuggestions(); });
  shown = now;
};

// ------------------------------------------------------------------ search what was done before

const SEARCHABLE = '#timer .tnew input[name="description"], .tlog-form input[name="description"]';
const finder = Object.assign(document.createElement('div'), { id: 'tsearch', hidden: true });
document.body.appendChild(finder);
let matches = [];
let picked = -1;
let field = null;

const plain = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const hideFinder = () => { finder.hidden = true; field = null; };
const showFinder = (input) => {
  const words = plain(input.value).split(/\s+/).filter(Boolean);
  matches = (state.clock?.recent || []).filter((r) => words.every((w) => plain(`${r.description} ${r.project}`).includes(w))).slice(0, 8);
  field = input; picked = -1;
  if (!matches.length) { finder.hidden = true; return; }
  finder.innerHTML = matches.map((r, i) => `<button type="button" data-i="${i}" title="${esc(r.description)}"><span>${esc(r.description)}</span>
    <small class="tag" data-label="${r.label}">${esc(r.project)}</small><em>▶</em></button>`).join('');
  const box = input.getBoundingClientRect();
  const width = Math.max(box.width, 380);
  Object.assign(finder.style, { top: `${box.bottom + 4}px`, left: `${Math.max(8, Math.min(box.left, window.innerWidth - width - 8))}px`, width: `${width}px` });
  finder.hidden = false;
};

// picking restarts that work; with times already typed in the bar it only fills in what and which label
const pick = (r) => {
  const inBar = field?.closest('.tlog-form');
  hideFinder();
  if (inBar && manual()) {
    Object.assign(L.draft, { description: r.description, label: r.label });
    inBar.elements.description.value = r.description;
    inBar.elements.label.value = inBar.elements.label.dataset.label = r.label;
    return;
  }
  quick.description = ''; L.draft = emptyDraft();
  act(() => start({ label: r.label, description: r.description }));
};

['focusin', 'input'].forEach((type) => document.addEventListener(type, (e) => { if (e.target.matches?.(SEARCHABLE)) showFinder(e.target); }));
document.addEventListener('focusout', (e) => { if (e.target === field) hideFinder(); });
document.addEventListener('scroll', (e) => { if (e.target !== finder) hideFinder(); }, true);
finder.addEventListener('mousedown', (e) => e.preventDefault()); // the input keeps the focus
finder.addEventListener('click', (e) => {
  e.stopPropagation();
  const b = e.target.closest('[data-i]');
  if (b) pick(matches[Number(b.dataset.i)]);
});
document.addEventListener('keydown', (e) => {
  if (e.target !== field || finder.hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    picked = (picked + (e.key === 'ArrowDown' ? 1 : picked < 0 ? 0 : -1) + matches.length) % matches.length;
    [...finder.children].forEach((b, i) => b.classList.toggle('on', i === picked));
  } else if (e.key === 'Enter' && picked >= 0) { e.preventDefault(); e.stopPropagation(); pick(matches[picked]); }
  else if (e.key === 'Escape') { e.stopPropagation(); hideFinder(); }
}, true);

// drafts survive re-renders
document.addEventListener('input', (e) => {
  const draft = e.target.closest('.tlog-form') ? L.draft : e.target.closest('#timer .tnew') ? quick : null;
  if (draft && e.target.name) draft[e.target.name] = e.target.value;
  if (e.target.matches('#timer select[name="label"], .time-view select[name="label"]')) e.target.dataset.label = e.target.value;
});
document.addEventListener('submit', (e) => {
  if (e.target.matches('#timer .tsince')) {
    e.preventDefault();
    const r = state.clock.running;
    // a time later than now belongs to yesterday (timer running past midnight)
    const [h, m] = e.target.since.value.split(':').map(Number);
    const from = new Date(); from.setHours(h, m, 0, 0);
    if (from > new Date()) from.setDate(from.getDate() - 1);
    act(async () => {
      await request('/api/time/entries', { id: r.id, label: r.label, description: r.description, start: from.toISOString() });
      C.toast('Hora de inicio actualizada');
    });
  } else if (e.target.matches('#timer .tnew')) {
    e.preventDefault();
    act(async () => { await start(quick); quick.description = ''; });
  } else if (e.target.matches('.tlog-form')) {
    e.preventDefault();
    sync(document.activeElement?.name); // Enter submits before the field reports its change
    act(async () => { await add(); L.draft = emptyDraft(); });
  }
});

el.addEventListener('click', (e) => {
  const b = e.target.closest('[data-tm]');
  if (!b || busy) return;
  const c = state.clock;
  if (b.dataset.tm === 'menu') { menuOpen = !menuOpen; draw(); return; }
  if (b.dataset.tm === 'stop') { C.stopTimer(); return; }
  const entry = b.dataset.tm === 'resume' ? c.last : c.blocks[Number(b.dataset.i)];
  act(() => start(entry));
});
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act="timer-task"], [data-act="timer-stop"]');
  if (b) { e.stopPropagation(); if (b.dataset.act === 'timer-stop') C.stopTimer(); else C.startTaskTimer(b.dataset.key); return; }
  const t = e.target.closest('[data-tl]');
  if (t) {
    const { tl, id } = t.dataset;
    const entry = L.entries?.find((x) => x.id === id);
    if (tl === 'days') { L.days = Number(t.dataset.days); loadEntries().then(() => C.render()); }
    if (tl === 'resume' && entry) act(() => start(entry));
    const s = L.suggestions[Number(t.dataset.i)];
    if (tl === 'accept' && s) act(() => request('/api/time/entries', { label: s.label, description: s.description, start: s.start, end: s.end }));
    if (tl === 'dismiss' && s) act(() => request('/api/time/dismiss', { start: s.start, end: s.end }));
    if (tl === 'adjust' && s) {
      L.draft = { label: s.label, description: s.description, date: dayOf(s.start), start: clockOf(s.start), end: clockOf(s.end), duration: duration(hoursOf(s)) };
      t.blur(); C.render(); document.querySelector('.tlog-form')?.scrollIntoView({ block: 'nearest' });
    }
    if (tl === 'delete' && entry && confirm(`¿Borrar "${entry.description}" (${duration(hoursOf(entry))})?`)) {
      act(() => request('/api/time/entries/delete', { id }));
    }
    return;
  }
  if (menuOpen && !e.target.closest('#timer, #tsearch')) { menuOpen = false; draw(); }
}, true);

// tick without re-rendering the page: only the clock texts change
setInterval(() => {
  const r = state.clock?.running;
  if (!r) return;
  const t = el.querySelector('.telapsed');
  if (t) t.textContent = elapsed(r.start);
  const today = el.querySelector('.ttoday');
  if (today) today.textContent = todayLabel();
}, 1000);

load();
setInterval(load, 30_000);
