// =============================================================================
// hue-config-thing — single-file frontend for managing a Philips Hue Bridge.
//
// Context: The bridge (BSB002 v2 round, IP 192.168.1.251) had its rule table
// fill to ~186/200 after several apps created many scenes, rules, and animated
// effects, causing Hue Essentials to fail. This web app replaces ad-hoc bridge
// management with a browser UI that can audit and edit every bridge resource.
//
// Architecture:
//   - Backend: hue_web/server.py (FastAPI) proxies /api/v1/* and /api/v2/* to
//     the bridge, and exposes /api/state for a full snapshot load.
//   - Frontend: this file. Vanilla JS, no framework. Inline CSS + JS.
//   - State model: full bridge snapshot fetched once into `state`, cached in
//     localStorage (30s TTL) for fast re-renders. User actions update `state`
//     optimistically and re-render without a full reload.
//
// Bridge resource categories managed here:
//   lights, groups (rooms/zones), scenes, rules, sensors, resourcelinks,
//   whitelist, entertainment_configurations.
//
// Scene classification (see classifyScene below):
//   palette  — client-side generated color palettes (not on the bridge)
//   builtin  — standard Hue scenes (Relax, Read, Concentrate, etc.)
//   he-effect — Hue Essentials effect scenes (appdata.data starts with "HE_")
//   he-anim  — Hue Essentials animation scenes referenced by resourcelinks
//   custom   — user-created scenes that don't match the above
//
// Key design decisions:
//   - Rooms are root-level elements (no wrapper grouping).
//   - Scenes are shown in a single global grid, not per-room.
//   - A room selector (radio-button style) determines which room scenes apply to.
//   - Palette scenes distribute colors cyclically across the selected room's lights.
//   - Drag-and-drop reordering is persisted globally in localStorage.
// =============================================================================

let state = {};             // full bridge snapshot (lights, groups, scenes, ...)
const NAV_SECTIONS = [
  { id: 'overview', label: 'Overview', views: [['overview', 'Overview']] },
  { id: 'devices', label: 'Devices', views: [['remotes', 'Remotes'], ['sensors', 'Sensors']] },
  { id: 'automation', label: 'Automation', views: [['rules', 'Rules'], ['schedules', 'Schedules'], ['resourcelinks', 'Resourcelinks']] },
  { id: 'entertainment', label: 'Entertainment', views: [['entertainment', 'Entertainment']] },
  { id: 'maintenance', label: 'Maintenance', views: [['whitelist', 'Whitelist'], ['cleanup', 'Cleanup']] },
];
const _lastSectionView = {};
const CACHE_KEY = 'hue_config_state';
const VALID_TABS = new Set(['overview', 'remotes', 'sensors', 'rules', 'schedules', 'resourcelinks', 'whitelist', 'entertainment', 'cleanup']);
let currentTab = (() => { const t = location.hash.slice(1); return VALID_TABS.has(t) ? t : 'overview'; })();

// ─────────────────────────────────────────────────────────────
// API helpers — thin wrappers over fetch() for the backend proxies.
// v1* functions target the bridge CLIP v1 API via /api/v1/*.
// v2* functions target the bridge CLIP v2 API via /api/v2/* (HTTPS, hue-application-key).
// Identical mutating requests already in flight are deduplicated — a fast
// double-click on a Delete/Save button collapses into the first call.
// ─────────────────────────────────────────────────────────────
const _inflightReqs = new Map();
async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const dedupKey = method === 'GET' ? null : `${method} ${path} ${opts.body || ''}`;
  if (dedupKey && _inflightReqs.has(dedupKey)) return _inflightReqs.get(dedupKey);
  const p = (async () => {
    const r = await fetch(path, opts);
    const result = await r.json();
    if (!r.ok) throw new Error(result.detail || `${r.status}: ${JSON.stringify(result)}`);
    const errors = Array.isArray(result) ? result.filter(item => item.error).map(item => item.error) : result.errors || (result.error ? [result.error] : []);
    if (errors.length) throw new Error(errors.map(error => error.description || JSON.stringify(error)).join('; '));
    clearError();
    return result;
  })();
  if (dedupKey) {
    _inflightReqs.set(dedupKey, p);
    p.catch(() => {}).finally(() => _inflightReqs.delete(dedupKey));
  }
  return p;
}
async function v1Put(path, body) { return api(`/api/v1/${path}`, { method: 'PUT', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) }); }
async function v1Post(path, body) { return (await api(`/api/v1/${path}`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) }))[0]; }
async function v1Delete(path) { return api(`/api/v1/${path}`, { method: 'DELETE' }); }
async function v2Get(path) { return api(`/api/v2/${path}`); }
async function v2Put(path, body) { return api(`/api/v2/${path}`, { method: 'PUT', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) }); }
async function v2Post(path, body) { return api(`/api/v2/${path}`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) }); }
async function v2Delete(path) { return api(`/api/v2/${path}`, { method: 'DELETE' }); }

// ─────────────────────────────────────────────────────────────
// State loading with localStorage cache.
// On load: render from cache immediately (any age — it is always replaced
// by the fresh fetch moments later, and its age is shown in the header),
// then fetch /api/state for the authoritative snapshot. Scene lightstates
// load progressively afterwards so first paint isn't blocked by ~86
// per-scene requests. rebuildRlSceneRefs() must run after every state
// assignment so scene classification sees current resourcelink data.
// ─────────────────────────────────────────────────────────────
function loadCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    return { data: cached.state, ts: cached.ts || 0 };
  } catch { return null; }
}

function saveCache(s) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), state: s })); } catch {}
}

// ─────────────────────────────────────────────────────────────
// Server-persisted UI state.
// Durable localStorage keys (orderings, sequences, button configs — not
// the bridge-state cache) are mirrored to hue_state.json via
// /api/localstate: writes are intercepted and synced with a short
// debounce; at boot the server copy hydrates localStorage before first
// render. localStorage remains the synchronous read path and the
// offline fallback if the server is unreachable.
// ─────────────────────────────────────────────────────────────
const PERSISTED_KEY = k =>
  k === 'hue_order_v1' || k === 'hue_expanded_remotes' || k === 'hue_sequences' ||
  k === 'hue_selected_remote' || k === 'hue_scenes_split' || k === 'hue_remotes_hidden' ||
  k.startsWith('btn_cfg_');
const _lsSet = localStorage.setItem.bind(localStorage);
const _lsDel = localStorage.removeItem.bind(localStorage);
let _lsSyncTimer = null;
localStorage.setItem = (k, v) => { _lsSet(k, v); if (PERSISTED_KEY(k)) scheduleStateSync(); };
localStorage.removeItem = (k) => { _lsDel(k); if (PERSISTED_KEY(k)) scheduleStateSync(); };

function scheduleStateSync() {
  clearTimeout(_lsSyncTimer);
  _lsSyncTimer = setTimeout(syncStateToServer, 600);
}

async function syncStateToServer() {
  const payload = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && PERSISTED_KEY(k)) payload[k] = localStorage.getItem(k);
  }
  try {
    await api('/api/localstate', { method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload) });
  } catch { /* unreachable — local copy stays authoritative this session */ }
}

async function hydrateFromServer() {
  try {
    const remote = await api('/api/localstate');
    if (!remote || typeof remote !== 'object') return;
    for (const [k, v] of Object.entries(remote)) {
      if (PERSISTED_KEY(k) && typeof v === 'string') _lsSet(k, v); // bypass sync to avoid PUT echo
    }
  } catch { /* offline — localStorage as-is */ }
}

// ─────────────────────────────────────────────────────────────
// Custom ordering (persisted in localStorage).
// Users can drag-and-drop lights and scenes within each room.
// Order is stored per-group under ORDER_KEY as { lights: {gid: [...]}, scenes: {gid: [...]} }.
// ─────────────────────────────────────────────────────────────
const ORDER_KEY = 'hue_order_v1';
let _selectedRoom = null; // currently selected room gid for scene/palette application
let _expandedRemotes = null; // Set of expanded remote sensor ids; null = not yet initialized
const EXPANDED_REMOTES_KEY = 'hue_expanded_remotes';
function saveExpandedRemotes() {
  try { localStorage.setItem(EXPANDED_REMOTES_KEY, JSON.stringify([...(_expandedRemotes || [])])); } catch {}
}
function loadExpandedRemotes() {
  try {
    const raw = localStorage.getItem(EXPANDED_REMOTES_KEY);
    if (raw != null) return new Set(JSON.parse(raw));
    const old = localStorage.getItem('hue_selected_remote'); // migrate single-select storage
    return old != null ? new Set([old]) : null;
  } catch { return null; }
}
function loadOrder() {
  try { return JSON.parse(localStorage.getItem(ORDER_KEY) || '{}'); } catch { return {}; }
}
function saveOrder(order) {
  try { localStorage.setItem(ORDER_KEY, JSON.stringify(order)); } catch {}
}
function getOrderedLights(gid, g) {
  const order = loadOrder();
  const saved = order.lights?.[gid];
  const lights = g.lights || [];
  if (!saved) return lights;
  const known = new Set(lights);
  const ordered = saved.filter(lid => known.has(lid));
  for (const lid of lights) if (!ordered.includes(lid)) ordered.push(lid);
  return ordered;
}
function saveLightOrder(gid, lightIds) {
  const order = loadOrder();
  if (!order.lights) order.lights = {};
  order.lights[gid] = lightIds;
  saveOrder(order);
}
function saveSceneOrder(sceneIds) {
  const order = loadOrder();
  order.scenes_global = sceneIds;
  saveOrder(order);
}
// getOrderedRemotes: applies the saved tab order to [id, sensor] entries;
// unsaved remotes keep their bridge order at the end.
function getOrderedRemotes(entries) {
  const saved = loadOrder().remotes;
  if (!saved) return entries;
  const byId = new Map(entries);
  const ordered = saved.filter(id => byId.has(String(id))).map(id => [id, byId.get(String(id))]);
  for (const e of entries) if (!ordered.some(([id]) => String(id) === String(e[0]))) ordered.push(e);
  return ordered;
}
function saveRemoteOrder(ids) {
  const order = loadOrder();
  order.remotes = ids;
  saveOrder(order);
}

let _stateRequest = 0;
let _lastFreshLoad = 0;
let _noticeTimer = null;
let _toastTimer = null;

function showError(error) {
  const notice = document.getElementById('notice');
  notice.textContent = `Bridge error: ${error.message || error}`;
  notice.classList.add('visible');
  clearTimeout(_noticeTimer);
  _noticeTimer = setTimeout(() => notice.classList.remove('visible'), 8000);
}

function clearError() {
  clearTimeout(_noticeTimer);
  document.getElementById('notice').classList.remove('visible');
}

// showToast: unified feedback strip for mutations. kind: 'saving' stays until
// replaced; 'done', 'error', 'idle' auto-dismiss after `timeout` ms.
// `action` renders an inline button (e.g. Undo) that runs `fn` on click.
function showToast(message, kind = 'done', timeout = 5000, action = null) {
  clearTimeout(_toastTimer);
  const el = document.getElementById('save-status');
  el.innerHTML = escapeHtml(message) +
    (action ? ` <button class="btn sm" id="toast-action">${escapeHtml(action.label)}</button>` : '');
  el.className = `visible ${kind}`;
  if (action) document.getElementById('toast-action').onclick = () => {
    el.classList.remove('visible');
    action.fn();
  };
  if (kind !== 'saving') _toastTimer = setTimeout(() => el.classList.remove('visible'), timeout);
}

// Pending deletes: the resource leaves local state instantly; the bridge
// DELETE fires after UNDO_MS unless the toast's Undo button cancels it.
const UNDO_MS = 5000;
const _pendingDeletes = new Map();

function deleteWithUndo(type, id, label, path = `${type}/${id}`) {
  const key = `${type}/${id}`;
  const item = state[type]?.[id];
  if (!item || _pendingDeletes.has(key)) return;
  delete state[type][id];
  commitState();
  const timer = setTimeout(async () => {
    _pendingDeletes.delete(key);
    try { await v1Delete(path); }
    catch (e) {
      state[type][id] = item;
      commitState();
      showError(e);
    }
  }, UNDO_MS);
  _pendingDeletes.set(key, timer);
  showToast(`${label} deleted.`, 'done', UNDO_MS, {
    label: 'Undo',
    fn: () => {
      clearTimeout(timer);
      _pendingDeletes.delete(key);
      state[type][id] = item;
      commitState();
    },
  });
}

function fmtAge(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// commitState: after mutating `state` locally (optimistic edits/deletes),
// persist the cache, rebuild derived indexes, and re-render everything.
function commitState() {
  saveCache(state);
  reconcileButtonConfigs();
  rebuildRlSceneRefs();
  rebuildRlAnimGroups();
  updateHeader();
  renderTab();
}

async function loadState() {
  const request = ++_stateRequest;
  const cached = !Object.keys(state).length && loadCache();
  if (cached) {
    state = cached.data;
    const er = loadExpandedRemotes();
    if (er != null) _expandedRemotes = er;
    rebuildRlSceneRefs();
    rebuildRlAnimGroups();
    updateHeader();
    document.getElementById('last-refresh').textContent = cached.ts ? `Cached ${fmtAge(cached.ts)}` : 'Cached snapshot';
    renderTab();
  } else if (!Object.keys(state).length) {
    document.getElementById('content').innerHTML = '<div id="loading">Loading bridge state...</div>';
  }
  try {
    const fresh = await api('/api/state?scene_details=0');
    if (request !== _stateRequest) return;
    state = fresh;
    _lastFreshLoad = Date.now();
    saveCache(state);
    const er = loadExpandedRemotes();
    if (er != null) _expandedRemotes = er;
    reconcileButtonConfigs();
    rebuildRlSceneRefs();
    rebuildRlAnimGroups();
    updateHeader();
    clearError();
    renderTab();
    startEventStream();
    // Progressive enhancement: scene lightstates (color previews) arrive
    // after first paint and merge in without blocking interactivity.
    api('/api/scene_lightstates').then(map => {
      if (request !== _stateRequest) return;
      for (const [sid, ls] of Object.entries(map)) {
        if (state.scenes?.[sid]) state.scenes[sid].lightstates = ls;
      }
      saveCache(state);
      renderTab();
    }).catch(() => {});
  } catch (e) {
    if (request !== _stateRequest) return;
    showError(e);
    if (!Object.keys(state).length) document.getElementById('content').textContent = 'Unable to load bridge state. Use Refresh to retry.';
    else document.getElementById('last-refresh').textContent = 'Refresh failed - showing previous snapshot';
  }
}
window.addEventListener('unhandledrejection', e => { showError(e.reason); e.preventDefault(); });

// Re-sync when the tab regains focus after being away for a while.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - _lastFreshLoad > 60000) loadState();
});

// Keyboard activation for clickable non-button elements marked data-kb.
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const el = e.target.closest?.('[data-kb]');
  if (!el) return;
  e.preventDefault();
  el.click();
});

function updateHeader() {
  const detailsOpen = document.querySelector('#header-body details')?.open;
  const cfg = state.config || {};
  document.getElementById('bridge-info').textContent =
    `${cfg.name || 'Hue'} | ${cfg.modelid || '?'} | API ${cfg.apiversion || '?'} | FW ${cfg.swversion || '?'}`;
  document.getElementById('last-refresh').textContent = new Date().toLocaleTimeString();

  const ruleCount = Object.keys(state.rules || {}).length;
  const ruleLimit = 200;
  const rulePct = Math.round(ruleCount / ruleLimit * 100);
  const ruleClass = rulePct > 90 ? 'danger' : rulePct > 75 ? 'warn' : '';
  const counts = {
    lights: Object.keys(state.lights||{}).length,
    groups: Object.values(state.groups||{}).filter(g => g.type !== 'Entertainment').length,
    scenes: Object.keys(state.scenes||{}).length,
    rules: ruleCount,
    sensors: Object.keys(state.sensors||{}).length,
    resourcelinks: Object.keys(state.resourcelinks||{}).length,
    schedules: Object.keys(state.schedules||{}).length,
    whitelist: Object.keys(state.whitelist||{}).length,
    entertainment: (state.entertainment_configurations||[]).length,
  };
  const sensors = Object.values(state.sensors || {});
  const remotes = sensors.filter(s => s.type==='ZLLSwitch'||s.type==='ZGPSwitch');
  const lowBattery = sensors.filter(s => s.config?.battery != null && s.config.battery <= 15).length;
  const unreachable = sensors.filter(s => s.config?.reachable === false).length;
  const lightsOn = Object.values(state.lights||{}).filter(l => l.state?.on).length;

  renderNavigation();
  document.getElementById('header-body').innerHTML = `
    <div class="header-actions">
      <button class="btn sm" onclick="exportState()">Export</button>
      <button class="btn sm" onclick="allOff()">All Off</button>
      <button class="btn sm" onclick="allOn()">All On</button>
      <button class="btn sm ${ruleClass}" onclick="switchTab('rules')">Rules ${ruleCount}/${ruleLimit}</button>
      <button class="btn sm ${lowBattery ? 'warn' : ''}" onclick="switchTab('sensors')">Low battery ${lowBattery}</button>
      <button class="btn sm ${unreachable ? 'danger' : ''}" onclick="switchTab('sensors')">Unreachable ${unreachable}</button>
      ${state.entertainment_error ? '<button class="btn sm danger" onclick="switchTab(\'entertainment\')">Entertainment unavailable</button>' : ''}
    </div>
    <details>
      <summary>Resource details</summary>
      <div class="stat-bar" style="margin:8px 0 0">
        <div class="stat-item" tabindex="0" data-kb role="button" onclick="switchTab('overview')"><div class="num">${counts.lights}</div><div class="label">${lightsOn} on</div></div>
        <div class="stat-item" tabindex="0" data-kb role="button" onclick="switchTab('overview')"><div class="num">${counts.groups}</div><div class="label">Rooms</div></div>
        <div class="stat-item" tabindex="0" data-kb role="button" onclick="switchTab('overview')"><div class="num">${counts.scenes}</div><div class="label">Scenes</div></div>
        <div class="stat-item ${ruleClass}" tabindex="0" data-kb role="button" onclick="switchTab('rules')"><div class="num">${counts.rules}/${ruleLimit}</div><div class="label">Rules</div></div>
        <div class="stat-item" tabindex="0" data-kb role="button" onclick="switchTab('remotes')"><div class="num">${remotes.length}</div><div class="label">Remotes</div></div>
        <div class="stat-item" tabindex="0" data-kb role="button" onclick="switchTab('sensors')"><div class="num">${counts.sensors}</div><div class="label">Sensors</div></div>
        <div class="stat-item" tabindex="0" data-kb role="button" onclick="switchTab('schedules')"><div class="num">${counts.schedules}</div><div class="label">Schedules</div></div>
        <div class="stat-item" tabindex="0" data-kb role="button" onclick="switchTab('entertainment')"><div class="num">${counts.entertainment}</div><div class="label">Ent. Areas</div></div>
      </div>
      <div class="section-row">
        ${dashSection('rules', 'Rules', counts.rules, `${rulePct}% (${ruleCount}/${ruleLimit})`, renderRulesPreview(ruleCount, rulePct, ruleClass))}
        ${dashSection('sensors', 'Sensors', counts.sensors, '', renderSensorsPreview())}
        ${dashSection('whitelist', 'Whitelist', counts.whitelist, '', renderWhitelistPreview())}
        ${dashSection('entertainment', 'Entertainment', counts.entertainment, '', renderEntertainmentPreview())}
      </div>
    </details>`;
  document.querySelector('#header-body details').open = Boolean(detailsOpen);
}

function activeSection() {
  return NAV_SECTIONS.find(section => section.views.some(([tab]) => tab === currentTab));
}

function renderNavigation() {
  const active = activeSection();
  document.getElementById('nav').innerHTML = NAV_SECTIONS.map(section =>
    `<button class="${active === section ? 'active' : ''}" onclick="switchSection('${section.id}')">${section.label}</button>`
  ).join('');
  document.getElementById('subnav').innerHTML = active.views.length > 1 ? active.views.map(([tab, label]) =>
    `<button class="${currentTab === tab ? 'active' : ''}" onclick="switchTab('${tab}')">${label}</button>`
  ).join('') : '';
}



function toggleHeader() {
  document.getElementById('header').classList.toggle('expanded');
}

// toggleRemotesPanel: header button to show/hide the remotes column on
// the overview. Persisted so the choice survives reloads and syncs to
// hue_state.json like other UI state.
function applyRemotesPanelPref() {
  const hidden = localStorage.getItem('hue_remotes_hidden') === '1';
  document.getElementById('app').classList.toggle('remotes-hidden', hidden);
  document.getElementById('remotes-toggle')?.classList.toggle('primary', !hidden);
}

function toggleRemotesPanel() {
  const hidden = localStorage.getItem('hue_remotes_hidden') !== '1';
  localStorage.setItem('hue_remotes_hidden', hidden ? '1' : '0');
  applyRemotesPanelPref();
}

function switchSection(id) {
  const section = NAV_SECTIONS.find(item => item.id === id);
  switchTab(_lastSectionView[id] || section.views[0][0]);
}

function switchTab(tab, updateHash = true) {
  currentTab = tab;
  _lastSectionView[activeSection().id] = tab;
  if (updateHash && location.hash.slice(1) !== tab) location.hash = tab;
  renderNavigation();
  renderTab();
}

// Back/forward navigation via the tab hash.
window.addEventListener('hashchange', () => {
  const t = location.hash.slice(1);
  if (VALID_TABS.has(t) && t !== currentTab) switchTab(t, false);
});

function renderTab() {
  const c = document.getElementById('content');
  const renderers = {
    overview: renderOverview, remotes: renderRemotes,
    rules: renderRules, schedules: renderSchedules,
    sensors: renderSensors, resourcelinks: renderResourcelinks,
    whitelist: renderWhitelist, entertainment: renderEntertainment,
    cleanup: renderCleanup,
  };
  c.innerHTML = (renderers[currentTab] || renderOverview)();
  initDragDrop();
  if (currentTab === 'rules') {
    for (const [key, value] of Object.entries(_ruleFilters)) document.getElementById(`rule-${key}`).value = value;
    filterRules();
  }
  if (currentTab === 'remotes') initRemotes();
}

// ─────────────────────────────────────────────────────────────
// Drag-and-drop reordering.
// Handles both light cards (within a room's light grid) and scene cards
// (within a room's scene grid, including palette + bridge scenes together).
// On drop, the new order is saved via saveLightOrder/saveSceneOrder and re-rendered.
// ─────────────────────────────────────────────────────────────
let _dragData = null;
let _buttonDropSaving = false;

async function saveDroppedScene(zone, remoteId, btnNum, sceneId, eventCode, cycleIdx) {
  if (_buttonDropSaving) return;
  _buttonDropSaving = true;
  zone.classList.add('saving');
  zone.setAttribute('aria-busy', 'true');
  clearError();
  const evCode = eventCode ?? evCodeFor(btnNum, SHORT_RELEASE);
  const target = `${state.sensors?.[remoteId]?.name || remoteId} ${BUTTON_NAMES[btnNum] || `Button ${btnNum}`} ${EVENT_NAMES[evTypeOf(evCode)] || evCode}`;
  showToast(`Saving to ${target}...`, 'saving');
  try {
    const changed = cycleIdx != null
      ? await dropSceneOnCycleStep(remoteId, btnNum, sceneId, cycleIdx, eventCode)
      : await dropSceneOnButton(remoteId, btnNum, sceneId, eventCode);
    showToast(changed === false ? 'No changes made.' : `Saved to ${target}.`, changed === false ? 'idle' : 'done');
  } catch (error) {
    showError(error);
    showToast(`Save failed for ${target}.`, 'error');
  } finally {
    _buttonDropSaving = false;
    zone.classList.remove('saving');
    zone.removeAttribute('aria-busy');
  }
}

function initDragDrop() {
  // Light cards: drag within a room's grid to reorder. setData is required
  // for Firefox to start the drag at all. A line beside the target card
  // shows where the dragged light will land.
  document.querySelectorAll('[data-light-grid]').forEach(grid => {
    const gid = grid.dataset.lightGrid;
    const clearHints = () => grid.querySelectorAll('.drop-before, .drop-after')
      .forEach(t => t.classList.remove('drop-before', 'drop-after'));
    grid.querySelectorAll('.light-card.draggable').forEach(card => {
      card.addEventListener('dragstart', e => {
        _dragData = { type: 'light', id: card.dataset.lightId, gid };
        card.style.opacity = '0.4';
        e.dataTransfer.setData('text/plain', card.dataset.lightId);
        e.dataTransfer.effectAllowed = 'move';
      });
      card.addEventListener('dragend', () => { card.style.opacity = ''; clearHints(); _dragData = null; });
    });
    grid.addEventListener('dragover', e => {
      if (_dragData?.type !== 'light' || _dragData.gid !== gid) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      clearHints();
      const target = e.target.closest('.light-card');
      if (!target || target.dataset.lightId === _dragData.id) return;
      const r = target.getBoundingClientRect();
      target.classList.add(e.clientX < r.left + r.width / 2 ? 'drop-before' : 'drop-after');
    });
    grid.addEventListener('dragleave', e => { if (!grid.contains(e.relatedTarget)) clearHints(); });
    grid.addEventListener('drop', e => {
      e.preventDefault();
      if (!_dragData || _dragData.type !== 'light' || _dragData.gid !== gid) return;
      const target = e.target.closest('.light-card');
      const ids = Array.from(grid.querySelectorAll('.light-card')).map(c => c.dataset.lightId);
      const fromIdx = ids.indexOf(_dragData.id);
      if (fromIdx === -1) return;
      ids.splice(fromIdx, 1);
      let toIdx = target ? ids.indexOf(target.dataset.lightId)
        + (target.classList.contains('drop-after') ? 1 : 0) : ids.length;
      if (toIdx === -1 || toIdx > ids.length) toIdx = ids.length;
      ids.splice(toIdx, 0, _dragData.id);
      saveLightOrder(gid, ids);
      renderTab();
      _dragData = null;
    });
  });
  // Scene cards
  document.querySelectorAll('.scene-card.draggable[data-scene-id], .sequence-chip[draggable]').forEach(card => {
    card.addEventListener('dragstart', e => {
      _dragData = { type: 'scene', id: card.dataset.sceneId };
      card.style.opacity = '0.4';
      e.dataTransfer.setData('text/plain', card.dataset.sceneId);
      e.dataTransfer.effectAllowed = 'copyMove';
    });
    card.addEventListener('dragend', () => {
      card.style.opacity = '';
      _dragData = null;
      document.querySelectorAll('.drag-over').forEach(zone => zone.classList.remove('drag-over'));
    });
  });
  // Remote tabs: drag a tab onto another to reorder the remote selector
  // row. A line above or below the target shows where it will land.
  document.querySelectorAll('.remote-tabs').forEach(row => {
    const clearHints = () => row.querySelectorAll('.drop-before, .drop-after')
      .forEach(t => t.classList.remove('drop-before', 'drop-after'));
    row.querySelectorAll('.remote-tab').forEach(tab => {
      tab.addEventListener('dragstart', e => {
        _dragData = { type: 'remote-tab', id: tab.dataset.remoteTabId };
        tab.style.opacity = '0.4';
        e.dataTransfer.effectAllowed = 'move';
      });
      tab.addEventListener('dragend', () => { tab.style.opacity = ''; clearHints(); _dragData = null; });
    });
    row.addEventListener('dragover', e => {
      if (_dragData?.type !== 'remote-tab') return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      clearHints();
      const target = e.target.closest('.remote-tab');
      if (!target || target.dataset.remoteTabId === _dragData.id) return;
      const r = target.getBoundingClientRect();
      target.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
    });
    row.addEventListener('dragleave', e => { if (!row.contains(e.relatedTarget)) clearHints(); });
    row.addEventListener('drop', e => {
      e.preventDefault();
      if (!_dragData || _dragData.type !== 'remote-tab') return;
      const target = e.target.closest('.remote-tab');
      const ids = Array.from(row.querySelectorAll('.remote-tab')).map(t => t.dataset.remoteTabId);
      const fromIdx = ids.indexOf(_dragData.id);
      if (fromIdx === -1) return;
      ids.splice(fromIdx, 1);
      let toIdx = target ? ids.indexOf(target.dataset.remoteTabId)
        + (target.classList.contains('drop-after') ? 1 : 0) : ids.length;
      if (toIdx === -1 || toIdx > ids.length) toIdx = ids.length;
      ids.splice(toIdx, 0, _dragData.id);
      saveRemoteOrder(ids);
      renderTab();
      _dragData = null;
    });
  });
  document.querySelectorAll('[data-scene-grid]').forEach(grid => {
    const clearHints = () => grid.querySelectorAll('.drop-before, .drop-after')
      .forEach(t => t.classList.remove('drop-before', 'drop-after'));
    grid.addEventListener('dragover', e => {
      if (_dragData?.type !== 'scene') return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      clearHints();
      const target = e.target.closest('.scene-card[data-scene-id]');
      if (!target || target.dataset.sceneId === _dragData.id) return;
      const r = target.getBoundingClientRect();
      target.classList.add(e.clientX < r.left + r.width / 2 ? 'drop-before' : 'drop-after');
    });
    grid.addEventListener('dragleave', e => { if (!grid.contains(e.relatedTarget)) clearHints(); });
    grid.addEventListener('drop', e => {
      e.preventDefault();
      if (!_dragData || _dragData.type !== 'scene') return;
      const target = e.target.closest('.scene-card');
      const ids = Array.from(grid.querySelectorAll('.scene-card[data-scene-id]')).map(c => c.dataset.sceneId);
      const fromIdx = ids.indexOf(_dragData.id);
      if (fromIdx === -1) return;
      ids.splice(fromIdx, 1);
      let toIdx = target ? ids.indexOf(target.dataset.sceneId)
        + (target.classList.contains('drop-after') ? 1 : 0) : ids.length;
      if (toIdx === -1 || toIdx > ids.length) toIdx = ids.length;
      if (fromIdx === toIdx) return;
      ids.splice(toIdx, 0, _dragData.id);
      saveSceneOrder(ids);
      if (_dragData.id.startsWith('_seq_')) {
        const sequences = new Map(getSequences().map(seq => [seq.id, seq]));
        saveSequences(ids.filter(id => sequences.has(id)).map(id => sequences.get(id)));
      }
      renderTab();
      _dragData = null;
    });
  });

  document.querySelectorAll('[data-sequence-strip]').forEach(strip => {
    strip.addEventListener('dragover', e => {
      if (_dragData?.type !== 'scene') return;
      e.preventDefault();
      e.dataTransfer.dropEffect = _dragData.id.startsWith('_seq_') ? 'move' : 'copy';
      strip.querySelectorAll('.drag-over').forEach(chip => chip.classList.remove('drag-over'));
      e.target.closest('.sequence-chip')?.classList.add('drag-over');
      if (!_dragData.id.startsWith('_seq_')) strip.classList.add('drag-over');
    });
    strip.addEventListener('dragleave', () => strip.classList.remove('drag-over'));
    strip.addEventListener('drop', e => {
      e.preventDefault();
      strip.classList.remove('drag-over');
      const id = _dragData?.id;
      if (_dragData?.type !== 'scene' || !id) return;
      // A regular scene dropped on the strip seeds a new sequence draft.
      if (!id.startsWith('_seq_')) {
        _dragData = null;
        editSequence(null, [id]);
        return;
      }
      const sequences = getSequences();
      const from = sequences.findIndex(seq => seq.id === id);
      const target = e.target.closest('.sequence-chip');
      const to = target ? sequences.findIndex(seq => seq.id === target.dataset.sceneId) : sequences.length - 1;
      _dragData = null;
      if (from < 0 || to < 0 || from === to) return;
      sequences.splice(to, 0, sequences.splice(from, 1)[0]);
      saveSequenceDisplayOrder(sequences);
      renderTab();
    });
  });

  // Button drop zones (remote buttons and cycle step rows)
  document.querySelectorAll('.btn-drop-zone').forEach(zone => {
    zone.addEventListener('dragover', e => {
      if (_dragData?.type === 'scene') {
        e.preventDefault();
        e.dataTransfer.dropEffect = _buttonDropSaving ? 'none' : 'copy';
        if (!_buttonDropSaving) zone.classList.add('drag-over');
      }
    });
    zone.addEventListener('dragleave', () => { zone.classList.remove('drag-over'); });
    zone.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.remove('drag-over');
      if (!_dragData || _dragData.type !== 'scene') return;
      const remoteId = zone.dataset.remoteId;
      const btnNum = parseInt(zone.dataset.btnNum);
      const sceneId = _dragData.id;
      const cycleIdx = zone.dataset.cycleIdx != null ? parseInt(zone.dataset.cycleIdx) : null;
      const eventCode = zone.dataset.eventCode ? parseInt(zone.dataset.eventCode) : null;
      _dragData = null;
      saveDroppedScene(zone, remoteId, btnNum, sceneId, eventCode, cycleIdx);
    });
  });

  // Light card drop zones — drag a scene/palette onto a light to apply it
  document.querySelectorAll('.light-card[data-light-id]').forEach(card => {
    card.addEventListener('dragover', e => {
      if (_dragData?.type === 'scene') {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        card.classList.add('drag-over');
      }
    });
    card.addEventListener('dragleave', () => { card.classList.remove('drag-over'); });
    card.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      card.classList.remove('drag-over');
      if (!_dragData || _dragData.type !== 'scene') return;
      const lightId = card.dataset.lightId;
      const sceneId = _dragData.id;
      _dragData = null;
      dropSceneOnLight(lightId, sceneId);
    });
  });

  // Scenes/Animations split divider
  document.querySelectorAll('[data-col-split]').forEach(handle => {
    handle.addEventListener('mousedown', e => {
      e.preventDefault();
      const grid = handle.parentElement;
      handle.classList.add('active');
      const frac = ev => {
        const r = grid.getBoundingClientRect();
        return Math.min(0.8, Math.max(0.2, (ev.clientX - r.left) / r.width));
      };
      const onMove = ev => {
        const f = frac(ev);
        grid.style.setProperty('--sa-l', `${f.toFixed(3)}fr`);
        grid.style.setProperty('--sa-r', `${(1 - f).toFixed(3)}fr`);
      };
      const onUp = ev => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        handle.classList.remove('active');
        try { localStorage.setItem('hue_scenes_split', frac(ev).toFixed(3)); } catch {}
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  });

  // Room-pick drop zones — drag a scene onto a room button to recall it there
  document.querySelectorAll('.room-pick[data-room-id]').forEach(pick => {
    pick.addEventListener('dragover', e => {
      if (_dragData?.type === 'scene') {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        pick.classList.add('drag-over');
      }
    });
    pick.addEventListener('dragleave', () => { pick.classList.remove('drag-over'); });
    pick.addEventListener('drop', e => {
      e.preventDefault();
      e.stopPropagation();
      pick.classList.remove('drag-over');
      if (!_dragData || _dragData.type !== 'scene') return;
      const gid = pick.dataset.roomId;
      const sceneId = _dragData.id;
      _dragData = null;
      dropSceneOnRoom(gid, sceneId);
    });
  });
}

// ─────────────────────────────────────────────────────────────
// Overview / Dashboard.
// The Overview shows draggable Sequences above Rooms and Switches,
// with Lights and Scenes beside Switches. The expandable Header offers
// Bridge status and resource previews.
// ─────────────────────────────────────────────────────────────
function renderOverview() {
  return `
    <div class="split-layout">
      <div class="split-left">
        ${renderLeftPanel()}
        ${renderSequenceShelf()}
      </div>
      <div class="split-right">${renderRemoteAccordion()}</div>
    </div>
  `;
}

function renderSequenceShelf() {
  const sequences = getSequences();
  const chips = sequences.map(seq => `<button class="sequence-chip" draggable="true" data-scene-id="${escapeHtml(seq.id)}" onclick="editSequence('${seq.id}')" title="Drag to a switch button or click to edit">
    <span>${escapeHtml(seq.name)}</span><span class="muted">${seq.sceneIds.length} steps</span>
  </button>`).join('');
  return `<div class="sequence-shelf">
    <div class="sequence-shelf-header">${chips ? '' : '<span class="muted">No sequences yet - drag a scene here to start one</span>'}<strong>Sequences</strong><span style="margin-left:auto"></span><button class="btn sm" onclick="editSequence(null)">+ Sequence</button></div>
    <div class="sequence-strip" data-sequence-strip>${chips}</div>
  </div>`;
}

function dashSection(tab, title, count, summary, body) {
  return `<div class="section" id="dash-${tab}">
    <div class="section-header">
      <span class="title">${title}</span>
      <span class="count">${count}</span>
      <span class="summary">${summary || ''}</span>
      <button class="btn sm go-btn" onclick="switchTab('${tab}')">Open</button>
    </div>
    <div class="section-body">${body}</div>
  </div>`;
}

// ─────────────────────────────────────────────────────────────
// Dashboard preview renderers.
// Light cards, scene color bars, and compact previews for each resource type
// shown in the overview. renderLightCard is also used by the selected room.
// ─────────────────────────────────────────────────────────────
function renderLightCard(id, l) {
  const on = l.state?.on;
  const bri = on ? Math.round((l.state.bri||0)/254*100) : 0;
  const color = lightColor(l);
  return `<div class="light-card draggable" draggable="true" data-light-id="${id}">
    <div class="color-bar" style="background:${color}"></div>
    <div class="row1">
      <span class="name" title="${escapeHtml(l.name)}">${escapeHtml(l.name)}</span>
      <button class="btn sm" onclick="event.stopPropagation(); editLight(${id})" title="Configure" style="padding:2px">
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z"/><path d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6L13 13M3 13l1.4-1.4M11.6 4.4L13 3"/><circle cx="8" cy="8" r="2.5"/></svg>
      </button>
      <span class="light-power${on?' on':''}" tabindex="0" data-kb role="button" onclick="event.stopPropagation();toggleLight(${id})" title="${on?'Turn off':'Turn on'}"><svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M6 1.5v4"/><path d="M3.2 3.2a4.2 4.2 0 1 0 5.6 0"/></svg></span>
    </div>
    <div class="row2">
      <span class="info">${bri}%</span>
      <input type="range" min="0" max="254" value="${l.state?.bri||0}"
        oninput="onBriInput(this, ${id}, this.value)"
        onchange="onBriCommit(${id}, this.value)"
        ${on ? '' : 'disabled'}
        style="--thumb-color:${color}">
    </div>
  </div>`;
}

// Generated color palette scenes (client-side, work in any room).
// These are not stored on the bridge — they are applied by sending XY color
// values directly to each light in the target room, cycling through the palette.
// IDs are prefixed with "_pal_" to distinguish them from bridge scene IDs.
const PALETTE_SCENES = [
  { id: '_pal_sunset', name: 'Sunset', colors: [[0.65,0.32],[0.58,0.30],[0.52,0.38],[0.48,0.42],[0.55,0.35]] },
  { id: '_pal_redpurple', name: 'Red Purple', colors: [[0.68,0.28],[0.60,0.28],[0.50,0.25],[0.40,0.20],[0.65,0.30]] },
  { id: '_pal_ocean', name: 'Ocean', colors: [[0.15,0.20],[0.18,0.30],[0.20,0.40],[0.25,0.45],[0.16,0.25]] },
  { id: '_pal_forest', name: 'Forest', colors: [[0.20,0.45],[0.25,0.50],[0.30,0.55],[0.35,0.50],[0.22,0.40]] },
  { id: '_pal_fire', name: 'Fire', colors: [[0.70,0.30],[0.65,0.35],[0.58,0.40],[0.55,0.42],[0.68,0.32]] },
  { id: '_pal_lavender', name: 'Lavender', colors: [[0.30,0.20],[0.32,0.25],[0.35,0.30],[0.28,0.18],[0.33,0.28]] },
  { id: '_pal_gold', name: 'Gold', colors: [[0.50,0.45],[0.48,0.42],[0.52,0.48],[0.46,0.40],[0.50,0.44]] },
  { id: '_pal_rose', name: 'Rose', colors: [[0.50,0.35],[0.48,0.32],[0.52,0.38],[0.46,0.30],[0.50,0.36]] },
  { id: '_pal_cyan', name: 'Cyan', colors: [[0.15,0.30],[0.18,0.35],[0.20,0.40],[0.16,0.28],[0.17,0.33]] },
  { id: '_pal_warmwhite', name: 'Warm White', colors: [[0.45,0.40],[0.44,0.40],[0.46,0.41],[0.45,0.39],[0.44,0.41]] },
  { id: '_pal_coolwhite', name: 'Cool White', colors: [[0.32,0.33],[0.31,0.32],[0.33,0.34],[0.32,0.32],[0.31,0.33]] },
  { id: '_pal_rainbow', name: 'Rainbow', colors: [[0.68,0.30],[0.50,0.45],[0.20,0.45],[0.15,0.30],[0.30,0.20]] },
];

// Standard Hue built-in scene names. Used by classifyScene to identify
// scenes that ship with the bridge and are not user-created or app-created.
const BUILTIN_SCENES = new Set(['Relax','Read','Concentrate','Energize','Bright','Dimmed','Nightlight']);

// classifyScene: determines the category of a scene for visual differentiation.
// Returns one of: 'palette', 'builtin', 'he-effect', 'he-anim', 'custom'.
// Classification rules (checked in order):
//   1. ID starts with "_pal_" → palette (client-side generated)
//   2. appdata.data starts with "HE_" AND scene is in a resourcelink → he-anim
//   3. appdata.data starts with "HE_" (not in resourcelink) → he-effect
//   4. Name is in BUILTIN_SCENES → builtin
//   5. Scene is in a resourcelink (but no HE_ prefix) → he-anim
//   6. Otherwise → custom
// Note: appdata.app is unreliable ("no_app" for HE scenes) — use appdata.data.
function classifyScene(id, s) {
  if (id.startsWith('_pal_')) return 'palette';
  if (id.startsWith('_seq_')) return 'sequence';
  const data = s?.appdata?.data || '';
  if (data.startsWith('HE_')) {
    // Check if it's part of a resourcelink animation
    const rlSceneRefs = _rlSceneRefs || new Set();
    if (rlSceneRefs.has(id)) return 'he-anim';
    return 'he-effect';
  }
  if (BUILTIN_SCENES.has(s?.name)) return 'builtin';
  // Check resourcelink scenes
  const rlSceneRefs = _rlSceneRefs || new Set();
  if (rlSceneRefs.has(id)) return 'he-anim';
  return 'custom';
}

// KIND_LABELS: display text shown in each scene card's meta row.
const KIND_LABELS = {
  'palette': 'Local Scene',
  'builtin': 'Hue Scene',
  'he-effect': 'HE Effect',
  'he-anim': 'Animation',
  'custom': 'Bridge Scene',
  'sequence': 'Sequence',
};

// ─────────────────────────────────────────────────────────────
// Sequence cards: reusable named chains of scenes/palettes stored in
// localStorage. A Sequence of Bridge Scenes from the selected Room can be
// dragged onto a Switch button to assign the entire Cycle at once.
// IDs are prefixed with "_seq_" to distinguish from other scene types.
// ─────────────────────────────────────────────────────────────
const SEQ_KEY = 'hue_sequences';

function getSequences() {
  try { return JSON.parse(localStorage.getItem(SEQ_KEY)) || []; }
  catch { return []; }
}

function saveSequences(seqs) {
  localStorage.setItem(SEQ_KEY, JSON.stringify(seqs));
}

function saveSequenceDisplayOrder(seqs) {
  saveSequences(seqs);
  const order = loadOrder();
  if (!order.scenes_global) return;
  const ids = seqs.map(seq => seq.id);
  let next = 0;
  order.scenes_global = order.scenes_global.map(id => ids.includes(id) ? ids[next++] : id);
  saveOrder(order);
}

function getSequence(id) {
  return getSequences().find(s => s.id === id);
}

function saveSequence(seq) {
  const seqs = getSequences();
  const idx = seqs.findIndex(s => s.id === seq.id);
  if (idx >= 0) seqs[idx] = seq;
  else seqs.push(seq);
  saveSequences(seqs);
}

function deleteSequence(id) {
  const seqs = getSequences().filter(s => s.id !== id);
  saveSequences(seqs);
}

function createSequence(name, sceneIds) {
  const id = `_seq_${Date.now()}`;
  const seq = { id, name, sceneIds };
  saveSequence(seq);
  return seq;
}

// _rlSceneRefs: set of scene IDs referenced by resourcelinks.
// Rebuilt from state.resourcelinks after every state load (see loadState).
// Used by classifyScene to distinguish he-anim from he-effect scenes.
let _rlSceneRefs = new Set();
function rebuildRlSceneRefs() {
  _rlSceneRefs = new Set();
  for (const rl of Object.values(state.resourcelinks || {})) {
    for (const link of (rl.links || [])) {
      if (link.includes('/scenes/')) _rlSceneRefs.add(link.split('/scenes/')[1]);
    }
  }
}

// _rlAnimGroups: maps resourcelink ID -> { id, name, sceneIds, classid }.
// Rebuilt alongside _rlSceneRefs after every state load.
// Used to render animation group cards and play animations.
let _rlAnimGroups = [];
function rebuildRlAnimGroups() {
  _rlAnimGroups = [];
  const rls = state.resourcelinks || {};
  for (const [rlId, rl] of Object.entries(rls)) {
    const sceneIds = (rl.links || [])
      .filter(l => l.includes('/scenes/'))
      .map(l => l.split('/scenes/')[1]);
    if (sceneIds.length > 0) {
      _rlAnimGroups.push({
        id: rlId,
        name: rl.name || `Animation ${rlId}`,
        sceneIds,
        classid: rl.classid,
      });
    }
  }
}

// sceneToAnimGroup: finds the animation group a scene belongs to (if any).
function sceneToAnimGroup(sceneId) {
  return _rlAnimGroups.find(g => g.sceneIds.includes(sceneId));
}

// animGroupColors: builds a combined color preview from all scenes in a group.
// Each scene step shows its full lightstate colors as a horizontal band.
function animGroupColors(group) {
  const scenes = state.scenes || {};
  const bands = group.sceneIds.map(sid => {
    const s = scenes[sid];
    if (!s || !s.lightstates || !Object.keys(s.lightstates).length) {
      return `<div style="flex:1;min-width:0;height:100%;background:#1a1a2e"></div>`;
    }
    const entries = Object.entries(s.lightstates).slice(0, 12);
    if (!entries.length) return `<div style="flex:1;min-width:0;height:100%;background:#1a1a2e"></div>`;
    const segs = entries.map(([lid, st]) => {
      if (st.on === false) return `<div style="flex:1;min-width:0;background:#1a1a2e"></div>`;
      const bri = st.bri || 254;
      let color = '#fff';
      if (st.ct) {
        const rgb = ctToRgb(st.ct);
        const f = bri / 254;
        color = `rgb(${Math.round(rgb[0]*f)},${Math.round(rgb[1]*f)},${Math.round(rgb[2]*f)})`;
      } else if (st.xy) {
        const rgb = xyToRgb(st.xy[0], st.xy[1], bri);
        color = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
      } else if (st.hue != null) {
        const h = st.hue / 65535 * 360;
        const sat = (st.sat || 0) / 254 * 100;
        const lPct = bri / 254 * 50;
        color = `hsl(${h},${sat}%,${lPct}%)`;
      }
      return `<div style="flex:1;min-width:0;background:${color}"></div>`;
    }).join('');
    return `<div style="flex:1;display:flex;min-width:0;height:100%;overflow:hidden">${segs}</div>`;
  }).join('');
  return `<div class="anim-colors">${bands}</div>`;
}

// animGroupStepDots: small color dots for each step in the animation.
// Each dot shows the first lightstate color for that step (compact preview).
function animGroupStepDots(group) {
  const scenes = state.scenes || {};
  const dots = group.sceneIds.map(sid => {
    const s = scenes[sid];
    if (!s || !s.lightstates) return `<div class="step-dot" style="background:#333"></div>`;
    const entries = Object.entries(s.lightstates);
    if (!entries.length) return `<div class="step-dot" style="background:#333"></div>`;
    const [, st] = entries[0];
    if (!st.on) return `<div class="step-dot" style="background:#1a1a2e"></div>`;
    const bri = st.bri || 254;
    let color = '#fff';
    if (st.ct) {
      const rgb = ctToRgb(st.ct);
      const f = bri / 254;
      color = `rgb(${Math.round(rgb[0]*f)},${Math.round(rgb[1]*f)},${Math.round(rgb[2]*f)})`;
    } else if (st.xy) {
      const rgb = xyToRgb(st.xy[0], st.xy[1], bri);
      color = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    } else if (st.hue != null) {
      const h = st.hue / 65535 * 360;
      const sat = (st.sat || 0) / 254 * 100;
      const lPct = bri / 254 * 50;
      color = `hsl(${h},${sat}%,${lPct}%)`;
    }
    return `<div class="step-dot" style="background:${color}" title="${escapeHtml(s.name || sid)}"></div>`;
  }).join('');
  return `<div class="anim-steps">${dots}</div>`;
}

// _animTimers: tracks active animation intervals by group ID.
let _animTimers = {};

// animGroupCard: renders an animation group card for a room.
// Shows a combined color bar from all step scenes, step dots, the group name,
// and Play/Stop buttons. Clicking the card toggles playback.
function animGroupCard(group, gid) {
  const isPlaying = !!_animTimers[group.id];
  const scenes = state.scenes || {};
  const sceneList = group.sceneIds.map((sid, i) => {
    const s = scenes[sid];
    if (!s) return '';
    const colors = sceneColors(s);
    return `<div class="scene-card kind-he-anim" style="min-width:100px" tabindex="0" data-kb role="button" onclick="event.stopPropagation(); recallSceneToRoom('${sid}','${gid}')">
      <span class="kind-label"><span class="kind-dot"></span><span>Animation</span></span>
      ${colors}
      <div class="separator"></div>
      <span class="name" title="${escapeHtml(s.name||sid)}">${i + 1}. ${escapeHtml(s.name || sid)}</span>
      <div class="meta"><span class="muted">Step ${i + 1}/${group.sceneIds.length}</span></div>
    </div>`;
  }).join('');
  return `<div class="anim-group${isPlaying ? ' playing' : ''}" id="anim-group-${group.id}" tabindex="0" data-kb role="button" onclick="toggleAnimGroup('${group.id}', '${gid}')">
    <span class="kind-label" style="font-size:9px;color:var(--text-dim);font-weight:600;text-transform:uppercase;letter-spacing:0.3px;margin-bottom:2px;display:flex;align-items:center;gap:0"><span class="kind-dot" style="background:#f6b26b"></span><span style="margin-left:6px">Animation</span></span>
    ${animGroupColors(group)}
    <div class="anim-sep"></div>
    <span class="anim-name" title="${escapeHtml(group.name)}">${escapeHtml(group.name)}</span>
    <div class="anim-meta">
      <span class="muted">HE Animation</span>
      <span class="muted">${group.sceneIds.length} steps</span>
    </div>
    <div class="anim-actions" onclick="event.stopPropagation()">
      <button class="btn sm ${isPlaying ? 'danger' : 'primary'}" onclick="${isPlaying ? `stopAnimation('${group.id}')` : `playAnimation('${group.id}', '${gid}')`}">${isPlaying ? 'Stop' : 'Play'}</button>
      <button class="btn sm" onclick="expandAnimGroup('${group.id}')">Steps</button>
    </div>
    <div class="anim-step-list" id="anim-steps-${group.id}" style="display:none;margin-top:6px">
      <div class="scene-grid" style="grid-template-columns:repeat(auto-fill,minmax(100px,1fr))">${sceneList}</div>
    </div>
  </div>`;
}

function expandAnimGroup(groupId) {
  const el = document.getElementById(`anim-steps-${groupId}`);
  if (el) el.style.display = el.style.display === 'none' ? '' : 'none';
}

function toggleAnimGroup(groupId, gid) {
  if (_animTimers[groupId]) stopAnimation(groupId);
  else playAnimation(groupId, gid);
}

// playAnimation: cycles through the scenes in an animation group, recalling
// each one in sequence with a configurable interval. Uses the group's
// scenes' original group for recall, or the specified gid as fallback.
// Clears any previously selected scene/palette for the room.
function playAnimation(groupId, gid) {
  const group = _rlAnimGroups.find(g => g.id === groupId);
  if (!group || group.sceneIds.length === 0) return;
  // Stop all other HE animations and client-side cycles for this room
  stopAnimationsForRoom(gid);
  for (const otherId of Object.keys(_animTimers)) {
    if (otherId !== groupId) stopAnimation(otherId);
  }
  delete _selectedScenes[gid];
  let step = 0;
  const interval = 3000; // 3 seconds per step
  const recallStep = async () => {
    const sid = group.sceneIds[step % group.sceneIds.length];
    const s = state.scenes?.[sid];
    if (s) {
      await recallSceneToRoom(sid, gid);
    }
    step++;
  };
  recallStep();
  _animTimers[groupId] = setInterval(recallStep, interval);
  renderTab();
}

function stopAnimation(groupId) {
  if (_animTimers[groupId]) {
    clearInterval(_animTimers[groupId]);
    delete _animTimers[groupId];
    renderTab();
  }
}

// renderRoomSelector: renders a row of selectable room cards (radio-button style).
// Clicking a room sets _selectedRoom and re-renders.
function renderRoomSelector() {
  const groups = state.groups || {};
  const realGroups = Object.entries(groups).filter(([_, g]) => g.type !== 'Entertainment');
  if (!realGroups.length) return '';
  if (_selectedRoom === null || !groups[_selectedRoom]) {
    _selectedRoom = realGroups[0][0];
  }
  const buttons = realGroups.map(([gid, g]) => {
    const lights = g.lights || [];
    const onCount = lights.filter(lid => state.lights?.[lid]?.state?.on).length;
    const dots = lights.map(lid => {
      const light = state.lights?.[lid];
      const on = !!light?.state?.on;
      return `<span class="room-light-dot${on ? ' on' : ''}" style="${light ? `background:${lightColor(light)}` : ''}" title="${escapeHtml(light?.name || `Light ${lid}`)}: ${on ? 'on' : 'off'}" aria-hidden="true"></span>`;
    }).join('');
    const selected = String(_selectedRoom) === String(gid);
    return `<button type="button" class="room-pick${selected ? ' selected' : ''}" data-room-id="${gid}" aria-pressed="${selected}" onclick="selectRoom('${gid}')">
      <span class="room-pick-name">${escapeHtml(g.name)}</span>
      <span class="room-pick-side">
        <span class="room-pick-count">${onCount}/${lights.length} ${g.type === 'Entertainment' ? 'area' : 'room'}</span>
        <span class="room-pick-dots" role="img" aria-label="${onCount} of ${lights.length} lights on">${dots}</span>
        <span class="room-pick-power${onCount ? ' on' : ''}" role="button" tabindex="0" data-kb title="${onCount ? 'Turn room off' : 'Turn room on'}" onclick="event.stopPropagation();setGroup('${gid}',{on:${onCount === 0}})"><svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M6 1.5v4"/><path d="M3.2 3.2a4.2 4.2 0 1 0 5.6 0"/></svg></span>
      </span>
    </button>`;
  }).join('');
  return `<div class="room-selector">${buttons}<button type="button" class="room-pick room-pick-add" onclick="createGroup()"><span class="room-pick-name">+</span></button></div>`;
}

function selectRoom(gid) {
  _selectedRoom = gid;
  renderTab();
}

let _groupBriTimer = null;
async function setGroupBri(gid, val) {
  const bri = parseInt(val);
  clearTimeout(_groupBriTimer);
  _groupBriTimer = setTimeout(async () => {
    await v1Put(`groups/${gid}/action`, { bri, on: true });
    const g = state.groups?.[gid];
    if (g) for (const lid of (g.lights||[])) {
      if (state.lights?.[lid]?.state) {
        state.lights[lid].state.bri = bri;
        state.lights[lid].state.on = true;
      }
    }
    updateLocalState({});
  }, 150);
}

// deleteHeEffectScenes: removes all HE Effect scenes from the bridge.
// These are standalone Hue Essentials effect scenes not part of any
// resourcelink animation group. They clutter the scene list and are
// typically not needed once the animation groups are set up.
async function deleteHeEffectScenes() {
  const scenes = state.scenes || {};
  const heEffectIds = [];
  for (const [sid, s] of Object.entries(scenes)) {
    if (classifyScene(sid, s) === 'he-effect') heEffectIds.push(sid);
  }
  if (!heEffectIds.length) {
    showToast('No HE Effect scenes found on the bridge.', 'idle');
    return;
  }
  const names = heEffectIds.map(sid => `- ${scenes[sid].name || sid}`).join('\n');
  if (!(await confirmDialog(`Delete ${heEffectIds.length} HE Effect scene(s) from the bridge?\n\n${names}`))) return;
  showToast(`Deleting ${heEffectIds.length} scene(s)...`, 'saving');
  let deleted = 0;
  for (const sid of heEffectIds) {
    try { await v1Delete(`scenes/${sid}`); delete state.scenes[sid]; deleted++; }
    catch (e) { console.warn(`Failed to delete scene ${sid}:`, e); }
  }
  commitState();
  showToast(`Deleted ${deleted} HE Effect scene(s).`, 'done');
}

// builtinSceneForRoom: finds the builtin scene variant that belongs to the
// selected room. The bridge creates one GroupScene per room for each builtin
// name (Relax, Read, etc.), so we match by name + group.
function builtinSceneForRoom(name, gid) {
  const scenes = state.scenes || {};
  for (const [sid, s] of Object.entries(scenes)) {
    if (s.name === name && String(s.group) === String(gid)) return sid;
  }
  // Fallback: first scene with that name
  for (const [sid, s] of Object.entries(scenes)) {
    if (s.name === name) return sid;
  }
  return null;
}

// renderScenes: builds a single global scene grid that applies to _selectedRoom.
// Combines palette scenes and bridge scenes into one ordered list.
// Builtin scenes are deduplicated by name (one card per name, not one per room).
// Order is persisted globally in localStorage (ORDER_KEY.scenes_global).
function renderScenes() {
  const gid = _selectedRoom;
  if (!gid) return '';
  const order = loadOrder();
  const savedSceneOrder = order.scenes_global;
  const palIds = PALETTE_SCENES.map(p => p.id);
  const scenes = state.scenes || {};
  const animSceneIds = new Set(_rlAnimGroups.flatMap(g => g.sceneIds));

  // Deduplicate builtin scenes: keep one per name, prefer the one matching gid
  const seenBuiltinNames = new Set();
  const dedupedBridgeIds = [];
  for (const sid of Object.keys(scenes)) {
    if (animSceneIds.has(sid)) continue;
    const s = scenes[sid];
    const kind = classifyScene(sid, s);
    if (kind === 'he-effect') continue; // skip HE Effect scenes
    if (kind === 'builtin') {
      if (seenBuiltinNames.has(s.name)) continue;
      seenBuiltinNames.add(s.name);
      const roomMatch = builtinSceneForRoom(s.name, gid);
      dedupedBridgeIds.push(roomMatch || sid);
    } else {
      dedupedBridgeIds.push(sid);
    }
  }
  // Order: Hue (builtin) first, then Bridge Scene (custom), then Local Scene (palette)
  const builtinIds = [];
  const otherIds = [];
  for (const id of dedupedBridgeIds) {
    const s = scenes[id];
    if (s && classifyScene(id, s) === 'builtin') builtinIds.push(id);
    else otherIds.push(id);
  }
  const seqs = getSequences();
  const seqIds = seqs.map(s => s.id);
  const allIds = [...builtinIds, ...otherIds, ...palIds, ...seqIds];
  let orderedIds;
  if (savedSceneOrder) {
    const known = new Set(allIds);
    // Filter saved order, but also check by name for builtin dedup
    const orderedBuiltinNames = new Set();
    orderedIds = savedSceneOrder.map(id => {
      if (id.startsWith('_pal_') || id.startsWith('_seq_')) return known.has(id) ? id : null;
      const s = scenes[id];
      if (!s || classifyScene(id, s) === 'he-effect') return null;
      if (classifyScene(id, s) === 'builtin') {
        // Accept if this is the first builtin with this name in the list
        if (orderedBuiltinNames.has(s.name)) return null;
        orderedBuiltinNames.add(s.name);
        return builtinSceneForRoom(s.name, gid);
      }
      return known.has(id) ? id : null;
    }).filter(Boolean);
    for (const id of allIds) if (!orderedIds.includes(id)) orderedIds.push(id);
  } else {
    orderedIds = allIds;
  }
  const cards = orderedIds.map(id => {
    if (id.startsWith('_pal_')) {
      const p = PALETTE_SCENES.find(p => p.id === id);
      return p ? sceneCardForPalette(p, gid) : '';
    }
    if (id.startsWith('_seq_')) {
      const seq = seqs.find(s => s.id === id);
      return seq ? sceneCardForSequence(seq, gid) : '';
    }
    if (animSceneIds.has(id)) return '';
    const s = scenes[id];
    return s ? sceneCardForRoom(id, s, gid) : '';
  }).join('');
  const animCards = _rlAnimGroups.map(g => animGroupCard(g, gid)).join('');
  const grid = `<div class="scene-grid" data-scene-grid="global">${cards}</div>`;
  if (!animCards) return `<div style="margin-top:8px">${grid}</div>`;
  // Split ratio persists as the left column's share of the row.
  const split = parseFloat(localStorage.getItem('hue_scenes_split'));
  const f = isNaN(split) ? 0.636 : Math.min(0.8, Math.max(0.2, split));
  return `<div class="scenes-anims" style="--sa-l:${f}fr;--sa-r:${(1 - f).toFixed(3)}fr">
    <div>${grid}</div>
    <div class="col-split" data-col-split title="Drag to resize"></div>
    <div><div class="anim-grid">${animCards}</div></div>
  </div>`;
}

// sceneCardForPalette: renders a palette scene card.
// Color bar shows the palette's colors; separator line below; name and
// animate toggle in meta row. Clicking applies the palette to the room.
function sceneCardForPalette(p, gid) {
  const segs = p.colors.map(c => {
    const rgb = xyToRgb(c[0], c[1], 180);
    return `<div class="seg" style="background:rgb(${rgb[0]},${rgb[1]},${rgb[2]})"></div>`;
  }).join('');
  const animKey = `pal_${p.id}_${gid}`;
  const isAnim = !!_animations[animKey];
  const selected = _selectedScenes[gid] === p.id;
  const kind = 'palette';
  return `<div class="scene-card draggable kind-${kind}${selected?' selected':''}" draggable="true" data-scene-id="${p.id}" tabindex="0" data-kb role="button" onclick="applyPalette('${p.id}','${gid}')">
    <span class="kind-label"><span class="kind-dot"></span><span>${KIND_LABELS[kind]}</span></span>
    <div class="colors">${segs}</div>
    <span class="name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>
    <div class="meta">
      <button type="button" class="cycle-toggle${isAnim?' on':''}" aria-pressed="${isAnim}" onclick="event.stopPropagation(); toggleAnimation('${animKey}','pal','${p.id}','${gid}')" title="${isAnim?'Stop':'Start'} browser colour cycle (every 2s) - runs in this tab only, stops when it closes">&#x21BB; Cycle</button>
    </div>
  </div>`;
}

// sceneCardForSequence: renders a sequence card showing a combined color bar
// from all member Scenes/Palettes. Draggable onto Switch buttons when the
// steps are Bridge Scenes for that Room. Clicking applies the first step.
function sceneCardForSequence(seq, gid) {
  const kind = 'sequence';
  // Build a combined color bar: each member scene contributes its color segments
  const segs = (seq.sceneIds || []).map(sid => {
    if (sid.startsWith('_pal_')) {
      const pal = PALETTE_SCENES.find(p => p.id === sid);
      if (!pal) return '';
      // Use first color of palette as a single segment
      const rgb = xyToRgb(pal.colors[0][0], pal.colors[0][1], 180);
      return `<div class="seg" style="background:rgb(${rgb[0]},${rgb[1]},${rgb[2]})" title="${escapeHtml(pal.name)}"></div>`;
    }
    const s = state.scenes?.[sid];
    if (!s || !s.lightstates) return '';
    const entries = Object.entries(s.lightstates);
    if (!entries.length) return '';
    // Use first light's color as representative
    const [, st] = entries[0];
    if (!st.on) return `<div class="seg off" title="${escapeHtml(s.name)}"></div>`;
    const bri = st.bri || 254;
    let color = '#fff';
    if (st.ct) {
      const rgb = ctToRgb(st.ct);
      const f = bri / 254;
      color = `rgb(${Math.round(rgb[0]*f)},${Math.round(rgb[1]*f)},${Math.round(rgb[2]*f)})`;
    } else if (st.xy) {
      const rgb = xyToRgb(st.xy[0], st.xy[1], bri);
      color = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    } else if (st.hue != null) {
      const h = st.hue / 65535 * 360;
      const sat = (st.sat || 0) / 254 * 100;
      const lPct = bri / 254 * 50;
      color = `hsl(${h},${sat}%,${lPct}%)`;
    }
    return `<div class="seg" style="background:${color}" title="${escapeHtml(s.name)}"></div>`;
  }).join('');
  const selected = _selectedScenes[gid] === seq.id;
  const stepCount = (seq.sceneIds || []).length;
  return `<div class="scene-card draggable kind-${kind}${selected?' selected':''}" draggable="true" data-scene-id="${seq.id}" tabindex="0" data-kb role="button" onclick="applySequence('${seq.id}','${gid}')">
    <span class="kind-label"><span class="kind-dot"></span><span>${KIND_LABELS[kind]} &middot; ${stepCount} steps</span></span>
    <div class="colors">${segs}</div>
    <span class="name" title="${escapeHtml(seq.name)}">${escapeHtml(seq.name)}</span>
    <div class="meta">
      <button class="btn sm" style="padding:1px 6px;font-size:9px" onclick="event.stopPropagation(); editSequence('${seq.id}')">Edit</button>
      <button class="btn sm danger" style="padding:1px 6px;font-size:9px;margin-left:auto" onclick="event.stopPropagation(); deleteSequencePrompt('${seq.id}')">Del</button>
    </div>
  </div>`;
}

// applySequence: applies the first scene in a sequence to the room.
// The full sequence is meant for remote button cycling, not direct playback.
async function applySequence(seqId, gid) {
  const seq = getSequence(seqId);
  if (!seq || !seq.sceneIds?.length) return;
  const firstId = seq.sceneIds[0];
  if (firstId.startsWith('_pal_')) {
    await applyPalette(firstId, gid);
  } else {
    await recallSceneToRoom(firstId, gid);
  }
}

// editSequence: opens a dialog to create/edit a sequence.
// seedIds pre-fills the step list (scene dropped onto the shelf strip).
// Scenes are added by clicking cards in the swatch picker - click again
// to remove a step.
function editSequence(seqId, seedIds = null) {
  const seq = seqId ? getSequence(seqId) : null;
  const name = seq?.name || '';
  const sceneIds = seq?.sceneIds || [];
  _seqEditIds = [...sceneIds, ...(seedIds || [])];

  showDialog(`
    <h2>${seq ? 'Edit' : 'Create'} Sequence</h2>
    <div class="form-row">
      <label>Name</label>
      <input type="text" id="seq-name" value="${name}" placeholder="e.g. Warm Cycle">
    </div>
    <div class="form-row">
      <label>Scenes in sequence (in cycle order)</label>
      <p class="muted">Click a scene below to add it; drag steps to reorder. Switch buttons accept bridge scenes from the selected room, not local palettes.</p>
      <div class="cycle-list" id="seq-scenes"></div>
    </div>
    <div class="muted" style="font-size:9px;margin:4px 0 2px">Click to add a step:</div>
    <div id="seq-picker">${seqScenePickerHtml()}</div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="seqSave('${seqId || ''}')">Save</button>
    </div>
  `);
  seqRenderEditList();
  initSequenceStepDrag();
}

// seqScenePickerHtml: grouped mini-scene-card picker for the sequence
// editor. Palettes appear as a "Local Scenes" group first; builtin
// scenes are deduplicated by name (preferring the selected room's
// variant). Cards already in the sequence are dimmed.
function seqScenePickerHtml() {
  const scenes = state.scenes || {};
  const groups = state.groups || {};
  const byGroup = { '': PALETTE_SCENES.map(p => [p.id, { name: p.name }]) };
  const seenBuiltin = new Set();
  for (const [sid, sc] of Object.entries(scenes)) {
    const kind = classifyScene(sid, sc);
    if (kind === 'he-effect') continue;
    if (kind === 'builtin') {
      if (seenBuiltin.has(sc.name)) continue;
      seenBuiltin.add(sc.name);
      const roomId = _selectedRoom ? builtinSceneForRoom(sc.name, _selectedRoom) : null;
      const useId = roomId || sid;
      const useScene = scenes[useId] || sc;
      (byGroup[useScene.group || ''] ||= []).push([useId, useScene]);
      continue;
    }
    (byGroup[sc.group || ''] ||= []).push([sid, sc]);
  }
  const sections = Object.entries(byGroup)
    .filter(([, list]) => list.length)
    .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : (groups[a]?.name || 'zz').localeCompare(groups[b]?.name || 'zz')))
    .map(([gid, list]) => {
      const gname = gid === '' ? 'Local Scenes' : (groups[gid]?.name || `Group ${gid}`);
      const cards = list.map(([sid]) => {
        const inSeq = _seqEditIds.includes(sid);
        return `<span class="picker-card${inSeq ? ' in-cycle' : ''}" tabindex="0" data-kb role="button" data-sid="${sid}" onclick="seqToggleScene('${sid}')">${miniSceneCard(sid)}</span>`;
      }).join('');
      return `<div class="picker-group">${escapeHtml(gname)}</div>${cards}`;
    }).join('');
  return `<div class="scene-picker">${sections || '<p class="muted">No scenes</p>'}</div>`;
}

function seqToggleScene(sid) {
  if (!_seqEditIds) _seqEditIds = [];
  const idx = _seqEditIds.indexOf(sid);
  if (idx >= 0) _seqEditIds.splice(idx, 1);
  else _seqEditIds.push(sid);
  seqRenderEditList();
  const picker = document.getElementById('seq-picker');
  if (picker) picker.innerHTML = seqScenePickerHtml();
}

function initSequenceStepDrag() {
  const list = document.getElementById('seq-scenes');
  let from = null;
  list.addEventListener('dragstart', e => {
    const item = e.target.closest('.sequence-step');
    if (!item) return;
    from = Number(item.dataset.seqIdx);
    e.dataTransfer.setData('text/plain', String(from));
    e.dataTransfer.effectAllowed = 'move';
  });
  list.addEventListener('dragover', e => {
    if (from === null) return;
    const item = e.target.closest('.sequence-step');
    if (!item) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    list.querySelectorAll('.drag-over').forEach(step => step.classList.remove('drag-over'));
    item.classList.add('drag-over');
  });
  list.addEventListener('drop', e => {
    const item = e.target.closest('.sequence-step');
    if (from === null || !item) return;
    e.preventDefault();
    const to = Number(item.dataset.seqIdx);
    if (to !== from) {
      _seqEditIds.splice(to, 0, _seqEditIds.splice(from, 1)[0]);
      seqRenderEditList();
    }
    from = null;
  });
  list.addEventListener('dragend', () => {
    from = null;
    list.querySelectorAll('.drag-over').forEach(step => step.classList.remove('drag-over'));
  });
}

function seqRemoveScene(idx) {
  _seqEditIds = _seqEditIds || [];
  _seqEditIds.splice(idx, 1);
  seqRenderEditList();
}

function seqRenderEditList() {
  const scenes = state.scenes || {};
  const container = document.getElementById('seq-scenes');
  if (!container) return;
  if (!_seqEditIds || !_seqEditIds.length) {
    container.innerHTML = '<p class="muted">No scenes yet. Add some below.</p>';
    return;
  }
  container.innerHTML = _seqEditIds.map((sid, idx) => {
    const sname = sid.startsWith('_pal_')
      ? PALETTE_SCENES.find(p => p.id === sid)?.name || sid
      : scenes[sid]?.name || sid;
    return `<div class="cycle-list-item sequence-step" draggable="true" data-seq-idx="${idx}">
      <span class="muted">${idx + 1}.</span>
      <span class="pill">${sname}</span>
      <span class="cycle-remove" tabindex="0" data-kb role="button" onclick="seqRemoveScene(${idx})" style="cursor:pointer;color:var(--danger)">&times;</span>
    </div>`;
  }).join('');
}

function seqSave(existingId) {
  const name = document.getElementById('seq-name').value.trim();
  if (!name) return;
  const sceneIds = _seqEditIds || [];
  if (!sceneIds.length) return;
  if (existingId) {
    const seq = getSequence(existingId);
    if (seq) {
      seq.name = name;
      seq.sceneIds = sceneIds;
      saveSequence(seq);
    }
  } else {
    createSequence(name, sceneIds);
  }
  _seqEditIds = null;
  closeDialog();
  renderTab();
}

function deleteSequencePrompt(id) {
  const seq = getSequence(id);
  if (!seq) return;
  const seqs = getSequences();
  const idx = seqs.findIndex(s => s.id === id);
  seqs.splice(idx, 1);
  saveSequences(seqs);
  renderTab();
  showToast(`Sequence "${seq.name}" deleted.`, 'done', UNDO_MS, {
    label: 'Undo',
    fn: () => {
      const cur = getSequences();
      cur.splice(Math.min(idx, cur.length), 0, seq);
      saveSequences(cur);
      renderTab();
    },
  });
}

let _seqEditIds = null;
// cycling through the palette colors. Updates local state optimistically.
async function applyPalette(palId, gid) {
  const pal = PALETTE_SCENES.find(p => p.id === palId);
  if (!pal) return;
  const g = state.groups?.[gid];
  if (!g) return;
  const lights = g.lights || [];
  for (let i = 0; i < lights.length; i++) {
    const c = pal.colors[i % pal.colors.length];
    const ls = { on: true, bri: 180, xy: c };
    await v1Put(`lights/${lights[i]}/state`, ls);
    if (state.lights?.[lights[i]]?.state) {
      state.lights[lights[i]].state.on = true;
      state.lights[lights[i]].state.bri = 180;
      state.lights[lights[i]].state.xy = c;
      state.lights[lights[i]].state.colormode = 'xy';
    }
  }
  stopAnimationsForRoom(gid);
  _selectedScenes[gid] = palId;
  updateLocalState({});
}

// sceneCardForRoom: renders a bridge scene card for a room.
// Shows the scene's lightstate colors as a bar, a 1px separator, the name,
// and the category label + animate toggle. Clicking recalls the scene to
// the room (applies lightstates to matching lights).
function sceneCardForRoom(id, s, gid) {
  const kind = classifyScene(id, s);
  // For builtin scenes, use the room-matching variant for color preview
  let displayScene = s;
  if (kind === 'builtin' && BUILTIN_SCENES.has(s.name) && String(s.group) !== String(gid)) {
    const roomSceneId = builtinSceneForRoom(s.name, gid);
    if (roomSceneId) displayScene = state.scenes?.[roomSceneId] || s;
  }
  const animKey = `scene_${id}_${gid}`;
  const isAnim = !!_animations[animKey];
  const selected = _selectedScenes[gid] === id;
  return `<div class="scene-card draggable kind-${kind}${selected?' selected':''}" draggable="true" data-scene-id="${id}" tabindex="0" data-kb role="button" onclick="recallSceneToRoom('${id}','${gid}')">
    <span class="kind-label"><span class="kind-dot"></span><span>${KIND_LABELS[kind] || 'Scene'}</span></span>
    ${sceneColors(displayScene)}
    <span class="name" title="${escapeHtml(s.name||'?')}">${escapeHtml(s.name || '?')}</span>
    <div class="meta">
      <button type="button" class="edit-toggle" onclick="event.stopPropagation(); editSceneLights('${id}')" title="Edit stored per-light states">Edit</button>
      <button type="button" class="cycle-toggle${isAnim?' on':''}" aria-pressed="${isAnim}" onclick="event.stopPropagation(); toggleAnimation('${animKey}','scene','${id}','${gid}')" title="${isAnim?'Stop':'Start'} browser colour cycle (every 2s) - runs in this tab only, stops when it closes">&#x21BB; Cycle</button>
    </div>
  </div>`;
}

// recallSceneToRoom: applies a bridge scene's lightstates to a room's lights.
// Unlike recallScene (which uses the scene's original group), this applies
// lightstates to whichever lights in the target room have matching entries.
// Updates local state optimistically and marks the scene as selected.
async function recallSceneToRoom(sceneId, gid) {
  let s = state.scenes[sceneId];
  if (!s) return;
  // For builtin scenes, find the variant that belongs to the selected room.
  // The bridge creates one GroupScene per room for each builtin name.
  if (BUILTIN_SCENES.has(s.name) && String(s.group) !== String(gid)) {
    const roomSceneId = builtinSceneForRoom(s.name, gid);
    if (roomSceneId && roomSceneId !== sceneId) {
      sceneId = roomSceneId;
      s = state.scenes[sceneId];
    }
  }
  const g = state.groups[gid];
  if (!g) return;
  const lightstates = s.lightstates || {};
  let applied = 0;
  await Promise.all((g.lights||[]).map(async lid => {
    const ls = lightstates[lid];
    if (!ls) return;
    await v1Put(`lights/${lid}/state`, ls);
    if (state.lights?.[lid]?.state) {
      state.lights[lid].state.on = ls.on ?? true;
      if (ls.bri != null) state.lights[lid].state.bri = ls.bri;
      if (ls.xy) state.lights[lid].state.xy = ls.xy;
      if (ls.ct) state.lights[lid].state.ct = ls.ct;
      if (ls.hue != null) state.lights[lid].state.hue = ls.hue;
      if (ls.sat != null) state.lights[lid].state.sat = ls.sat;
    }
    applied++;
  }));
  // Fallback: if no lightstates matched the room's lights, extract the scene's
  // unique colors and apply them per-light (same approach as getSceneColors
  // uses for animations). This handles scenes whose lightstates are keyed to
  // lights from a different group — the bridge's native scene recall won't
  // work cross-group, so we apply colors directly.
  if (applied === 0) {
    const colors = getSceneColors(`scene_${sceneId}_${gid}`, 'scene', sceneId, gid);
    const lights = g.lights || [];
    await Promise.all(lights.map(async (lid, i) => {
      const c = colors[i % colors.length];
      if (!c) return;
      const body = { on: true, bri: c.bri };
      if (c.ct) body.ct = c.ct;
      else if (c.hue != null) { body.hue = c.hue; body.sat = c.sat || 254; }
      else body.xy = c.xy;
      await v1Put(`lights/${lid}/state`, body);
      if (state.lights?.[lid]?.state) {
        state.lights[lid].state.on = true;
        state.lights[lid].state.bri = c.bri;
        if (c.ct) state.lights[lid].state.ct = c.ct;
        else if (c.hue != null) { state.lights[lid].state.hue = c.hue; state.lights[lid].state.sat = c.sat || 254; }
        else state.lights[lid].state.xy = c.xy;
        state.lights[lid].state.colormode = c.ct ? 'ct' : (c.hue != null ? 'hs' : 'xy');
      }
    }));
  }
  stopAnimationsForRoom(gid);
  _selectedScenes[gid] = sceneId;
  updateLocalState({});
}

// ─────────────────────────────────────────────────────────────
// Scene lightstate editor.
// Edits the per-light states stored inside a scene on the bridge
// (PUT scenes/{id}/lightstates/{lid}) without recalling it — on, bri,
// and ct when the stored state has one. "Use live" copies a light's
// current state into the row so a tweaked room can be captured.
// ─────────────────────────────────────────────────────────────
let _sceneEdit = null; // { sceneId, edits: { lid: {on,bri,ct?} } }

function editSceneLights(sceneId) {
  const s = state.scenes[sceneId];
  if (!s) return;
  const lightstates = s.lightstates || {};
  const lids = Object.keys(lightstates);
  if (!lids.length) {
    showToast('Lightstates not loaded yet for this scene — they fetch progressively after load.', 'error');
    return;
  }
  _sceneEdit = { sceneId, edits: {} };
  const rows = lids.map(lid => {
    const ls = lightstates[lid];
    const l = state.lights[lid] || {};
    _sceneEdit.edits[lid] = { on: ls.on ?? true, bri: ls.bri ?? 254 };
    if (ls.ct != null) _sceneEdit.edits[lid].ct = ls.ct;
    const hasCt = ls.ct != null || l.capabilities?.control?.ct != null;
    return `<div class="se-row" data-lid="${lid}">
      <span class="se-name" title="${escapeHtml(l.name || 'Light ' + lid)}">${escapeHtml(l.name || 'Light ' + lid)}</span>
      <label class="muted" style="white-space:nowrap"><input type="checkbox" class="se-on" ${(ls.on ?? true) ? 'checked' : ''} onchange="seUpdate('${lid}')"> on</label>
      <input type="range" class="se-bri" min="0" max="254" value="${ls.bri ?? 254}" oninput="seUpdate('${lid}')" title="Brightness">
      ${hasCt ? `<input type="range" class="se-ct" min="153" max="500" value="${ls.ct ?? 366}" oninput="seUpdate('${lid}')" title="Colour temperature (mirek)">` : ''}
      <button class="btn sm" onclick="seUseLive('${lid}')" title="Copy this light's current state">Use live</button>
    </div>`;
  }).join('');
  showDialog(`
    <h2>Edit lightstates — ${escapeHtml(s.name || sceneId)}</h2>
    <p class="muted" style="margin-bottom:10px">Writes to the scene stored on the bridge; the room's current state is not touched.</p>
    <div class="se-list">${rows}</div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="saveSceneLightstates('${sceneId}')">Save</button>
    </div>
  `);
}

function seUpdate(lid) {
  const row = document.querySelector(`.se-row[data-lid="${lid}"]`);
  if (!row || !_sceneEdit) return;
  _sceneEdit.edits[lid].on = row.querySelector('.se-on').checked;
  _sceneEdit.edits[lid].bri = parseInt(row.querySelector('.se-bri').value);
  const ct = row.querySelector('.se-ct');
  if (ct) _sceneEdit.edits[lid].ct = parseInt(ct.value);
}

function seUseLive(lid) {
  const live = state.lights?.[lid]?.state;
  const row = document.querySelector(`.se-row[data-lid="${lid}"]`);
  if (!live || !row || !_sceneEdit) return;
  const edit = _sceneEdit.edits[lid];
  edit.on = live.on ?? true;
  edit.bri = live.bri ?? 254;
  row.querySelector('.se-on').checked = edit.on;
  row.querySelector('.se-bri').value = edit.bri;
  const ct = row.querySelector('.se-ct');
  if (ct && live.ct != null) { edit.ct = live.ct; ct.value = live.ct; }
}

async function saveSceneLightstates(sceneId) {
  if (!_sceneEdit) return;
  const edits = _sceneEdit.edits;
  const lids = Object.keys(edits);
  showToast(`Saving ${lids.length} lightstate(s) to scene...`, 'saving');
  const results = await Promise.allSettled(
    lids.map(lid => v1Put(`scenes/${sceneId}/lightstates/${lid}`, edits[lid]))
  );
  const failures = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') failures.push(lids[i]);
    else Object.assign(state.scenes[sceneId].lightstates[lids[i]], edits[lids[i]]);
  });
  _sceneEdit = null;
  closeDialog();
  commitState();
  if (failures.length) showError(new Error(`Failed to save lightstate(s) for light(s): ${failures.join(', ')}`));
  else showToast(`Saved ${lids.length} lightstate(s).`, 'done');
}

// ─────────────────────────────────────────────────────────────
// Client-side scene animation.
// Cycles through a scene's/palette's colors by rotating the color offset
// across the room's lights at ANIM_INTERVAL ms. This is a lightweight
// client-side animation that sends direct light state commands — it does
// not use the Hue Entertainment API. Intended for simple effects; dynamic
// effects should eventually move to Home Assistant + Entertainment API.
// ─────────────────────────────────────────────────────────────
const _animations = {};
const _selectedScenes = {}; // gid -> sceneId
const ANIM_INTERVAL = 2000; // ms between steps

function getSceneColors(key, type, id, gid) {
  const g = state.groups?.[gid];
  if (!g) return [];
  const lights = g.lights || [];
  if (type === 'pal') {
    const pal = PALETTE_SCENES.find(p => p.id === id);
    if (!pal) return [];
    return lights.map((_, i) => ({ xy: pal.colors[i % pal.colors.length], bri: 180 }));
  }
  if (type === 'scene') {
    let s = state.scenes?.[id];
    if (!s) return [];
    // For builtin scenes, use the variant belonging to this room
    if (BUILTIN_SCENES.has(s.name) && String(s.group) !== String(gid)) {
      const roomSceneId = builtinSceneForRoom(s.name, gid);
      if (roomSceneId) s = state.scenes?.[roomSceneId];
      if (!s) return [];
    }
    const ls = s.lightstates || {};
    const entries = Object.entries(ls);
    if (!entries.length) return [];

    // If the scene has lightstates for all (or most) lights in the room,
    // use per-light states directly. Otherwise, extract the unique colors
    // and cycle them across all lights (like palette scenes do).
    const roomLightIds = new Set(lights);
    const matchedCount = entries.filter(([lid]) => roomLightIds.has(lid)).length;

    if (matchedCount >= lights.length) {
      // Per-light states: each light gets its own state from the scene
      return lights.map(lid => {
        const st = ls[lid];
        if (!st) return { xy: [0.4, 0.4], bri: 180 };
        return { xy: st.xy || [0.4, 0.4], bri: st.bri || 180, ct: st.ct, hue: st.hue, sat: st.sat };
      });
    }

    // Few lightstates: extract unique colors and cycle across all lights
    const uniqueColors = [];
    const seen = new Set();
    for (const [, st] of entries) {
      if (!st.on) continue;
      const key = `${st.xy?.[0]},${st.xy?.[1]},${st.ct},${st.hue},${st.sat},${st.bri}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueColors.push({ xy: st.xy || [0.4, 0.4], bri: st.bri || 180, ct: st.ct, hue: st.hue, sat: st.sat });
      }
    }
    if (!uniqueColors.length) return [];
    return lights.map((_, i) => uniqueColors[i % uniqueColors.length]);
  }
  return [];
}

function toggleAnimation(key, type, id, gid) {
  if (_animations[key]) {
    clearInterval(_animations[key].timer);
    delete _animations[key];
    renderTab();
  } else {
    const colors = getSceneColors(key, type, id, gid);
    if (!colors.length) return;
    const g = state.groups?.[gid];
    const lights = g?.lights || [];
    let step = 0;
    let tickBusy = false; // skip a tick if the previous one is still awaiting bridge calls
    const tick = async () => {
      if (tickBusy) return;
      tickBusy = true;
      try {
      const offset = step % colors.length;
      await Promise.all(lights.map(async (lid, i) => {
        const c = colors[(i + offset) % colors.length];
        const body = { on: true, bri: c.bri };
        if (c.ct) body.ct = c.ct;
        else if (c.hue != null) { body.hue = c.hue; body.sat = c.sat || 254; }
        else body.xy = c.xy;
        await v1Put(`lights/${lid}/state`, body);
        if (state.lights?.[lid]?.state) {
          state.lights[lid].state.on = true;
          state.lights[lid].state.bri = c.bri;
          if (c.ct) state.lights[lid].state.ct = c.ct;
          else if (c.hue != null) { state.lights[lid].state.hue = c.hue; state.lights[lid].state.sat = c.sat || 254; }
          else state.lights[lid].state.xy = c.xy;
          state.lights[lid].state.colormode = c.ct ? 'ct' : (c.hue != null ? 'hs' : 'xy');
        }
      }));
      updateLocalState({});
      step++;
      } finally { tickBusy = false; }
    };
    tick(); // apply immediately
    _animations[key] = { timer: setInterval(tick, ANIM_INTERVAL), type, id, gid };
    renderTab();
  }
}

// stopAnimationsForRoom: stops all client-side animations and HE animation
// timers targeting the given room, to prevent race conditions when a
// scene or palette is manually selected.
function stopAnimationsForRoom(gid) {
  for (const key of Object.keys(_animations)) {
    if (_animations[key].gid === gid) {
      clearInterval(_animations[key].timer);
      delete _animations[key];
    }
  }
  for (const groupId of Object.keys(_animTimers)) {
    const group = _rlAnimGroups.find(g => g.id === groupId);
    if (group) {
      const scenes = state.scenes || {};
      const targetsRoom = group.sceneIds.some(sid => {
        const s = scenes[sid];
        return s && String(s.group) === String(gid);
      });
      if (targetsRoom) stopAnimation(groupId);
    }
  }
}


// updateLocalState: merges a patch into `state`, saves to cache, and re-renders.
// Used by optimistic updates (toggle, brightness, scene recall, palette apply)
// to avoid a full /api/state round-trip after every user action.
function updateLocalState(patch) {
  Object.assign(state, patch);
  saveCache(state);
  renderTab();
}

async function setGroup(gid, body) {
  await v1Put(`groups/${gid}/action`, body);
  // Optimistically update local light states
  const g = state.groups?.[gid];
  if (g && body.on != null) {
    for (const lid of (g.lights||[])) {
      if (state.lights?.[lid]?.state) {
        state.lights[lid].state.on = body.on;
        if (body.bri != null) state.lights[lid].state.bri = body.bri;
      }
    }
    updateLocalState({});
  }
}

let _briTimers = {};
function onBriInput(el, id, val) {
  const info = el.closest('.light-card')?.querySelector('.info');
  if (info) info.textContent = `${Math.round(val/254*100)}%`;
}
function onBriCommit(id, val) {
  clearTimeout(_briTimers[id]);
  _briTimers[id] = setTimeout(async () => {
    await v1Put(`lights/${id}/state`, { bri: parseInt(val), on: true });
    if (state.lights?.[id]?.state) {
      state.lights[id].state.bri = parseInt(val);
      state.lights[id].state.on = true;
      updateLocalState({});
    }
  }, 100);
}

function sceneColors(s) {
  const ls = s.lightstates || {};
  const entries = Object.entries(ls);
  if (!entries.length) return '';
  const segs = entries.slice(0, 12).map(([lid, st]) => {
    if (st.on === false) return `<div class="seg off" title="${escapeHtml(state.lights?.[lid]?.name||lid)}: off"></div>`;
    const bri = st.bri || 254;
    let color = '#fff';
    if (st.ct) {
      const rgb = ctToRgb(st.ct);
      const f = bri / 254;
      color = `rgb(${Math.round(rgb[0]*f)},${Math.round(rgb[1]*f)},${Math.round(rgb[2]*f)})`;
    } else if (st.xy) {
      const rgb = xyToRgb(st.xy[0], st.xy[1], bri);
      color = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
    } else if (st.hue != null) {
      const h = st.hue / 65535 * 360;
      const sat = (st.sat || 0) / 254 * 100;
      const lPct = bri / 254 * 50;
      color = `hsl(${h},${sat}%,${lPct}%)`;
    }
    return `<div class="seg" style="background:${color}" title="${escapeHtml(state.lights?.[lid]?.name||lid)}"></div>`;
  }).join('');
  return `<div class="colors">${segs}</div>`;
}

// miniSceneCard: renders a compact scene/palette card for embedding inside
// remote button event rows. Shows the color bar and name in a small format.
// For palette scenes, renders palette colors. For bridge scenes, renders lightstate colors.
function miniSceneCard(sceneId) {
  if (sceneId.startsWith('_seq_')) {
    const seq = getSequence(sceneId);
    if (!seq) return '';
    // Show combined colors from all scenes in the sequence
    const segs = (seq.sceneIds || []).map(sid => {
      if (sid.startsWith('_pal_')) {
        const pal = PALETTE_SCENES.find(p => p.id === sid);
        if (!pal) return '';
        const rgb = xyToRgb(pal.colors[0][0], pal.colors[0][1], 180);
        return `<div class="seg" style="background:rgb(${rgb[0]},${rgb[1]},${rgb[2]})"></div>`;
      }
      const s = state.scenes?.[sid];
      if (!s || !s.lightstates) return '';
      const entries = Object.entries(s.lightstates);
      if (!entries.length) return '';
      const [, st] = entries[0];
      if (!st.on) return `<div class="seg off"></div>`;
      const bri = st.bri || 254;
      let color = '#fff';
      if (st.ct) {
        const rgb = ctToRgb(st.ct);
        const f = bri / 254;
        color = `rgb(${Math.round(rgb[0]*f)},${Math.round(rgb[1]*f)},${Math.round(rgb[2]*f)})`;
      } else if (st.xy) {
        const rgb = xyToRgb(st.xy[0], st.xy[1], bri);
        color = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
      } else if (st.hue != null) {
        const h = st.hue / 65535 * 360;
        const sat = (st.sat || 0) / 254 * 100;
        const lPct = bri / 254 * 50;
        color = `hsl(${h},${sat}%,${lPct}%)`;
      }
      return `<div class="seg" style="background:${color}"></div>`;
    }).join('');
    return `<div class="mini-scene-card"><div class="colors">${segs}</div><span class="name">${escapeHtml(seq.name)}</span></div>`;
  }
  if (sceneId.startsWith('_pal_')) {
    const pal = PALETTE_SCENES.find(p => p.id === sceneId);
    if (!pal) return '';
    const segs = pal.colors.map(c => {
      const rgb = xyToRgb(c[0], c[1], 180);
      return `<div class="seg" style="background:rgb(${rgb[0]},${rgb[1]},${rgb[2]})"></div>`;
    }).join('');
    return `<div class="mini-scene-card"><div class="colors">${segs}</div><span class="name">${escapeHtml(pal.name)}</span></div>`;
  }
  const s = state.scenes?.[sceneId];
  if (!s) return '';
  const colors = sceneColors(s);
  if (!colors) return `<div class="mini-scene-card"><span class="name muted">${escapeHtml(s.name || sceneId)}</span></div>`;
  return `<div class="mini-scene-card">${colors}<span class="name">${escapeHtml(s.name || sceneId)}</span></div>`;
}

// miniSceneCardsForCycle: renders a row of mini scene cards for a cycle sequence.
function miniSceneCardsForCycle(sceneIds) {
  return sceneIds.map(sid => miniSceneCard(sid)).join('');
}


function renderRulesPreview(count, pct, cls) {
  const owners = {};
  for (const r of Object.values(state.rules || {})) {
    const name = state.whitelist?.[r.owner]?.name || r.owner?.slice(0,12)+'...';
    owners[name] = (owners[name]||0) + 1;
  }
  const ownerList = Object.entries(owners).sort((a,b)=>b[1]-a[1]).map(([name,cnt]) =>
    `<div style="display:flex;justify-content:space-between;padding:4px 0;font-size:12px"><span>${name}</span><span class="muted">${cnt} rules</span></div>`
  ).join('');
  return `<div style="margin-bottom:10px">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
      <span style="font-size:13px">${count} / 200 rules (${pct}%)</span>
      <span class="badge ${cls||'green'}">${pct > 90 ? 'critical' : pct > 75 ? 'high' : 'ok'}</span>
    </div>
    <div class="progress"><div class="fill ${cls||'ok'}" style="width:${pct}%"></div></div>
  </div>
  <div>${ownerList}</div>`;
}

function renderSensorsPreview() {
  const sensors = state.sensors || {};
  const types = {};
  for (const s of Object.values(sensors)) types[s.type] = (types[s.type]||0) + 1;
  const items = Object.entries(types).sort((a,b)=>b[1]-a[1]).map(([t,c]) =>
    `<div style="display:flex;justify-content:space-between;padding:4px 0;font-size:12px"><span>${t}</span><span class="muted">${c}</span></div>`
  ).join('');
  const lowBattery = Object.values(sensors).filter(s => s.config?.battery != null && s.config.battery <= 15);
  const batWarn = lowBattery.length ? `<div style="margin-top:8px;padding:8px;background:rgba(220,38,38,0.1);border-radius:6px;font-size:12px"><span style="color:var(--danger)">Low battery:</span> ${lowBattery.map(s=>`${escapeHtml(s.name)} (${s.config.battery}%)`).join(', ')}</div>` : '';
  return items + batWarn;
}

function renderEntertainmentPreview() {
  const ecs = state.entertainment_configurations || [];
  if (!ecs.length) return '<p class="muted">No entertainment areas.</p>';
  return ecs.map(ec => {
    const status = ec.status || 'inactive';
    const badge = status === 'active' ? '<span class="badge green">active</span>' : '<span class="badge gray">inactive</span>';
    return `<div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--border)">
      <span style="font-weight:500">${ec.metadata?.name || ec.name}</span>
      ${badge}
      <span class="muted" style="font-size:12px">${(ec.channels||[]).length} channels</span>
      <span class="muted" style="font-size:12px">${ec.configuration_type}</span>
    </div>`;
  }).join('');
}

function renderWhitelistPreview() {
  const wl = state.whitelist || {};
  return Object.entries(wl).map(([token, info]) => {
    const short = token.slice(0,12) + '...';
    return `<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;font-size:12px">
      <span>${escapeHtml(info.name || '?')}</span>
      <span class="muted mono">${short}</span>
      <span class="muted">${info['last use date'] || 'never'}</span>
    </div>`;
  }).join('');
}

function exportState() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `hue_state_${Date.now()}.json`;
  a.click();
}

async function allOff() {
  await v1Put('groups/0/action', { on: false });
  for (const l of Object.values(state.lights || {})) if (l.state) l.state.on = false;
  commitState();
}
async function allOn() {
  await v1Put('groups/0/action', { on: true });
  for (const l of Object.values(state.lights || {})) if (l.state) l.state.on = true;
  commitState();
}

// ─────────────────────────────────────────────────────────────
// Lights.
// Color conversion helpers (ctToRgb, xyToRgb), light card rendering,
// toggle/brightness/edit actions. Brightness slider uses --thumb-color
// to color the slider thumb with the light's current color.
// ─────────────────────────────────────────────────────────────
function ctToRgb(ct) {
  // ct is in mireds (153=6500K cool, 500=2000K warm)
  const kelvin = 1e6 / ct;
  let r, g, b;
  if (kelvin <= 6600) {
    r = 255;
    g = 99.4708 * Math.log(kelvin / 100) - 161.1196;
    if (kelvin <= 1900) b = 0;
    else b = 138.5177 * Math.log(kelvin / 100 - 10) - 305.0448;
  } else {
    r = 329.6987 * Math.pow(kelvin / 100 - 60, -0.1332);
    g = 288.1222 * Math.pow(kelvin / 100 - 60, -0.0755);
    b = 255;
  }
  return [Math.max(0,Math.min(255,Math.round(r))), Math.max(0,Math.min(255,Math.round(g))), Math.max(0,Math.min(255,Math.round(b)))];
}

function xyToRgb(x, y, bri = 254) {
  // CIE 1931 XY to sRGB with brightness
  const z = 1 - x - y;
  const Y = bri / 254;
  const X = (Y / y) * x;
  const Z = (Y / y) * z;
  let r = X * 1.6565 - Y * 0.3548 - Z * 0.2550;
  let g = -X * 0.7072 + Y * 1.6554 + Z * 0.0361;
  let b = X * 0.0518 - Y * 0.1213 + Z * 1.0114;
  // Gamma correction
  r = r <= 0.0031308 ? 12.92 * r : 1.0521 * Math.pow(r, 1/2.4) - 0.0521;
  g = g <= 0.0031308 ? 12.92 * g : 1.0521 * Math.pow(g, 1/2.4) - 0.0521;
  b = b <= 0.0031308 ? 12.92 * b : 1.0521 * Math.pow(b, 1/2.4) - 0.0521;
  return [Math.max(0,Math.min(255,Math.round(r*255))), Math.max(0,Math.min(255,Math.round(g*255))), Math.max(0,Math.min(255,Math.round(b*255)))];
}

function lightColor(l) {
  if (!l.state?.on) return '#1a1a2e';
  const bri = l.state.bri || 254;
  const mode = l.state.colormode;
  let rgb;
  if (mode === 'ct' && l.state.ct) {
    rgb = ctToRgb(l.state.ct);
  } else if (mode === 'hs' && l.state.hue != null) {
    const h = l.state.hue / 65535 * 360;
    const s = (l.state.sat || 0) / 254 * 100;
    const lPct = bri / 254 * 50;
    return `hsl(${h},${s}%,${lPct}%)`;
  } else if (l.state.xy) {
    rgb = xyToRgb(l.state.xy[0], l.state.xy[1], bri);
  } else if (l.state.ct) {
    rgb = ctToRgb(l.state.ct);
  } else {
    return '#fff';
  }
  return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
}

async function toggleLight(id) {
  const l = state.lights[id];
  const newOn = !l.state?.on;
  await v1Put(`lights/${id}/state`, { on: newOn });
  if (state.lights?.[id]?.state) {
    state.lights[id].state.on = newOn;
    updateLocalState({});
  }
}

function editLight(id) {
  const l = state.lights[id];
  showDialog(`
    <h2>Edit Light: ${escapeHtml(l.name)}</h2>
    <div class="form-row"><label>Name</label><input id="dlg-name" value="${escapeHtml(l.name || '')}"></div>
    <div class="form-row"><label>Brightness (0-254)</label><input id="dlg-bri" type="number" min="0" max="254" value="${l.state?.bri || 0}"></div>
    <div class="form-row"><label>Color Temperature (153-500)</label><input id="dlg-ct" type="number" min="153" max="500" value="${l.state?.ct || 366}"></div>
    <div class="form-row"><label>Color (XY)</label>
      <input id="dlg-x" type="number" step="0.0001" style="width:45%" value="${l.state?.xy?.[0] || 0.3}" placeholder="x">
      <input id="dlg-y" type="number" step="0.0001" style="width:45%" value="${l.state?.xy?.[1] || 0.3}" placeholder="y">
    </div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="saveLight(${id})">Save</button>
    </div>
  `);
}

async function saveLight(id) {
  const name = document.getElementById('dlg-name').value;
  const bri = parseInt(document.getElementById('dlg-bri').value);
  const ct = parseInt(document.getElementById('dlg-ct').value);
  const x = parseFloat(document.getElementById('dlg-x').value);
  const y = parseFloat(document.getElementById('dlg-y').value);
  await v1Put(`lights/${id}`, { name });
  await v1Put(`lights/${id}/state`, { bri, ct, xy: [x, y] });
  const l = state.lights?.[id];
  if (l) {
    l.name = name;
    if (l.state) { l.state.on = bri > 0; l.state.bri = bri; l.state.ct = ct; l.state.xy = [x, y]; l.state.colormode = 'xy'; }
  }
  closeDialog();
  commitState();
}

// ─────────────────────────────────────────────────────────────
// Groups (Rooms/Zones).
// Rooms are rendered as root-level holons (no wrapper grouping).
// Each room shows its lights (draggable, reorderable) and its scene grid.
// Entertainment-type groups are filtered out — they appear in the Entertainment tab.
// ─────────────────────────────────────────────────────────────
// renderLeftPanel: room selector + selected room lights + global scene grid.
// Used by the Overview's left panel.
function renderLeftPanel() {
  const groups = state.groups || {};
  const lights = state.lights || {};
  const realGroups = Object.entries(groups).filter(([_, g]) => g.type !== 'Entertainment');
  if (!realGroups.length) return '<p class="muted">No rooms.</p>';

  if (_selectedRoom === null || !groups[_selectedRoom]) {
    _selectedRoom = realGroups[0][0];
  }
  const gid = _selectedRoom;
  const g = groups[gid];
  const orderedLights = getOrderedLights(gid, g);
  const cards = orderedLights.map(lid => lights[lid] ? renderLightCard(lid, lights[lid]) : '').join('');

  return `${renderRoomSelector()}
    <div class="holon" style="margin-top:8px">
      <div class="holon-body">
        <div class="light-grid" data-light-grid="${gid}">${cards}</div>
      </div>
    </div>
    ${renderRoomControls(gid, g, orderedLights)}
    ${renderScenes()}`;
}

// renderRoomControls: single header row for the selected room - on-count,
// brightness slider, and the room action buttons. The room selector above
// already shows which room is active, so no title is repeated here.
function renderRoomControls(gid, g, orderedLights) {
  const lights = state.lights || {};
  const onLights = orderedLights.filter(lid => lights[lid]?.state?.on);
  const avgBri = onLights.length
    ? Math.round(onLights.reduce((sum, lid) => sum + (lights[lid].state.bri || 0), 0) / onLights.length)
    : (g.action?.bri || 128);
  const pct = Math.round(avgBri / 254 * 100);
  return `<div class="holon-header room-controls-bar">
    <span class="muted" style="font-size:10px;white-space:nowrap">${onLights.length}/${orderedLights.length} on</span>
    <label>Brightness</label>
    <input type="range" min="1" max="254" value="${avgBri}" oninput="document.getElementById('room-bri-val').textContent=Math.round(this.value/254*100)+'%'" onchange="setGroupBri('${gid}', this.value)">
    <span class="bri-val" id="room-bri-val">${pct}%</span>
    <div class="actions">
      <button class="btn sm primary" style="min-width:40px" onclick="setGroup(${gid},{on:true})">On</button>
      <button class="btn sm" style="min-width:40px" onclick="setGroup(${gid},{on:false})">Off</button>
      <button class="btn sm" onclick="groupAction(${gid})">Control</button>
      <button class="btn sm" onclick="editGroup(${gid})">Edit</button>
      <button class="btn sm danger" onclick="deleteGroup(${gid})">Del</button>
      <button class="btn sm" onclick="saveSceneDialog(${gid})">Save Scene</button>
    </div>
  </div>`;
}

function groupAction(id) {
  const g = state.groups[id];
  showDialog(`
    <h2>Control: ${escapeHtml(g.name)}</h2>
    <div class="row" style="margin-bottom:12px">
      <button class="btn primary" onclick="setGroup(${id},{on:true})">On</button>
      <button class="btn" onclick="setGroup(${id},{on:false})">Off</button>
    </div>
    <div class="form-row"><label>Brightness (0-254)</label>
      <input id="dlg-bri" type="range" min="0" max="254" value="${g.action?.bri||128}" oninput="document.getElementById('bri-val').textContent=this.value">
      <span id="bri-val" class="muted">${g.action?.bri||128}</span>
    </div>
    <div class="form-row"><label>Color Temp (153-500)</label>
      <input id="dlg-ct" type="range" min="153" max="500" value="${g.action?.ct||366}" oninput="document.getElementById('ct-val').textContent=this.value">
      <span id="ct-val" class="muted">${g.action?.ct||366}</span>
    </div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Close</button>
      <button class="btn primary" onclick="applyGroupAction(${id})">Apply</button>
    </div>
  `);
}

async function applyGroupAction(id) {
  const bri = parseInt(document.getElementById('dlg-bri').value);
  const ct = parseInt(document.getElementById('dlg-ct').value);
  await v1Put(`groups/${id}/action`, { bri, ct, on: true });
  const g = state.groups?.[id];
  if (g) for (const lid of (g.lights || [])) {
    if (state.lights?.[lid]?.state) {
      state.lights[lid].state.on = true;
      state.lights[lid].state.bri = bri;
      state.lights[lid].state.ct = ct;
      state.lights[lid].state.colormode = 'ct';
    }
  }
  closeDialog();
  commitState();
}

function editGroup(id) {
  const g = state.groups[id];
  const allLights = Object.entries(state.lights || {}).map(([lid, l]) =>
    `<label style="display:block;padding:3px 0"><input type="checkbox" value="${lid}" ${(g.lights||[]).includes(lid)?'checked':''}> ${escapeHtml(l.name)} (${lid})</label>`
  ).join('');
  showDialog(`
    <h2>Edit Group: ${escapeHtml(g.name)}</h2>
    <div class="form-row"><label>Name</label><input id="dlg-name" value="${escapeHtml(g.name || '')}"></div>
    <div class="form-row"><label>Lights</label><div style="max-height:200px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:8px">${allLights}</div></div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="saveGroup(${id})">Save</button>
    </div>
  `);
}

async function saveGroup(id) {
  const name = document.getElementById('dlg-name').value;
  const lights = [...document.querySelectorAll('.dialog input[type=checkbox]:checked')].map(cb => cb.value);
  await v1Put(`groups/${id}`, { name, lights });
  const g = state.groups?.[id];
  if (g) { g.name = name; g.lights = lights; }
  closeDialog();
  commitState();
}

function createGroup() {
  const allLights = Object.entries(state.lights || {}).map(([lid, l]) =>
    `<label style="display:block;padding:3px 0"><input type="checkbox" value="${lid}"> ${escapeHtml(l.name)} (${lid})</label>`
  ).join('');
  showDialog(`
    <h2>Create Group</h2>
    <div class="form-row"><label>Name</label><input id="dlg-name" placeholder="New Group"></div>
    <div class="form-row"><label>Type</label><select id="dlg-type"><option value="Room">Room</option><option value="Zone">Zone</option><option value="LightGroup">LightGroup</option></select></div>
    <div class="form-row"><label>Class</label><select id="dlg-class"><option>Living Room</option><option>Bedroom</option><option>Kitchen</option><option>Hallway</option><option>Other</option></select></div>
    <div class="form-row"><label>Lights</label><div style="max-height:200px;overflow:auto;border:1px solid var(--border);border-radius:6px;padding:8px">${allLights}</div></div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="doCreateGroup()">Create</button>
    </div>
  `);
}

async function doCreateGroup() {
  const name = document.getElementById('dlg-name').value;
  const type = document.getElementById('dlg-type').value;
  const cls = document.getElementById('dlg-class').value;
  const lights = [...document.querySelectorAll('.dialog input[type=checkbox]:checked')].map(cb => cb.value);
  const resp = await v1Post('groups', { name, type, class: cls, lights });
  const newId = resp?.success?.id;
  if (newId) {
    state.groups[newId] = { name, type, class: cls, lights, action: { on: false }, state: { all_on: false, any_on: false } };
    closeDialog();
    commitState();
  } else {
    closeDialog();
    loadState();
  }
}

function deleteGroup(id) {
  const g = state.groups[id];
  if (!g) return;
  if (String(_selectedRoom) === String(id)) _selectedRoom = null;
  deleteWithUndo('groups', id, `Group "${g.name}"`);
}

// ─────────────────────────────────────────────────────────────
// Scenes (standalone management — recall, save, delete).
// These functions are used by the legacy sceneCardFull renderer and dialogs.
// The per-room scene rendering uses sceneCardForRoom/sceneCardForPalette above.
// ─────────────────────────────────────────────────────────────
function sceneCardFull(id, s, rlSceneRefs) {
  let owner = 'groupscene';
  if (s.appdata) owner = s.appdata.app || 'appdata';
  else if (rlSceneRefs.has(id)) owner = 'hidden/rl';
  else if (s.type === 'Lightscene') owner = 'lightscene';
  const ownerBadge = owner === 'hidden/rl' ? '<span class="badge amber">hidden</span>' :
    owner !== 'groupscene' && owner !== 'lightscene' ? `<span class="badge blue">${owner}</span>` :
    `<span class="badge gray">${owner}</span>`;
  return `<div class="scene-card" tabindex="0" data-kb role="button" onclick="recallScene('${id}')">
    ${sceneColors(s)}
    <span class="name" title="${escapeHtml(s.name||'?')}">${escapeHtml(s.name || '?')}</span>
    <div class="meta">${ownerBadge}</div>
    <div style="display:flex;gap:4px;margin-top:2px" onclick="event.stopPropagation()">
      <button class="btn sm" onclick="recallScene('${id}')">Recall</button>
      <button class="btn sm danger" onclick="deleteScene('${id}')">Delete</button>
    </div>
  </div>`;
}

async function recallScene(id) {
  const s = state.scenes[id];
  if (s.group) {
    await v1Put(`groups/${s.group}/action`, { scene: id });
  } else if (s.lights?.length) {
    for (const lid of s.lights) {
      const ls = s.lightstates?.[lid];
      if (ls) await v1Put(`lights/${lid}/state`, ls);
    }
  }
  // Optimistically apply scene lightstates locally
  if (s.lightstates) {
    for (const [lid, ls] of Object.entries(s.lightstates)) {
      if (state.lights?.[lid]?.state) {
        state.lights[lid].state.on = ls.on ?? true;
        if (ls.bri != null) state.lights[lid].state.bri = ls.bri;
        if (ls.xy) state.lights[lid].state.xy = ls.xy;
        if (ls.ct) state.lights[lid].state.ct = ls.ct;
        if (ls.hue != null) state.lights[lid].state.hue = ls.hue;
        if (ls.sat != null) state.lights[lid].state.sat = ls.sat;
      }
    }
    updateLocalState({});
  }
}

function saveSceneDialog(gid) {
  const g = state.groups?.[gid];
  if (!g) return;
  showDialog(`
    <h2>Save Scene: ${escapeHtml(g.name)}</h2>
    <p class="muted" style="margin-bottom:10px">Saves the current state of all lights in this group as a new scene on the bridge.</p>
    <div class="form-row"><label>Scene Name</label><input id="dlg-scene-name" placeholder="e.g. My Custom Scene"></div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="saveScene(${gid})">Save</button>
    </div>
  `);
}

async function saveScene(gid) {
  const name = document.getElementById('dlg-scene-name').value.trim();
  if (!name) return;
  const g = state.groups?.[gid];
  if (!g) return;
  const lights = g.lights || [];
  const lightstates = {};
  for (const lid of lights) {
    const l = state.lights?.[lid];
    if (l?.state) {
      const ls = { on: l.state.on };
      if (l.state.bri != null) ls.bri = l.state.bri;
      if (l.state.xy) ls.xy = l.state.xy;
      if (l.state.ct != null) ls.ct = l.state.ct;
      if (l.state.hue != null) ls.hue = l.state.hue;
      if (l.state.sat != null) ls.sat = l.state.sat;
      lightstates[lid] = ls;
    }
  }
  const body = { name, type: 'GroupScene', group: gid, lights, lightstates };
  const resp = await v1Post('scenes', body);
  const newId = resp?.success?.id;
  if (newId) state.scenes[newId] = { ...body, storelightstate: true };
  closeDialog();
  commitState();
}

function deleteScene(id) {
  const s = state.scenes[id];
  if (!s) return;
  deleteWithUndo('scenes', id, `Scene "${s.name}"`);
}

// ─────────────────────────────────────────────────────────────
// Remotes / Button configuration.
// Remotes (ZLLSwitch, ZGPSwitch, CLIPSwitch sensors) are rendered as grouped
// holons. Each button is a card showing its events (press down, hold repeat,
// release (short), release (hold), hold) with associated rules and action
// descriptions visible inline. Rules are matched by checking conditions that
// reference the sensor's buttonevent address.
//
// Hue button event codes: the last digit is the event type (0-4), and the
// thousands digit is the button number (e.g. 1002 = button 1, short_release).
// ─────────────────────────────────────────────────────────────
const BUTTON_NAMES = { 1: 'On/Off', 2: 'Dim Up', 3: 'Dim Down', 4: 'Hue/Color' };
const EVENT_NAMES = { 0: 'press down', 1: 'hold repeat', 2: 'release', 3: 'release after hold', 4: 'hold' };
const EVENT_SHORT = { 0: 'down', 1: 'rep', 2: 'rel', 3: 'hold-rel', 4: 'hold' };
const evCodeFor = (btn, type) => btn * 1000 + type;
const btnOfEvCode = code => Math.floor(code / 1000);
const evTypeOf = code => code % 10;

function getRemoteRules(sensorId) {
  return Object.entries(state.rules || {})
    .filter(([_, r]) => r.conditions?.some(c => c.address?.includes(`/sensors/${sensorId}/`)))
    .map(([rid, r]) => ({ id: rid, ...r }));
}

// detectButtonBehavior: examines existing bridge rules for a given sensor+event code
// and detects what they do: cycle (counter-based scene cycling), multi-scene
// (multiple scene recalls without counter — incomplete cycle), toggle (on/off),
// or single-scene. Returns { type, sceneIds?, groupId?, counterSensorId? } or null.
function detectButtonBehavior(sensorId, eventCode, rules) {
  const evRules = rules.filter(r => {
    const bc = r.conditions.find(c => c.address?.includes('/buttonevent'));
    return bc && bc.value === String(eventCode);
  });
  if (!evRules.length) return null;

  // Check for counter-based cycle: rules with status eq N conditions and scene actions
  const cycleRules = evRules.filter(r =>
    r.conditions.some(c => c.operator === 'eq' && c.address?.includes('/state/status'))
  );
  if (cycleRules.length >= 2) {
    const sceneIds = [];
    let groupId = null;
    let counterSensorId = null;
    for (const r of cycleRules) {
      const cc = r.conditions.find(c => c.operator === 'eq' && c.address?.includes('/state/status'));
      if (cc) {
        const m = cc.address?.match(/sensors\/(\d+)/);
        if (m) counterSensorId = m[1];
      }
      const sa = r.actions?.find(a => a.body?.scene);
      if (sa) {
        if (!sceneIds.includes(sa.body.scene)) sceneIds.push(sa.body.scene);
        const gm = sa.address?.match(/groups\/(\d+)/);
        if (gm) groupId = gm[1];
      }
    }
    if (sceneIds.length >= 2) return { type: 'cycle', sceneIds, groupId, counterSensorId };
  }

  // Check for multiple scene recalls without counter — treat as unconfigured
  // (falls through to "other" with convert button)
  const sceneActions = evRules
    .map(r => r.actions?.find(a => a.body?.scene))
    .filter(a => a);

  // Check for toggle (on/off actions on a group)
  const toggleActions = evRules.filter(r =>
    r.actions?.some(a => a.body?.on !== undefined && !a.body?.scene)
  );
  if (toggleActions.length >= 2) {
    const groupIds = new Set();
    for (const r of toggleActions) {
      const ga = r.actions.find(a => a.body?.on !== undefined);
      const gm = ga?.address?.match(/groups\/(\d+)/);
      if (gm) groupIds.add(gm[1]);
    }
    if (groupIds.size > 0) return { type: 'toggle', groupIds: [...groupIds] };
  }

  // Single scene recall
  if (sceneActions.length === 1) {
    const a = sceneActions[0];
    const gm = a.address?.match(/groups\/(\d+)/);
    return { type: 'scene', sceneId: a.body.scene, groupId: gm?.[1] };
  }

  return { type: 'other', ruleCount: evRules.length };
}

function describeAction(action, groups, lights, sensors, scenes) {
  const addr = action.address;
  const body = action.body;
  if (addr.includes('/groups/') && addr.includes('/action')) {
    const gid = addr.match(/groups\/(\d+)/)?.[1];
    const gname = groups[gid]?.name || gid;
    if (body.scene) {
      const sname = scenes[body.scene]?.name || body.scene;
      return `Group ${gname}: scene "${sname}"`;
    }
    const parts = [];
    if ('on' in body) parts.push(body.on ? 'on' : 'off');
    if ('bri' in body) parts.push(`bri=${body.bri}`);
    if ('bri_inc' in body) parts.push(`bri${body.bri_inc>0?'+':''}${body.bri_inc}`);
    if ('ct' in body) parts.push(`ct=${body.ct}`);
    if ('xy' in body) parts.push(`xy=[${body.xy.map(v=>v.toFixed(3)).join(',')}]`);
    if ('hue' in body) parts.push(`hue=${body.hue}`);
    if ('sat' in body) parts.push(`sat=${body.sat}`);
    if ('transitiontime' in body) parts.push(`tt=${body.transitiontime}`);
    return `Group ${gname}: ${parts.join(', ')}`;
  }
  if (addr.includes('/lights/') && addr.includes('/state')) {
    const lid = addr.match(/lights\/(\d+)/)?.[1];
    const lname = lights[lid]?.name || lid;
    return `Light ${lname}: ${JSON.stringify(body)}`;
  }
  if (addr.includes('/sensors/') && addr.includes('/state')) {
    const sid = addr.match(/sensors\/(\d+)/)?.[1];
    const sname = sensors[sid]?.name || sid;
    return `Sensor ${sname}: ${JSON.stringify(body)}`;
  }
  return `${action.method} ${addr} ${JSON.stringify(body)}`;
}

// relTime/lastUsed: bridge switch sensors carry state.lastupdated (UTC, no
// offset suffix) and state.buttonevent for the last press. Rendered as a
// compact age with the decoded button + full local time in the title.
function relTime(iso) {
  const t = Date.parse(`${iso}Z`);
  if (isNaN(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return `${Math.round(s)}s ago`;
  const m = s / 60; if (m < 90) return `${Math.round(m)}m ago`;
  const h = m / 60; if (h < 36) return `${Math.round(h)}h ago`;
  const d = h / 24; if (d < 60) return `${Math.round(d)}d ago`;
  return new Date(t).toLocaleDateString();
}

function lastUsed(s) {
  const iso = s.state?.lastupdated;
  if (!iso || iso === 'none') return null;
  const ev = s.state?.buttonevent;
  const desc = ev != null
    ? `${BUTTON_NAMES[Math.floor(ev / 1000)] || `Button ${Math.floor(ev / 1000)}`} ${EVENT_NAMES[ev % 1000] || `event ${ev % 1000}`}`
    : '';
  const abs = new Date(Date.parse(`${iso}Z`)).toLocaleString();
  return { rel: relTime(iso), desc, title: `${desc}${desc ? ' - ' : ''}${abs}` };
}

// renderRemoteAccordion: accordion-style remote list for the right panel.
// Each remote is a summary header that expands inline to show its buttons.
// Any number of remotes can be expanded at once; the first expands by default.
function renderRemoteAccordion() {
  const sensors = state.sensors || {};
  const remotes = Object.entries(sensors).filter(([_, s]) =>
    s.type === 'ZLLSwitch' || s.type === 'ZGPSwitch' || s.type === 'CLIPSwitch'
  );
  if (!remotes.length) return '<p class="muted">No remotes found.</p>';
  // Single-open: exactly one remote panel is expanded at a time; the
  // tab row above switches between remotes.
  if (_expandedRemotes === null || !_expandedRemotes.size) _expandedRemotes = new Set([remotes[0][0]]);
  const orderedRemotes = getOrderedRemotes(remotes);
  const selEntry = orderedRemotes.find(([id]) => _expandedRemotes.has(String(id))) || orderedRemotes[0];

  const tabs = orderedRemotes.map(([id, s]) => {
    const selected = String(id) === String(selEntry[0]);
    const battery = s.config?.battery;
    const inputs = s.capabilities?.inputs || [];
    const batteryBadge = battery != null ?
      (battery > 50 ? '<span class="badge green">' : battery > 15 ? '<span class="badge amber">' : '<span class="badge red">') + `${battery}%</span>` : '';
    const btnSumChips = inputs.map((input, i) => {
      const btnNum = i + 1;
      const codes = (input.events || []).map(e => e.buttonevent);
      if (!codes.length) codes.push(evCodeFor(btnNum, SHORT_RELEASE));
      const modes = [...new Set(codes
        .map(code => getButtonConfig(id, btnNum, code))
        .filter(Boolean)
        .map(c => c.mode === 'cycle' && c.sceneIds?.length ? `cycle×${c.sceneIds.length}` : c.mode))];
      return modes.length ? `<span class="btn-sum-chip" title="Button ${btnNum}">${btnNum}:${modes.join('+')}</span>` : '';
    }).join('');
    const lu = lastUsed(s);
    return `<div class="remote-tab${selected ? ' selected' : ''}" tabindex="0" data-kb role="button" draggable="true" data-remote-tab-id="${id}" onclick="selectRemote('${id}')">
      <span class="rt-name">${escapeHtml(s.name)}</span>${!s.config?.reachable ? '<span class="badge red">unreachable</span>' : ''}${btnSumChips}${batteryBadge}${lu ? `<span class="rt-last" title="${escapeHtml(lu.title)}">${lu.rel}</span>` : ''}
    </div>`;
  }).join('');

  return `<div class="remote-panel"><div class="remote-tabs">${tabs}</div>${remoteCardHtml(selEntry[0], selEntry[1])}</div>`;
}

// remoteCardHtml: the expanded card for the selected remote - per-button
// event rows plus the inline config editor.
function remoteCardHtml(id, s) {
    const battery = s.config?.battery;
    const inputs = s.capabilities?.inputs || [];
    const batteryBadge = battery != null ?
      (battery > 50 ? '<span class="badge green">' : battery > 15 ? '<span class="badge amber">' : '<span class="badge red">') + `${battery}%</span>` : '';
    const rules = getRemoteRules(id);
    const scenes = state.scenes || {};

    // The config pane is always visible, editing whichever event row is
    // selected. Default to the first configured event, else button 1's
    // primary event.
    if (!_inlineBtnCfg || String(_inlineBtnCfg.sensorId) !== String(id)) {
      let sel = null;
      for (let i = 0; i < inputs.length && !sel; i++) {
        for (const et of [0, 1, 2, 3, 4]) {
          if (getButtonConfig(id, i + 1, evCodeFor(i + 1, et))) { sel = [i + 1, evCodeFor(i + 1, et)]; break; }
        }
      }
      initBtnCfg(id, sel ? sel[0] : 1, sel ? sel[1] : null);
    }
    const selEvFor = btnNum => (_inlineBtnCfg && String(_inlineBtnCfg.sensorId) === String(id)
      && _inlineBtnCfg.btnNum === btnNum) ? _inlineBtnCfg.eventCode : null;
    const buttons = inputs.map((input, i) => {
        const btnNum = i + 1;
        const btnName = BUTTON_NAMES[btnNum] || `Button ${btnNum}`;
        const cfg = getButtonConfig(id, btnNum);
        const events = input.events || [];
        // One chip per press type that has an action, from stored configs
        // or derived from bridge rules — shown in the button header.
        const evChips = [0, 1, 2, 3, 4].map(et => {
          const code = evCodeFor(btnNum, et);
          const c = getButtonConfig(id, btnNum, code);
          return c ? { et, code, cfg: c } : null;
        }).filter(Boolean);

        // Build a clean event → scene association table
        // Always show all event types with a swatch slot next to each
        const eventRows = [];
        const ALL_EVENT_TYPES = [0, 1, 2, 3, 4]; // initial_press, repeat, short_release, long_release, long_press
        const evCfgMap = {}; // per-event-type local configs, collected in the else branch below
        // Event rows are themselves the selector: click a row to load
        // that event into the always-on config pane. evSel marks the
        // currently edited row.
        const selEv = selEvFor(btnNum);
        const evSel = (evCode, hasAction = false) =>
          `class="event-row btn-drop-zone${hasAction ? ' has-action' : ''}${evCode === selEv ? ' ev-selected' : ''}"`;
        const evClick = (evCode, forceMode = null) =>
          `onclick="selectBtnEvent('${id}', ${btnNum}, ${evCode}${forceMode ? `, '${forceMode}'` : ''})"`;

        if (cfg?.mode === 'cycle' && cfg.sceneIds?.length) {
          // Local cycle config: show each press count with its scene inline
          const cycleEvCode = cfg.eventCode || evCodeFor(btnNum, SHORT_RELEASE);
          cfg.sceneIds.forEach((sid, idx) => {
            const mc = miniSceneCard(sid);
            eventRows.push(`<div ${evSel(cycleEvCode, true)} ${evClick(cycleEvCode, 'cycle')} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${cycleEvCode}" data-cycle-idx="${idx}">
              <span class="dot on"></span>
              <span class="ev-label">${idx + 1}x</span>
              ${mc || `<span class="pill">${scenes[sid]?.name || sid}</span>`}
            </div>`);
          });
          eventRows.push(`<div ${evSel(cycleEvCode)} ${evClick(cycleEvCode, 'cycle')} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${cycleEvCode}" data-cycle-idx="${cfg.sceneIds.length}">
            <span class="dot off"></span>
            <span class="ev-label muted">${cfg.sceneIds.length + 1}x press</span>
            <span class="drop-hint" style="padding:0">Drag scene here</span>
          </div>`);
        } else {
          // Show each native event with its detected behavior
          const hasCycle = events.some(ev => {
            const beh = detectButtonBehavior(id, ev.buttonevent, rules);
            return beh?.type === 'cycle';
          });

          // Build a map of event code → behavior for all event types
          // Checks both bridge rules and per-event-type local configs
          const evBehaviorMap = {};
          ALL_EVENT_TYPES.forEach(evType => {
            const evCode = evCodeFor(btnNum, evType);
            const evCfg = getButtonConfig(id, btnNum, evCode);
            if (evCfg) {
              evCfgMap[evCode] = evCfg;
              // Convert local config to behavior-like object for rendering
              if (evCfg.mode === 'scene') {
                evBehaviorMap[evCode] = { type: 'scene', sceneId: evCfg.sceneId, groupId: evCfg.groupId };
              } else if (evCfg.mode === 'cycle') {
                evBehaviorMap[evCode] = { type: 'cycle', sceneIds: evCfg.sceneIds, groupId: evCfg.groupId, counterSensorId: evCfg.counterSensorId };
              } else if (evCfg.mode === 'toggle') {
                evBehaviorMap[evCode] = { type: 'toggle', groupIds: [evCfg.groupId] };
              }
            } else if (!cfg) {
              const behavior = detectButtonBehavior(id, evCode, rules);
              if (behavior) evBehaviorMap[evCode] = behavior;
            }
          });

          // Show all event types for this button
          ALL_EVENT_TYPES.forEach(evType => {
            const evCode = evCodeFor(btnNum, evType);
            const evLabel = EVENT_NAMES[evType] || `event ${evType}`;
            const ev = events.find(e => e.buttonevent === evCode);
            if (!ev && !hasCycle) {
              // Event not reported by this remote — skip unless we have rules or local config for it
              const evRules = rules.filter(r => {
                const bc = r.conditions.find(c => c.address?.includes('/buttonevent'));
                return bc && bc.value === String(evCode);
              });
              if (!evRules.length && !cfg && !evCfgMap[evCode]) return;
            }
            if (hasCycle && evType === 0) return; // initial_press hidden for cycle mode

            const evRules = rules.filter(r => {
              const bc = r.conditions.find(c => c.address?.includes('/buttonevent'));
              return bc && bc.value === String(evCode);
            });
            const hasRules = evRules.length > 0;
            const behavior = evBehaviorMap[evCode];

            if (behavior?.type === 'cycle') {
              behavior.sceneIds.forEach((sid, idx) => {
                const mc = miniSceneCard(sid);
                eventRows.push(`<div ${evSel(evCode, true)} ${evClick(evCode, 'cycle')} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}" data-cycle-idx="${idx}">
                  <span class="dot on"></span>
                  <span class="ev-label">${evLabel} &middot; ${idx + 1}x</span>
                  ${mc || `<span class="pill">${scenes[sid]?.name || sid}</span>`}
                </div>`);
              });
              eventRows.push(`<div ${evSel(evCode)} ${evClick(evCode, 'cycle')} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}" data-cycle-idx="${behavior.sceneIds.length}">
                <span class="dot off"></span>
                <span class="ev-label muted">${evLabel} &middot; ${behavior.sceneIds.length + 1}x</span>
                <span class="drop-hint" style="padding:0">Drag scene here</span>
              </div>`);
            } else if (behavior?.type === 'scene') {
              const mc = miniSceneCard(behavior.sceneId);
              eventRows.push(`<div ${evSel(evCode, true)} ${evClick(evCode)} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}" data-cycle-idx="1">
                <span class="dot on"></span>
                <span class="ev-label">${evLabel}</span>
                ${mc || `<span class="pill">${scenes[behavior.sceneId]?.name || behavior.sceneId}</span>`}
                <span class="drop-hint" style="padding:0">Drag to cycle</span>
              </div>`);
            } else if (behavior?.type === 'toggle') {
              const gnames = behavior.groupIds.map(gid => state.groups?.[gid]?.name || gid);
              eventRows.push(`<div ${evSel(evCode, true)} ${evClick(evCode)} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}">
                <span class="dot on"></span>
                <span class="ev-label">${evLabel}</span>
                <span class="ev-swatch empty"></span>
                <span class="pill">toggle ${gnames.join(', ')}</span>
              </div>`);
            } else if (cfg?.mode === 'scene' && evType === SHORT_RELEASE) {
              const mc = miniSceneCard(cfg.sceneId);
              eventRows.push(`<div ${evSel(evCode, true)} ${evClick(evCode)} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}" data-cycle-idx="1">
                <span class="dot on"></span>
                <span class="ev-label">${evLabel}</span>
                ${mc || `<span class="pill">${state.scenes?.[cfg.sceneId]?.name || cfg.sceneId}</span>`}
                <span class="drop-hint" style="padding:0">Drag to cycle</span>
              </div>`);
            } else if (cfg?.mode === 'toggle' && evType === SHORT_RELEASE) {
              const gname = state.groups?.[cfg.groupId]?.name || cfg.groupId;
              eventRows.push(`<div ${evSel(evCode, true)} ${evClick(evCode)} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}">
                <span class="dot on"></span>
                <span class="ev-label">${evLabel}</span>
                <span class="ev-swatch empty"></span>
                <span class="pill">toggle ${gname}</span>
              </div>`);
            } else if (hasRules) {
              const ruleSceneIds = evRules.map(r => r.actions?.find(a => a.body?.scene)?.body?.scene).filter(Boolean);
              const uniqueSceneIds = [...new Set(ruleSceneIds)];
              const acts = evRules.map(r => describeAction(r.actions?.[0] || {}, state.groups||{}, state.lights||{}, state.sensors||{}, state.scenes||{})).join('; ');
              if (uniqueSceneIds.length === 1) {
                const mc = miniSceneCard(uniqueSceneIds[0]);
                eventRows.push(`<div ${evSel(evCode, true)} ${evClick(evCode)} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}" data-cycle-idx="1">
                  <span class="dot on"></span>
                  <span class="ev-label">${evLabel}</span>
                  ${mc || `<span class="pill">${scenes[uniqueSceneIds[0]]?.name || uniqueSceneIds[0]}</span>`}
                  <span class="drop-hint" style="padding:0">Drag to cycle</span>
                </div>`);
              } else if (uniqueSceneIds.length > 1) {
                const swatches = uniqueSceneIds.map(sid => miniSceneCard(sid)).join('');
                eventRows.push(`<div ${evSel(evCode, true)} ${evClick(evCode)} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}">
                  <span class="dot on"></span>
                  <span class="ev-label">${evLabel}</span>
                  <span class="ev-swatch-row">${swatches}</span>
                  <span class="drop-hint" style="padding:0">Drag to cycle</span>
                </div>`);
              } else {
                eventRows.push(`<div ${evSel(evCode, true)} ${evClick(evCode)} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}">
                  <span class="dot on"></span>
                  <span class="ev-label">${evLabel}</span>
                  <span class="ev-swatch empty"></span>
                  <span class="pill" title="${escapeHtml(acts)}">${evRules.length} rules</span>
                </div>`);
              }
            } else {
              eventRows.push(`<div ${evSel(evCode)} ${evClick(evCode)} data-remote-id="${id}" data-btn-num="${btnNum}" data-event-code="${evCode}">
                <span class="dot off"></span>
                <span class="ev-label muted">${evLabel}</span>
                <span class="ev-swatch empty"></span>
                <span class="drop-hint" style="padding:0">Drag scene here</span>
              </div>`);
            }
          });
        }

        const hasAnyCfg = evChips.length > 0;

        return `<div class="btn-cell btn-drop-zone" data-remote-id="${id}" data-btn-num="${btnNum}">
          <div class="btn-header">
            <span class="btn-name">${btnName}</span>
            ${evChips.map(c => {
              const lbl = c.cfg.mode === 'cycle' && c.cfg.sceneIds?.length ? `cycle×${c.cfg.sceneIds.length}` : c.cfg.mode;
              return `<span class="btn-cfg-badge" title="${EVENT_NAMES[c.et]} - on-bridge rules">${EVENT_SHORT[c.et]}·${lbl}<span class="cfg-clear" tabindex="0" data-kb role="button" onclick="event.stopPropagation();clearButtonConfig('${id}', ${btnNum}, ${c.code})" title="Clear">&times;</span></span>`;
            }).join('')}
            ${!hasAnyCfg && eventRows.length === 0 ? '<span class="btn-drop-hint">drag scene here</span>' : ''}
            ${cfg ? `<span class="btn-actions"><button class="btn sm danger" onclick="clearButtonConfig('${id}', ${btnNum})">Clear</button></span>` : ''}
          </div>
          <div class="btn-events">${eventRows.join('')}</div>
        </div>`;
      }).join('');

    const cfgPane = _inlineBtnCfg && String(_inlineBtnCfg.sensorId) === String(id)
      ? `<div class="remote-cfg-pane">${inlineBtnCfgHtml(id, _inlineBtnCfg.btnNum, true)}</div>`
      : '';

    return `<div class="holon remote-accordion-item expanded" id="remote-${id}">
      <div class="holon-header">
        <span class="name">${escapeHtml(s.name)}</span>
        <span class="muted" style="font-size:10px">${inputs.length} btns</span>
        ${batteryBadge}
        ${!s.config?.reachable ? '<span class="badge red">unreachable</span>' : ''}
      </div>
      <div class="holon-body">
        <div class="remote-grid">${buttons}</div>
        ${cfgPane}
      </div>
    </div>`;
}

function selectRemote(id) {
  _expandedRemotes = new Set([String(id)]);
  saveExpandedRemotes();
  renderTab();
}

// dropSceneOnLight: applies a scene's lightstate for a single light.
// Finds the lightstate entry for that light in the scene and sends it directly.
async function dropSceneOnLight(lightId, sceneId) {
  if (sceneId.startsWith('_seq_')) {
    const seq = getSequence(sceneId);
    if (!seq || !seq.sceneIds?.length) return;
    // Apply first scene in sequence to this light
    await dropSceneOnLight(lightId, seq.sceneIds[0]);
    return;
  }
  const s = state.scenes?.[sceneId];
  if (!s) return;
  const ls = s.lightstates?.[lightId];
  if (!ls) {
    // No lightstate for this specific light — try recalling the whole scene
    // to its group as a fallback
    if (s.group) {
      await v1Put(`groups/${s.group}/action`, { scene: sceneId });
      for (const [lid, st] of Object.entries(s.lightstates || {})) {
        if (state.lights?.[lid]?.state) Object.assign(state.lights[lid].state, st);
      }
    }
    commitState();
    return;
  }
  const body = {};
  if (ls.on !== undefined) body.on = ls.on;
  if (ls.bri !== undefined) body.bri = ls.bri;
  if (ls.xy) body.xy = ls.xy;
  if (ls.ct) body.ct = ls.ct;
  if (ls.hue != null) body.hue = ls.hue;
  if (ls.sat != null) body.sat = ls.sat;
  await v1Put(`lights/${lightId}/state`, body);
  if (state.lights?.[lightId]?.state) Object.assign(state.lights[lightId].state, body);
  commitState();
}

// dropSceneOnRoom: recalls a scene to a room/group.
// For bridge scenes with a matching group, uses the scene recall API.
// For palette scenes, applies palette colors to the room's lights.
async function dropSceneOnRoom(gid, sceneId) {
  if (sceneId.startsWith('_seq_')) {
    await applySequence(sceneId, gid);
    return;
  }
  const s = state.scenes?.[sceneId];
  if (!s) return;
  if (sceneId.startsWith('_pal_')) {
    await applyPalette(sceneId, gid);
    return;
  }
  // For builtin scenes, find the variant for this room
  if (BUILTIN_SCENES.has(s.name) && String(s.group) !== String(gid)) {
    const roomSceneId = builtinSceneForRoom(s.name, gid);
    if (roomSceneId) {
      await recallSceneToRoom(roomSceneId, gid);
      return;
    }
  }
  await recallSceneToRoom(sceneId, gid);
}

function sequenceScenesForRoom(sceneIds, gid) {
  const ids = sceneIds.map(id => {
    const scene = state.scenes?.[id];
    if (!scene) return null;
    const roomId = BUILTIN_SCENES.has(scene.name) ? builtinSceneForRoom(scene.name, gid) : id;
    const roomScene = state.scenes?.[roomId];
    return roomScene && (!roomScene.group || String(roomScene.group) === String(gid)) ? roomId : null;
  });
  if (ids.some(id => !id)) {
    showToast('Switch cycles require bridge scenes for the selected room. Local palettes and scenes from other rooms cannot be assigned.', 'error');
    return null;
  }
  return ids;
}

// dropSceneOnCycleStep: called when a scene is dropped onto a specific cycle step row.
// Inserts the scene at the given position in the cycle, or appends if at the end.
async function dropSceneOnCycleStep(remoteId, btnNum, sceneId, cycleIdx, eventCode) {
  const evCode = eventCode != null ? eventCode : evCodeFor(btnNum, SHORT_RELEASE);
  const s = state.sensors[remoteId];
  const btnName = BUTTON_NAMES[btnNum] || `Button ${btnNum}`;
  const evLabel = EVENT_NAMES[evTypeOf(evCode)] || `event ${evTypeOf(evCode)}`;

  // If a sequence was dropped, insert all its scenes at the given position
  if (sceneId.startsWith('_seq_')) {
    const seq = getSequence(sceneId);
    if (!seq || !seq.sceneIds?.length) return false;
    const existing = getButtonConfig(remoteId, btnNum, evCode);
    if (existing?.mode === 'cycle' && existing.sceneIds) {
      // Insert all sequence scenes at the cycle position
      const groupId = existing.groupId || _selectedRoom;
      const steps = sequenceScenesForRoom(seq.sceneIds, groupId);
      if (!steps) return false;
      const newIds = [...existing.sceneIds];
      const additions = steps.filter(id => !newIds.includes(id));
      if (!additions.length) return false;
      newIds.splice(cycleIdx, 0, ...additions);
      await cleanupButtonConfig(remoteId, btnNum, evCode);
      const config = await saveButtonCycle(remoteId, btnNum, evCode, groupId, newIds, s, `${btnName} ${evLabel}`);
      if (config) saveButtonConfigLocal(remoteId, btnNum, config, evCode);
      await loadState();
      return true;
    }
    // No existing cycle — assign the whole sequence as a new cycle
    return dropSceneOnButton(remoteId, btnNum, sceneId, evCode);
  }

  const existing = getButtonConfig(remoteId, btnNum, evCode);

  if (existing?.mode === 'cycle' && existing.sceneIds) {
    if (existing.sceneIds.includes(sceneId)) return false;
    // Insert at specific position or append
    if (cycleIdx >= existing.sceneIds.length) {
      existing.sceneIds.push(sceneId);
    } else {
      existing.sceneIds.splice(cycleIdx, 0, sceneId);
    }
    const groupId = existing.groupId || _selectedRoom;
    await cleanupButtonConfig(remoteId, btnNum, evCode);
    const config = await saveButtonCycle(remoteId, btnNum, evCode, groupId, existing.sceneIds, s, `${btnName} ${evLabel}`);
    if (config) saveButtonConfigLocal(remoteId, btnNum, config, evCode);
  } else {
    // No existing cycle config — fall through to normal drop
    return dropSceneOnButton(remoteId, btnNum, sceneId, evCode);
  }
  await loadState();
  return true;
}

// convertToCycle: deletes existing bridge rules for a button event so the button
// is cleared and ready for scene drag-drop to build a proper cycle.
async function convertToCycle(remoteId, btnNum, eventCode) {
  const s = state.sensors[remoteId];
  const btnName = BUTTON_NAMES[btnNum] || `Button ${btnNum}`;
  const rules = getRemoteRules(remoteId);
  const evRules = rules.filter(r => {
    const bc = r.conditions.find(c => c.address?.includes('/buttonevent'));
    return bc && bc.value === String(eventCode);
  });
  if (!evRules.length) return;
  const confirmMsg = `Delete ${evRules.length} existing rule(s) on ${s.name} ${btnName} (${EVENT_NAMES[evTypeOf(eventCode)] || 'event'}) so scenes can be dragged in to build a cycle?`;
  if (!(await confirmDialog(confirmMsg))) return;
  for (const r of evRules) {
    try { await v1Delete(`rules/${r.id}`); } catch (e) { console.warn(`Failed to delete rule ${r.id}:`, e); }
  }
  // Also clean up any counter sensor that was part of these rules
  const behavior = detectButtonBehavior(remoteId, eventCode, rules);
  if (behavior?.counterSensorId) {
    try { await v1Delete(`sensors/${behavior.counterSensorId}`); } catch (e) { console.warn(`Failed to delete counter sensor ${behavior.counterSensorId}:`, e); }
  }
  // Clear any local config for this event
  localStorage.removeItem(btnCfgKey(remoteId, btnNum, eventCode));
  await loadState();
}

// dropSceneOnButton: called when a scene card is dragged onto a remote button event.
// First drop sets scene mode; subsequent drops convert to cycle mode.
// eventCode specifies which press type (e.g. 1002=short_release, 4000=initial_press).
async function dropSceneOnButton(remoteId, btnNum, sceneId, eventCode) {
  const evCode = eventCode != null ? eventCode : evCodeFor(btnNum, SHORT_RELEASE);
  const existing = getButtonConfig(remoteId, btnNum, evCode);
  const s = state.sensors[remoteId];
  const btnName = BUTTON_NAMES[btnNum] || `Button ${btnNum}`;
  const evLabel = EVENT_NAMES[evTypeOf(evCode)] || `event ${evTypeOf(evCode)}`;

  // If a sequence was dropped, assign the entire cycle at once
  if (sceneId.startsWith('_seq_')) {
    const seq = getSequence(sceneId);
    if (!seq || !seq.sceneIds?.length) return false;
    const groupId = _selectedRoom;
    const steps = sequenceScenesForRoom(seq.sceneIds, groupId);
    if (!steps) return false;
    await cleanupButtonConfig(remoteId, btnNum, evCode);
    const config = await saveButtonCycle(remoteId, btnNum, evCode, groupId, steps, s, `${btnName} ${evLabel}`);
    if (config) saveButtonConfigLocal(remoteId, btnNum, config, evCode);
    await loadState();
    return true;
  }

  const sceneName = state.scenes?.[sceneId]?.name || sceneId;

  if (!existing || existing.mode === 'toggle') {
    // First drop: set to scene mode
    await cleanupButtonConfig(remoteId, btnNum, evCode);
    const config = await saveButtonScene(remoteId, btnNum, evCode, sceneId, s, `${btnName} ${evLabel}`);
    if (config) saveButtonConfigLocal(remoteId, btnNum, config, evCode);
  } else if (existing.mode === 'scene') {
    // Second drop on a scene-mode event: convert to cycle mode
    if (existing.sceneId === sceneId) return false; // same scene, no-op
    const groupId = state.scenes?.[existing.sceneId]?.group || state.scenes?.[sceneId]?.group || _selectedRoom;
    const sceneIds = [existing.sceneId, sceneId];
    await cleanupButtonConfig(remoteId, btnNum, evCode);
    const config = await saveButtonCycle(remoteId, btnNum, evCode, groupId, sceneIds, s, `${btnName} ${evLabel}`);
    if (config) saveButtonConfigLocal(remoteId, btnNum, config, evCode);
  } else if (existing.mode === 'cycle') {
    // Additional drop on a cycle-mode event: append scene
    if (existing.sceneIds?.includes(sceneId)) return false; // already in cycle
    existing.sceneIds = existing.sceneIds || [];
    existing.sceneIds.push(sceneId);
    const groupId = existing.groupId || _selectedRoom;
    await cleanupButtonConfig(remoteId, btnNum, evCode);
    const config = await saveButtonCycle(remoteId, btnNum, evCode, groupId, existing.sceneIds, s, `${btnName} ${evLabel}`);
    if (config) saveButtonConfigLocal(remoteId, btnNum, config, evCode);
  } else {
    return false;
  }
  await loadState();
  return true;
}

function renderRemotes() {
  const sensors = state.sensors || {};
  const remotes = Object.entries(sensors).filter(([_, s]) =>
    s.type === 'ZLLSwitch' || s.type === 'ZGPSwitch' || s.type === 'CLIPSwitch'
  );
  if (!remotes.length) return '<div class="card"><p class="muted">No remotes/switches found.</p></div>';
  return remotes.map(([id, s]) => renderRemote(id, s)).join('');
}

function renderRemote(id, s) {
  const rules = getRemoteRules(id);
  const inputs = s.capabilities?.inputs || [];
  const battery = s.config?.battery;
  const batteryBadge = battery != null ?
    (battery > 50 ? '<span class="badge green">' : battery > 15 ? '<span class="badge amber">' : '<span class="badge red">') + `${battery}%</span>` : '';
  const lu = lastUsed(s);

  // Build button cards with events and actions
  const buttons = inputs.map((input, i) => {
    const btnNum = i + 1;
    const btnName = BUTTON_NAMES[btnNum] || `Button ${btnNum}`;
    const events = input.events || [];
    const cfg = getButtonConfig(id, btnNum);
    const cfgSummary = cfg ? configSummaryHtml(cfg) : '';
    const cfgBadge = cfg ? `<span class="btn-cfg-badge">${cfg.mode}</span>` : '';

    // Count total rules across all events for this button
    const totalRules = events.reduce((sum, ev) => {
      const evCode = ev.buttonevent;
      const evRules = rules.filter(r => {
        const bc = r.conditions.find(c => c.address?.includes('/buttonevent'));
        return bc && bc.value === String(evCode);
      });
      return sum + evRules.length;
    }, 0);

    // Build collapsible event details
    const eventDetails = events.map(ev => {
      const evCode = ev.buttonevent;
      const evType = ev.eventtype;
      const evRules = rules.filter(r => {
        const bc = r.conditions.find(c => c.address?.includes('/buttonevent'));
        return bc && bc.value === String(evCode);
      });
      const hasRules = evRules.length > 0;
      const dotClass = hasRules ? 'on' : 'off';
      const ruleCount = evRules.length;
      const actionDescs = evRules.flatMap(r => (r.actions||[]).map(a =>
        describeAction(a, state.groups||{}, state.lights||{}, state.sensors||{}, state.scenes||{})
      ));
      const actionHtml = actionDescs.length ? actionDescs.map(d =>
        `<div style="font-size:10px;color:var(--text-dim);margin-top:2px;padding-left:10px;border-left:1px solid var(--border)">${d}</div>`
      ).join('') : '';
      return `<div class="event-row" tabindex="0" data-kb role="button" onclick="showButtonRules(${id}, ${evCode})" style="cursor:pointer">
        <span class="dot ${dotClass}"></span>
        <span>${EVENT_NAMES[evTypeOf(ev.buttonevent)] || evType}</span>
        <span class="muted mono" style="font-size:9px">${evCode}</span>
        ${ruleCount ? `<span class="pill">${ruleCount}</span>` : ''}
        ${actionHtml}
      </div>`;
    }).join('');

    const eventSummary = totalRules > 0
      ? `<span class="event-toggle" tabindex="0" data-kb role="button" onclick="this.classList.toggle('open'); this.nextElementSibling.classList.toggle('open')">Events (${events.length}, ${totalRules} rules)</span>`
      : `<span class="muted" style="font-size:10px">Events (${events.length}, no rules)</span>`;

    return `<div class="btn-cell">
      <div class="btn-header">
        <span class="btn-name">${btnName}</span>
        ${cfgBadge}
      </div>
      ${cfgSummary}
      <div class="btn-events">
        ${eventSummary}
        <div class="event-detail">${eventDetails}</div>
      </div>
      <div class="btn-actions">
        <button class="btn sm configure-btn" onclick="toggleInlineBtnCfg('${id}', ${btnNum})">${cfg ? 'Reconfigure' : 'Configure'}</button>
        ${cfg ? `<button class="btn sm danger configure-btn" onclick="clearButtonConfig(${id}, ${btnNum})">Clear</button>` : ''}
      </div>
      ${(_inlineBtnCfg && String(_inlineBtnCfg.sensorId) === String(id) && _inlineBtnCfg.btnNum === btnNum) ? inlineBtnCfgHtml(id, btnNum) : ''}
    </div>`;
  }).join('');

  // Rules list
  const rulesHtml = rules.map(r => {
    const actions = (r.actions || []).map(a =>
      describeAction(a, state.groups||{}, state.lights||{}, state.sensors||{}, state.scenes||{})
    ).join('<br>');
    const conditions = (r.conditions || []).map(c => {
      let desc = c.address;
      if (c.address?.includes('/buttonevent')) desc = `button=${c.value}`;
      else if (c.address?.includes('/status')) {
        const sid = c.address.match(/sensors\/(\d+)/)?.[1];
        desc = `sensor ${sid} status ${c.value}`;
      }
      else if (c.operator === 'dx') desc = `${c.address} changed`;
      else if (c.operator === 'ddx') desc = `${c.address} delayed ${c.value}`;
      else desc = `${c.address} ${c.operator} ${c.value||''}`;
      return desc;
    }).join(' AND ');
    return `<div class="rule-item">
      <span class="muted">Rule ${r.id}</span> <span class="muted">${escapeHtml(r.name)}</span>
      <span class="badge ${r.status==='enabled'?'green':'red'}">${r.status}</span>
      <div class="muted" style="font-size:11px">IF ${conditions}</div>
      <div style="font-size:11px">THEN ${actions}</div>
      <button class="btn sm danger" onclick="deleteRule(${r.id})">Delete</button>
    </div>`;
  }).join('');

  return `<div class="holon" id="remote-${id}">
    <div class="holon-header">
      <span class="name">${escapeHtml(s.name)}</span>
      <span class="muted" style="font-size:10px">${s.modelid || s.type} | id ${id}</span>
      ${batteryBadge}
      ${!s.config?.reachable ? '<span class="badge red">unreachable</span>' : ''}
      <div class="actions">
        <span class="muted" style="font-size:10px"${lu ? ` title="${escapeHtml(lu.title)}"` : ''}>Last: ${lu ? `${escapeHtml(lu.desc)} ${lu.rel}` : 'never'}</span>
      </div>
    </div>
    <div class="holon-body">
      <div class="remote-grid">${buttons}</div>
      <div class="collapsible" tabindex="0" data-kb role="button" onclick="this.classList.toggle('open')">Rules (${rules.length})</div>
      <div class="collapsible-content"><div class="rule-list">${rulesHtml || '<p class="muted">No rules</p>'}</div></div>
    </div>
  </div>`;
}

function showButtonRules(sensorId, eventCode) {
  const rules = getRemoteRules(sensorId).filter(r => {
    const bc = r.conditions.find(c => c.address?.includes('/buttonevent'));
    return bc && bc.value === String(eventCode);
  });
  const s = state.sensors[sensorId];
  const btnNum = btnOfEvCode(eventCode);
  const evType = EVENT_NAMES[evTypeOf(eventCode)];
  const html = rules.map(r => {
    const actions = (r.actions || []).map(a =>
      describeAction(a, state.groups||{}, state.lights||{}, state.sensors||{}, state.scenes||{})
    ).join('<br>');
    return `<div class="rule-item">
      <span class="muted">Rule ${r.id}</span> <span class="muted">${escapeHtml(r.name)}</span>
      <span class="badge ${r.status==='enabled'?'green':'red'}">${r.status}</span>
      <div style="font-size:11px">THEN ${actions}</div>
      <button class="btn sm" onclick="editRule(${r.id})">Edit</button>
      <button class="btn sm danger" onclick="deleteRule(${r.id})">Delete</button>
    </div>`;
  }).join('');
  showDialog(`
    <h2>${escapeHtml(s.name)} - ${BUTTON_NAMES[btnNum]||'Button '+btnNum} - ${evType}</h2>
    <p class="muted" style="margin-bottom:12px">Event code: ${eventCode} | ${rules.length} rule(s)</p>
    <div class="rule-list">${html || '<p class="muted">No rules for this event.</p>'}</div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Close</button>
      <button class="btn primary" onclick="addButtonRule(${sensorId}, ${eventCode})">+ Add Rule</button>
    </div>
  `);
}

function addButtonRule(sensorId, eventCode) {
  const groups = state.groups || {};
  const scenes = state.scenes || {};
  const groupOpts = Object.entries(groups).map(([gid, g]) => `<option value="${gid}">${escapeHtml(g.name)}</option>`).join('');
  const sceneOpts = Object.entries(scenes).map(([sid, s]) => `<option value="${sid}">${escapeHtml(s.name)}</option>`).join('');
  showDialog(`
    <h2>Add Button Rule</h2>
    <p class="muted">Sensor ${sensorId}, event ${eventCode}</p>
    <div class="form-row"><label>Action Target</label>
      <select id="dlg-target-type" onchange="toggleTarget()">
        <option value="scene">Recall Scene</option>
        <option value="group">Group Action</option>
      </select>
    </div>
    <div id="scene-target" class="form-row"><label>Scene</label><select id="dlg-scene">${sceneOpts}</select></div>
    <div id="group-target" class="form-row" style="display:none"><label>Group</label><select id="dlg-group">${groupOpts}</select></div>
    <div id="group-opts" style="display:none">
      <div class="form-row"><label>On/Off</label><select id="dlg-on"><option value="">-</option><option value="true">On</option><option value="false">Off</option></select></div>
      <div class="form-row"><label>Brightness (0-254)</label><input id="dlg-bri" type="number" min="0" max="254" placeholder="leave empty for no change"></div>
      <div class="form-row"><label>Brightness Increment (-254..254)</label><input id="dlg-bri-inc" type="number" placeholder="leave empty for no change"></div>
      <div class="form-row"><label>Color Temp (153-500)</label><input id="dlg-ct" type="number" min="153" max="500" placeholder="leave empty"></div>
    </div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="createButtonRule(${sensorId}, ${eventCode})">Create</button>
    </div>
  `);
}

function toggleTarget() {
  const type = document.getElementById('dlg-target-type').value;
  document.getElementById('scene-target').style.display = type === 'scene' ? '' : 'none';
  document.getElementById('group-target').style.display = type === 'group' ? '' : 'none';
  document.getElementById('group-opts').style.display = type === 'group' ? '' : 'none';
}

async function createButtonRule(sensorId, eventCode) {
  const targetType = document.getElementById('dlg-target-type').value;
  let address, body;
  if (targetType === 'scene') {
    const sceneId = document.getElementById('dlg-scene').value;
    const scene = state.scenes[sceneId];
    address = scene.group ? `/groups/${scene.group}/action` : `/groups/0/action`;
    body = { scene: sceneId };
  } else {
    const gid = document.getElementById('dlg-group').value;
    address = `/groups/${gid}/action`;
    body = {};
    const onVal = document.getElementById('dlg-on').value;
    if (onVal) body.on = onVal === 'true';
    const bri = document.getElementById('dlg-bri').value;
    if (bri) body.bri = parseInt(bri);
    const briInc = document.getElementById('dlg-bri-inc').value;
    if (briInc) body.bri_inc = parseInt(briInc);
    const ct = document.getElementById('dlg-ct').value;
    if (ct) body.ct = parseInt(ct);
  }
  const rule = {
    name: `Button ${sensorId} event ${eventCode}`,
    conditions: [
      { address: `/sensors/${sensorId}/state/buttonevent`, operator: 'eq', value: String(eventCode) },
      { address: `/sensors/${sensorId}/state/lastupdated`, operator: 'dx' },
    ],
    actions: [{ address, method: 'PUT', body }],
    status: 'enabled',
    recycle: false,
  };
  const resp = await v1Post('rules', rule);
  const newId = resp?.success?.id;
  if (newId) state.rules[newId] = { ...rule, owner: '' };
  closeDialog();
  commitState();
}

// ─────────────────────────────────────────────────────────────
// Button configuration system.
// Each button on a remote can be configured in one of three modes:
//   toggle — short press toggles a group on/off (checks group all_on state)
//   scene  — short press recalls a single scene
//   cycle  — each press cycles through a list of scenes (uses a
//            CLIPGenericStatus counter sensor to track position)
//
// Config is stored in localStorage under key `btn_cfg_<sid>_<btn>`.
// The config records which rules and virtual sensors were created so
// they can be cleaned up when reconfiguring or clearing.
// ─────────────────────────────────────────────────────────────

const BTN_CFG_PREFIX = 'btn_cfg_';
const SHORT_RELEASE = 2;

function btnCfgKey(sensorId, btnNum, eventCode) {
  const ev = eventCode != null ? `_ev${eventCode}` : '';
  return `${BTN_CFG_PREFIX}${sensorId}_${btnNum}${ev}`;
}

function getButtonConfig(sensorId, btnNum, eventCode) {
  // Stored configs (written by this app) win. If none exists, derive the
  // config from live bridge rules so foreign/restored setups still display
  // and can be managed or cleared.
  const stored = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
  if (eventCode != null) {
    const cfg = stored(btnCfgKey(sensorId, btnNum, eventCode));
    if (cfg) return cfg;
    if (eventCode === evCodeFor(btnNum, SHORT_RELEASE)) {
      const legacy = stored(btnCfgKey(sensorId, btnNum));
      if (legacy) return legacy;
    }
    return deriveButtonConfig(sensorId, btnNum, eventCode);
  }
  const legacy = stored(btnCfgKey(sensorId, btnNum));
  if (legacy) return legacy;
  return deriveButtonConfig(sensorId, btnNum, evCodeFor(btnNum, SHORT_RELEASE));
}

// deriveButtonConfig: reconstructs a config object (same shape as the stored
// ones, plus derived:true) by scanning bridge rules for this button event.
// This makes configs survive localStorage loss and exposes foreign rules
// (e.g. Hue Essentials automations) as manageable configs.
function deriveButtonConfig(sensorId, btnNum, eventCode) {
  const rules = getRemoteRules(sensorId).filter(r => {
    const bc = r.conditions.find(c => c.address?.includes('/buttonevent'));
    return bc && bc.value === String(eventCode);
  });
  if (!rules.length) return null;
  const behavior = detectButtonBehavior(sensorId, eventCode, rules);
  if (!behavior || behavior.type === 'other') return null;
  const cfg = { mode: behavior.type, eventCode, ruleIds: rules.map(r => r.id), derived: true };
  if (behavior.type === 'scene') {
    cfg.sceneId = behavior.sceneId;
    cfg.groupId = behavior.groupId;
  } else if (behavior.type === 'cycle') {
    cfg.sceneIds = behavior.sceneIds;
    cfg.groupId = behavior.groupId;
    cfg.counterSensorId = behavior.counterSensorId;
  } else if (behavior.type === 'toggle') {
    cfg.groupId = behavior.groupIds?.[0];
  }
  return cfg;
}

// reconcileButtonConfigs: prunes stored button configs whose bridge resources
// (rules, counter sensor) no longer exist. Prevents stale entries from lying
// about a button's behavior after external deletions. Runs after state load.
function reconcileButtonConfigs() {
  const rules = state.rules || {};
  const sensors = state.sensors || {};
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (!key?.startsWith(BTN_CFG_PREFIX)) continue;
    let cfg;
    try { cfg = JSON.parse(localStorage.getItem(key)); } catch { localStorage.removeItem(key); continue; }
    if (!cfg || typeof cfg !== 'object') { localStorage.removeItem(key); continue; }
    let dirty = false;
    if (Array.isArray(cfg.ruleIds)) {
      const kept = cfg.ruleIds.filter(rid => rules[rid]);
      if (kept.length !== cfg.ruleIds.length) { cfg.ruleIds = kept; dirty = true; }
    }
    if (cfg.counterSensorId && !sensors[cfg.counterSensorId]) { delete cfg.counterSensorId; dirty = true; }
    if (!dirty) continue;
    const hasResources = (cfg.ruleIds?.length || 0) > 0 || cfg.counterSensorId;
    if (hasResources) localStorage.setItem(key, JSON.stringify(cfg));
    else localStorage.removeItem(key);
  }
}

function saveButtonConfigLocal(sensorId, btnNum, config, eventCode) {
  localStorage.setItem(btnCfgKey(sensorId, btnNum, eventCode), JSON.stringify(config));
}

function configSummaryHtml(cfg) {
  if (!cfg) return '';
  const groups = state.groups || {};
  const scenes = state.scenes || {};
  if (cfg.mode === 'toggle') {
    const gname = groups[cfg.groupId]?.name || cfg.groupId;
    return `<div class="btn-config-summary">
      <span class="cfg-label">Toggle</span> <span class="cfg-detail">${gname}</span>
    </div>`;
  }
  if (cfg.mode === 'scene') {
    const sname = scenes[cfg.sceneId]?.name || cfg.sceneId;
    return `<div class="btn-config-summary">
      <span class="cfg-label">Scene</span> <span class="cfg-detail">${sname}</span>
    </div>`;
  }
  if (cfg.mode === 'cycle') {
    const names = cfg.sceneIds.map(id => scenes[id]?.name || id);
    return `<div class="btn-config-summary">
      <span class="cfg-label">Cycle (${names.length})</span> <span class="cfg-detail">${names.join(' -> ')}</span>
    </div>`;
  }
  return '';
}

let _cfgDlg = null; // { sensorId, btnNum, eventCode, mode, sceneId }
const CFG_MODE_DESCS = {
  toggle: 'Short press toggles the selected group on or off.\nUses two rules that check the group\'s all_on state.',
  scene: 'Short press recalls a single scene on its original group.',
  cycle: 'Each press cycles to the next scene in the list. Uses a CLIPGenericStatus counter sensor to track position. After the last scene, it wraps back to the first.',
};

// _inlineBtnCfg: which button event is loaded in the config pane. Only one
// can be active at a time, which keeps the cfg-* element IDs unique.
let _inlineBtnCfg = null; // { sensorId, btnNum, eventCode }

// initBtnCfg: seeds the config pane's working state (_cfgDlg,
// _draftCycleScenes) for a button event without re-rendering.
// forceMode preselects a mode (e.g. 'cycle' from a +repeat row).
function initBtnCfg(sensorId, btnNum, eventCode, forceMode = null) {
  const s = state.sensors[sensorId];
  // Offer only the event types this button's hardware actually emits.
  const input = s.capabilities?.inputs?.[btnNum - 1];
  const emitted = (input?.events || []).map(e => e.buttonevent);
  const evTypes = emitted.length ? emitted : [0, 1, 2, 3, 4].map(et => evCodeFor(btnNum, et));
  const defaultEv = emitted.includes(evCodeFor(btnNum, SHORT_RELEASE))
    ? evCodeFor(btnNum, SHORT_RELEASE) : evTypes[0];
  const evCode = eventCode != null ? eventCode
    : (getButtonConfig(sensorId, btnNum)?.eventCode ?? defaultEv);
  const existing = getButtonConfig(sensorId, btnNum, evCode);
  _draftCycleScenes = [...(existing?.sceneIds || [])];
  _cfgDlg = { sensorId, btnNum, eventCode: evCode, mode: forceMode || existing?.mode || 'toggle', sceneId: existing?.sceneId || '' };
  _inlineBtnCfg = { sensorId: String(sensorId), btnNum, eventCode: evCode };
}

// selectBtnEvent: event-row click - loads that event into the always-on
// config pane at the bottom of the remote card.
function selectBtnEvent(sensorId, btnNum, eventCode, forceMode = null) {
  initBtnCfg(sensorId, btnNum, eventCode, forceMode);
  renderTab();
  if (document.getElementById('cfg-mode')) onCfgModeChange();
}

function openInlineBtnCfg(sensorId, btnNum, eventCode, forceMode = null) {
  initBtnCfg(sensorId, btnNum, eventCode, forceMode);
  renderTab();
  if (document.getElementById('cfg-mode')) onCfgModeChange();
  document.querySelector('.remote-cfg-pane')?.scrollIntoView({ block: 'nearest' });
}

function closeInlineBtnCfg() {
  _inlineBtnCfg = null;
  _cfgDlg = null;
  renderTab();
}

function toggleInlineBtnCfg(sensorId, btnNum, evCode, forceMode = null) {
  const sameRow = _inlineBtnCfg && String(_inlineBtnCfg.sensorId) === String(sensorId)
    && _inlineBtnCfg.btnNum === btnNum && _inlineBtnCfg.eventCode === evCode && !forceMode;
  if (sameRow) { closeInlineBtnCfg(); return; }
  openInlineBtnCfg(sensorId, btnNum, evCode, forceMode);
}

// inlineBtnCfgHtml: the config editor for the selected button event.
// Rendered statically in the remote card's cfg pane (inPane) or as an
// anchored popup inside a btn-cell on the Remotes tab.
function inlineBtnCfgHtml(sensorId, btnNum, inPane = false) {
  const evCode = _cfgDlg.eventCode;
  const existing = getButtonConfig(sensorId, btnNum, evCode);
  const scenes = state.scenes || {};
  const prevMode = _cfgDlg.mode;
  const prevGroup = existing?.groupId || '';
  const groupRadio = field => Object.entries(state.groups || {})
    .filter(([_, g]) => g.type !== 'Entertainment')
    .map(([gid, g]) => `<button type="button" class="mode-opt${String(gid) === String(prevGroup) ? ' selected' : ''}" data-gid="${gid}" role="radio" aria-checked="${String(gid) === String(prevGroup)}" onclick="cfgDlgSetGroup('${field}', '${gid}')">${escapeHtml(g.name)}</button>`).join('');

  const cycleListHtml = _draftCycleScenes.map((sid, i) => {
    const sname = scenes[sid]?.name || sid;
    return `<div class="cycle-item" data-scene-id="${sid}">
      <span class="cycle-num">${i + 1}</span>
      <span class="cycle-name">${escapeHtml(sname)}</span>
      <span class="cycle-up" tabindex="0" data-kb role="button" onclick="cycleMoveScene('${sensorId}', ${btnNum}, ${i}, -1)">\u2191</span>
      <span class="cycle-down" tabindex="0" data-kb role="button" onclick="cycleMoveScene('${sensorId}', ${btnNum}, ${i}, 1)">\u2193</span>
      <span class="cycle-remove" tabindex="0" data-kb role="button" onclick="cycleRemoveScene('${sensorId}', ${btnNum}, ${i})">\u00d7</span>
    </div>`;
  }).join('');

  const evName = EVENT_NAMES[evTypeOf(evCode)] || `event ${evCode}`;
  const btnName = BUTTON_NAMES[btnNum] || `Button ${btnNum}`;
  return `<div class="btn-cfg-inline">
    <div class="form-row"><label>${escapeHtml(btnName)} - ${escapeHtml(evName)} - mode</label>
      <div class="mode-radio" role="radiogroup">
        <button type="button" class="mode-opt${prevMode==='toggle'?' selected':''}" data-mode="toggle" role="radio" aria-checked="${prevMode==='toggle'}" onclick="cfgDlgSetMode('toggle')">Toggle On/Off</button>
        <button type="button" class="mode-opt${prevMode==='scene'?' selected':''}" data-mode="scene" role="radio" aria-checked="${prevMode==='scene'}" onclick="cfgDlgSetMode('scene')">Recall Scene</button>
        <button type="button" class="mode-opt${prevMode==='cycle'?' selected':''}" data-mode="cycle" role="radio" aria-checked="${prevMode==='cycle'}" onclick="cfgDlgSetMode('cycle')">Cycle Scenes</button>
      </div>
      <input type="hidden" id="cfg-mode" value="${prevMode}">
    </div>
    <div class="mode-desc" id="cfg-mode-desc">${CFG_MODE_DESCS[prevMode] || ''}</div>

    <div id="cfg-scene-section" style="display:${prevMode === 'scene' ? '' : 'none'}">
      <div class="form-row"><label>Scene to Recall</label>
        <div id="cfg-scene-picker">${cfgScenePickerHtml('scene')}</div>
      </div>
    </div>

    <div id="cfg-cycle-section" style="display:${prevMode === 'cycle' ? '' : 'none'}">
      <div class="form-row"><label>Scene Cycle Order</label>
        <div class="cycle-list" id="cfg-cycle-list">${cycleListHtml || '<p class="muted">No scenes added yet.</p>'}</div>
        <div class="muted" style="font-size:9px;margin:4px 0 2px">Click a scene to add it:</div>
        <div id="cfg-cycle-picker">${cfgScenePickerHtml('cycle')}</div>
      </div>
    </div>

    <div class="dlg-error" id="cfg-error"></div>
    <div class="btn-actions" style="justify-content:flex-end;margin-top:6px;align-items:center">
      <div class="cfg-actions-group" id="cfg-toggle-section" style="display:${prevMode === 'toggle' ? 'flex' : 'none'}">
        <div class="group-radio" role="radiogroup">${groupRadio('cfg-toggle-group')}</div>
        <input type="hidden" id="cfg-toggle-group" value="${prevGroup}">
      </div>
      <div class="cfg-actions-group" id="cfg-cycle-group-row" style="display:${prevMode === 'cycle' ? 'flex' : 'none'}">
        <div class="group-radio" role="radiogroup">${groupRadio('cfg-cycle-group')}</div>
        <input type="hidden" id="cfg-cycle-group" value="${prevGroup}">
      </div>
      ${inPane
        ? `<button class="btn sm" onclick="selectBtnEvent('${sensorId}', ${btnNum}, ${_cfgDlg.eventCode})">Reset</button>`
        : `<button class="btn sm" onclick="closeInlineBtnCfg()">Cancel</button>`}
      <button class="btn sm primary" onclick="saveButtonConfig('${sensorId}', ${btnNum})">Save</button>
    </div>
  </div>`;
}

// cfgScenePickerHtml: grouped swatch picker for bridge scenes. mode 'scene'
// renders a single-select picker; 'cycle' dims scenes already in the draft
// list and appends on click.
function cfgScenePickerHtml(mode) {
  const scenes = state.scenes || {};
  const groups = state.groups || {};
  const byGroup = {};
  for (const [sid, sc] of Object.entries(scenes)) {
    (byGroup[sc.group || ''] ||= []).push([sid, sc]);
  }
  const sections = Object.entries(byGroup)
    .sort(([a], [b]) => (groups[a]?.name || 'zz').localeCompare(groups[b]?.name || 'zz'))
    .map(([gid, list]) => {
      const gname = gid ? (groups[gid]?.name || `Group ${gid}`) : 'Ungrouped';
      const cards = list.map(([sid]) => {
        const cls = mode === 'scene' && _cfgDlg?.sceneId === sid ? ' selected'
          : mode === 'cycle' && _draftCycleScenes.includes(sid) ? ' in-cycle' : '';
        const fn = mode === 'scene' ? `cfgDlgPickScene('${sid}')` : `cycleAddSceneById('${sid}')`;
        return `<span class="picker-card${cls}" tabindex="0" data-kb role="button" data-sid="${sid}" onclick="${fn}">${miniSceneCard(sid)}</span>`;
      }).join('');
      return `<div class="picker-group">${escapeHtml(gname)}</div>${cards}`;
    }).join('');
  return `<div class="scene-picker">${sections || '<p class="muted">No scenes</p>'}</div>`;
}

function cfgDlgPickScene(sid) {
  _cfgDlg.sceneId = sid;
  document.querySelectorAll('#cfg-scene-picker .picker-card').forEach(el =>
    el.classList.toggle('selected', el.dataset.sid === sid));
}

function cycleAddSceneById(sid) {
  if (_draftCycleScenes.includes(sid)) return;
  _draftCycleScenes.push(sid);
  refreshCycleList(_cfgDlg.sensorId, _cfgDlg.btnNum);
  const picker = document.getElementById('cfg-cycle-picker');
  if (picker) picker.innerHTML = cfgScenePickerHtml('cycle');
}

function cfgDlgSetMode(mode) {
  document.getElementById('cfg-mode').value = mode;
  _cfgDlg.mode = mode;
  document.querySelectorAll('.mode-radio .mode-opt').forEach(el => {
    const on = el.dataset.mode === mode;
    el.classList.toggle('selected', on);
    el.setAttribute('aria-checked', on);
  });
  onCfgModeChange();
}

function cfgDlgSetGroup(field, gid) {
  document.getElementById(field).value = gid;
  const radio = document.getElementById(field).previousElementSibling;
  radio?.querySelectorAll('.mode-opt').forEach(el => {
    const on = el.dataset.gid === String(gid);
    el.classList.toggle('selected', on);
    el.setAttribute('aria-checked', on);
  });
}

function onCfgModeChange() {
  const mode = document.getElementById('cfg-mode').value;
  document.getElementById('cfg-toggle-section').style.display = mode === 'toggle' ? 'flex' : 'none';
  document.getElementById('cfg-scene-section').style.display = mode === 'scene' ? '' : 'none';
  document.getElementById('cfg-cycle-section').style.display = mode === 'cycle' ? '' : 'none';
  document.getElementById('cfg-cycle-group-row').style.display = mode === 'cycle' ? 'flex' : 'none';
  document.getElementById('cfg-mode-desc').textContent = CFG_MODE_DESCS[mode] || '';
}

let _draftCycleScenes = [];
function cycleRemoveScene(sensorId, btnNum, index) {
  _draftCycleScenes.splice(index, 1);
  refreshCycleList(sensorId, btnNum);
}

function cycleMoveScene(sensorId, btnNum, index, dir) {
  const newIndex = index + dir;
  if (newIndex < 0 || newIndex >= _draftCycleScenes.length) return;
  [_draftCycleScenes[index], _draftCycleScenes[newIndex]] = [_draftCycleScenes[newIndex], _draftCycleScenes[index]];
  refreshCycleList(sensorId, btnNum);
}

function refreshCycleList(sensorId, btnNum) {
  const scenes = state.scenes || {};
  const ids = _draftCycleScenes;
  const html = ids.length ? ids.map((sid, i) => {
    const sname = scenes[sid]?.name || sid;
    return `<div class="cycle-item" data-scene-id="${sid}">
      <span class="cycle-num">${i + 1}</span>
      <span class="cycle-name">${escapeHtml(sname)}</span>
      <span class="cycle-up" tabindex="0" data-kb role="button" onclick="cycleMoveScene('${sensorId}', ${btnNum}, ${i}, -1)">\u2191</span>
      <span class="cycle-down" tabindex="0" data-kb role="button" onclick="cycleMoveScene('${sensorId}', ${btnNum}, ${i}, 1)">\u2193</span>
      <span class="cycle-remove" tabindex="0" data-kb role="button" onclick="cycleRemoveScene('${sensorId}', ${btnNum}, ${i})">\u00d7</span>
    </div>`;
  }).join('') : '<p class="muted">No scenes added yet.</p>';
  document.getElementById('cfg-cycle-list').innerHTML = html;
}

async function saveButtonConfig(sensorId, btnNum) {
  const mode = document.getElementById('cfg-mode').value;
  const eventCode = _cfgDlg?.eventCode ?? evCodeFor(btnNum, SHORT_RELEASE);
  const err = msg => { document.getElementById('cfg-error').textContent = msg; };
  const s = state.sensors[sensorId];
  const btnName = BUTTON_NAMES[btnNum] || `Button ${btnNum}`;
  if (mode === 'scene' && !_cfgDlg?.sceneId) { err('Pick a scene.'); return; }
  if (mode === 'cycle') {
    if (!_draftCycleScenes.length) { err('Add at least one scene to the cycle list.'); return; }
    const groupId = document.getElementById('cfg-cycle-group').value;
    if (_draftCycleScenes.some(id => state.scenes?.[id]?.group && String(state.scenes[id].group) !== groupId)) {
      err('All group scenes in a cycle must belong to the selected room.');
      return;
    }
  }

  await cleanupButtonConfig(sensorId, btnNum, eventCode);

  let config;
  if (mode === 'toggle') {
    const groupId = document.getElementById('cfg-toggle-group').value;
    config = await saveButtonToggle(sensorId, btnNum, eventCode, groupId, s, btnName);
  } else if (mode === 'scene') {
    config = await saveButtonScene(sensorId, btnNum, eventCode, _cfgDlg.sceneId, s, btnName);
  } else if (mode === 'cycle') {
    const groupId = document.getElementById('cfg-cycle-group').value;
    config = await saveButtonCycle(sensorId, btnNum, eventCode, groupId, _draftCycleScenes, s, btnName);
  }

  if (config) {
    saveButtonConfigLocal(sensorId, btnNum, config, eventCode);
  }
  initBtnCfg(sensorId, btnNum, eventCode);
  loadState();
}

const HUE_V1_NAME_LIMIT = 32;
function bridgeGeneratedName(label, suffix) {
  const tail = ` ${suffix}`;
  const encoder = new TextEncoder();
  let prefix = '';
  for (const char of label.replace(/^Switch\s+/i, '').replaceAll('/', ' ')) {
    if (encoder.encode(prefix + char + tail).length > HUE_V1_NAME_LIMIT) break;
    prefix += char;
  }
  return prefix.trimEnd() + tail;
}

// bridgePostId: extracts the created resource id from a v1 API create response.
// The bridge returns an array [{success:{id:"N"}}], not a bare object.
function bridgePostId(resp) {
  return resp?.success?.id ?? resp?.[0]?.success?.id ?? null;
}

async function saveButtonToggle(sensorId, btnNum, eventCode, groupId, s, btnName) {
  const gname = state.groups?.[groupId]?.name || groupId;
  const ruleBase = {
    conditions: [
      { address: `/sensors/${sensorId}/state/buttonevent`, operator: 'eq', value: String(eventCode) },
      { address: `/sensors/${sensorId}/state/lastupdated`, operator: 'dx' },
    ],
    status: 'enabled',
    recycle: false,
  };
  const ruleOn = await v1Post('rules', {
    ...ruleBase,
    name: bridgeGeneratedName(`${s.name} ${btnName}`, `${sensorId}-${eventCode}-on`),
    conditions: [...ruleBase.conditions,
      { address: `/groups/${groupId}/state/all_on`, operator: 'eq', value: 'false' }],
    actions: [{ address: `/groups/${groupId}/action`, method: 'PUT', body: { on: true } }],
  });
  const ruleIds = [bridgePostId(ruleOn)].filter(Boolean);
  saveButtonConfigLocal(sensorId, btnNum, { mode: 'toggle', groupId, ruleIds, eventCode }, eventCode);
  const ruleOff = await v1Post('rules', {
    ...ruleBase,
    name: bridgeGeneratedName(`${s.name} ${btnName}`, `${sensorId}-${eventCode}-off`),
    conditions: [...ruleBase.conditions,
      { address: `/groups/${groupId}/state/all_on`, operator: 'eq', value: 'true' }],
    actions: [{ address: `/groups/${groupId}/action`, method: 'PUT', body: { on: false } }],
  });
  const offId = bridgePostId(ruleOff);
  if (offId) ruleIds.push(offId);
  return { mode: 'toggle', groupId, ruleIds, eventCode };
}

async function saveButtonScene(sensorId, btnNum, eventCode, sceneId, s, btnName) {
  const scene = state.scenes?.[sceneId];
  const addr = scene?.group ? `/groups/${scene.group}/action` : `/groups/0/action`;
  const resp = await v1Post('rules', {
    name: bridgeGeneratedName(`${s.name} ${scene?.name || sceneId}`, `${sensorId}-${eventCode}-s${String(sceneId).slice(-4)}`),
    conditions: [
      { address: `/sensors/${sensorId}/state/buttonevent`, operator: 'eq', value: String(eventCode) },
      { address: `/sensors/${sensorId}/state/lastupdated`, operator: 'dx' },
    ],
    actions: [{ address: addr, method: 'PUT', body: { scene: sceneId } }],
    status: 'enabled',
    recycle: false,
  });
  const ruleIds = [];
  const newRuleId = bridgePostId(resp);
  if (newRuleId) ruleIds.push(newRuleId);
  return { mode: 'scene', sceneId, ruleIds, eventCode };
}

async function saveButtonCycle(sensorId, btnNum, eventCode, groupId, sceneIds, s, btnName, storageEventCode = eventCode) {
  const counterResp = await v1Post('sensors', {
    name: bridgeGeneratedName(`${s.name} ${btnName}`, `${sensorId}-${eventCode}-counter`),
    type: 'CLIPGenericStatus',
    modelid: 'PHA_STATE',
    manufacturername: 'hue-config-thing',
    swversion: '1.0',
    uniqueid: `cyclecounter_${sensorId}_${btnNum}_${eventCode}`,
  });
  const counterSensorId = bridgePostId(counterResp);
  if (!counterSensorId) throw new Error('Bridge did not return a counter sensor id');
  const config = { mode: 'cycle', groupId, sceneIds: [...sceneIds], counterSensorId, ruleIds: [], eventCode };
  saveButtonConfigLocal(sensorId, btnNum, config, storageEventCode);
  await v1Put(`sensors/${counterSensorId}/state`, { status: 0 });

  const n = sceneIds.length;
  const ruleIds = config.ruleIds;
  for (let i = 0; i < n; i++) {
    const nextStatus = (i + 1) % n;
    const scene = state.scenes?.[sceneIds[i]];
    const sceneName = scene?.name || sceneIds[i];
    const resp = await v1Post('rules', {
      name: bridgeGeneratedName(`${s.name} ${sceneName}`, `${sensorId}-${eventCode}-c${i + 1}-${String(sceneIds[i]).slice(-4)}`),
      conditions: [
        { address: `/sensors/${sensorId}/state/buttonevent`, operator: 'eq', value: String(eventCode) },
        { address: `/sensors/${sensorId}/state/lastupdated`, operator: 'dx' },
        { address: `/sensors/${counterSensorId}/state/status`, operator: 'eq', value: String(i) },
      ],
      actions: [
        { address: `/groups/${groupId}/action`, method: 'PUT', body: { scene: sceneIds[i] } },
        { address: `/sensors/${counterSensorId}/state`, method: 'PUT', body: { status: nextStatus } },
      ],
      status: 'enabled',
      recycle: false,
    });
    const ruleId = bridgePostId(resp);
    if (!ruleId) throw new Error(`Bridge did not return a rule id for step ${i + 1}`);
    ruleIds.push(ruleId);
    saveButtonConfigLocal(sensorId, btnNum, config, storageEventCode);
  }
  return config;
}

async function cleanupButtonConfig(sensorId, btnNum, eventCode) {
  const cfg = getButtonConfig(sensorId, btnNum, eventCode);
  if (!cfg) return;
  // Only mirror deletion progress into localStorage when a stored entry
  // actually exists; derived configs leave storage untouched.
  const eventKey = btnCfgKey(sensorId, btnNum, eventCode);
  const legacyKey = btnCfgKey(sensorId, btnNum);
  const storedKey = (eventCode != null && localStorage.getItem(eventKey)) ? eventKey
    : localStorage.getItem(legacyKey) ? legacyKey : null;
  const persist = () => { if (storedKey) localStorage.setItem(storedKey, JSON.stringify(cfg)); };
  for (const rid of cfg.ruleIds || []) {
    await v1Delete(`rules/${rid}`);
    cfg.ruleIds = cfg.ruleIds.filter(id => id !== rid);
    persist();
  }
  if (cfg.counterSensorId) {
    await v1Delete(`sensors/${cfg.counterSensorId}`);
    delete cfg.counterSensorId;
    persist();
  }
  if (storedKey) localStorage.removeItem(storedKey);
}

async function clearButtonConfig(sensorId, btnNum, eventCode) {
  const s = state.sensors[sensorId];
  const btnName = BUTTON_NAMES[btnNum] || `Button ${btnNum}`;
  const evLabel = eventCode != null ? ` ${EVENT_NAMES[evTypeOf(eventCode)] || ''}` : '';
  const cfg = getButtonConfig(sensorId, btnNum, eventCode);
  if (!cfg) return;
  if (!(await confirmDialog(`Clear configuration for ${s.name} ${btnName}${evLabel}? This deletes ${cfg.ruleIds?.length || 0} rule(s)${cfg.counterSensorId ? ' and 1 counter sensor' : ''}.`))) return;
  await cleanupButtonConfig(sensorId, btnNum, eventCode);
  loadState();
}

function initRemotes() {
  // Collapsible sections are handled via onclick in HTML
}

// ─────────────────────────────────────────────────────────────
// Rules.
// Bridge rules are the automation engine (conditions → actions).
// The bridge has a hard limit of 200 rules — the overview shows usage as a
// percentage. Rules can be created/edited/deleted here, including raw JSON
// editing for conditions and actions.
// ─────────────────────────────────────────────────────────────
const _ruleFilters = { search: '', status: '', type: '', owner: '' };
const _expandedRuleIds = new Set();
function renderRules() {
  const rules = state.rules || {};
  const whitelist = state.whitelist || {};
  const entries = Object.entries(rules);
  const types = [...new Set(entries.map(([_, r]) => classifyRule(r)))].sort();
  const owners = [...new Set(entries.map(([_, r]) => r.owner).filter(Boolean))].sort();
  const rows = entries.map(([id, r]) => {
    const ownerName = whitelist[r.owner]?.name || (r.owner ? r.owner.slice(0, 12) + '...' : 'Unknown');
    const ruleType = classifyRule(r);
    return `<tr class="rule-row" data-rule-id="${id}" data-expanded="${_expandedRuleIds.has(id)}" data-status="${escapeHtml(r.status || '')}" data-type="${ruleType}" data-owner="${escapeHtml(r.owner || '')}">
      <td>${id}</td>
      <td><span class="badge blue" style="margin-right:4px">${ruleType}</span>${escapeHtml(r.name || '-')}
        <div class="muted" style="font-size:10px">${escapeHtml(ownerName)}</div></td>
      <td><span class="badge ${r.status==='enabled'?'green':'red'}">${escapeHtml(r.status || '?')}</span></td>
      <td class="muted">${r.timestriggered || 0}</td>
      <td class="muted">${escapeHtml(r.lasttriggered || 'never')}</td>
      <td>
        <button class="btn sm" aria-expanded="${_expandedRuleIds.has(id)}" aria-controls="rule-detail-${id}" onclick="toggleRuleDetails(this)">Details</button>
        <button class="btn sm" onclick="toggleRule(${id})">${r.status==='enabled'?'Disable':'Enable'}</button>
        <button class="btn sm danger" onclick="deleteRule(${id})">Delete</button>
      </td>
    </tr><tr class="rule-detail" id="rule-detail-${id}" style="display:none"><td colspan="6">
      <strong>Conditions</strong><pre>${escapeHtml(JSON.stringify(r.conditions || [], null, 2))}</pre>
      <strong>Actions</strong><pre>${escapeHtml(JSON.stringify(r.actions || [], null, 2))}</pre>
      <button class="btn sm" onclick="editRule(${id})">Edit rule</button>
    </td></tr>`;
  }).join('');
  return `
    <div class="card">
      <h2>Rules (${entries.length})
        <button class="btn sm" style="margin-left:auto" onclick="addRule()">+ Create</button>
      </h2>
      <div class="rule-filters">
        <input id="rule-search" type="search" placeholder="Search name, ID, conditions or actions" aria-label="Search rules" oninput="filterRules()">
        <select id="rule-status" aria-label="Filter rule status" onchange="filterRules()"><option value="">All statuses</option><option value="enabled">Enabled</option><option value="disabled">Disabled</option></select>
        <select id="rule-type" aria-label="Filter rule type" onchange="filterRules()"><option value="">All types</option>${types.map(type => `<option value="${type}">${type}</option>`).join('')}</select>
        <select id="rule-owner" aria-label="Filter rule owner" onchange="filterRules()"><option value="">All owners</option>${owners.map(owner => `<option value="${escapeHtml(owner)}">${escapeHtml(whitelist[owner]?.name || (owner ? owner.slice(0, 12) + '...' : 'Unknown'))}</option>`).join('')}</select>
        <span id="rules-visible" class="muted">${entries.length} shown</span>
      </div>
      <p id="rules-empty" class="muted" style="display:none">No matching rules.</p>
      <p class="muted" style="font-size:10px;margin-bottom:8px">All rules execute on the bridge (v1) — they fire whether or not this app is open, and each one costs a slot in the 200-rule table.</p>
      <div class="table-scroll"><table>
        <tr><th>ID</th><th>Rule</th><th>Status</th><th>Times</th><th>Last</th><th>Actions</th></tr>
        ${rows}
      </table></div>
    </div>
  `;
}

function filterRules() {
  const search = document.getElementById('rule-search').value;
  const query = search.trim().toLowerCase();
  const status = document.getElementById('rule-status').value;
  const type = document.getElementById('rule-type').value;
  const owner = document.getElementById('rule-owner').value;
  Object.assign(_ruleFilters, { search, status, type, owner });
  const rows = document.querySelectorAll('.rule-row');
  let shown = 0;
  rows.forEach(row => {
    const matches = (!status || row.dataset.status === status) && (!type || row.dataset.type === type) &&
      (!owner || row.dataset.owner === owner) && (!query || (row.textContent + row.nextElementSibling.textContent).toLowerCase().includes(query));
    row.style.display = matches ? '' : 'none';
    row.nextElementSibling.style.display = matches && row.dataset.expanded === 'true' ? '' : 'none';
    if (matches) shown++;
  });
  document.getElementById('rules-visible').textContent = `${shown} of ${rows.length} shown`;
  document.getElementById('rules-empty').style.display = shown ? 'none' : '';
}

function toggleRuleDetails(button) {
  const row = button.closest('tr');
  const expanded = row.dataset.expanded !== 'true';
  row.dataset.expanded = String(expanded);
  if (expanded) _expandedRuleIds.add(row.dataset.ruleId);
  else _expandedRuleIds.delete(row.dataset.ruleId);
  button.setAttribute('aria-expanded', String(expanded));
  row.nextElementSibling.style.display = expanded ? '' : 'none';
}

// classifyRule: determines the functional type of a rule from its conditions and actions.
function classifyRule(r) {
  const conds = r.conditions || [];
  const acts = r.actions || [];
  const hasBtn = conds.some(c => c.address?.includes('/buttonevent'));
  const hasCounter = conds.some(c => c.operator === 'eq' && c.address?.includes('/state/status'));
  const hasDdx = conds.some(c => c.operator === 'ddx');
  const hasSceneAction = acts.some(a => a.body?.scene);
  const hasToggleAction = acts.some(a => a.body?.on !== undefined && !a.body?.scene);
  const hasSchedule = conds.some(c => c.address?.includes('/schedules'));
  const hasSensor = conds.some(c => c.address?.includes('/sensors') && !c.address?.includes('/buttonevent'));

  if (hasBtn && hasCounter && hasSceneAction) return 'Cycle';
  if (hasBtn && hasSceneAction) return 'Scene';
  if (hasBtn && hasToggleAction) return 'Toggle';
  if (hasBtn) return 'Button';
  if (hasSchedule) return 'Schedule';
  if (hasSensor) return 'Sensor';
  if (hasDdx) return 'Delay';
  return 'Other';
}

async function toggleRule(id) {
  const r = state.rules[id];
  const newStatus = r.status === 'enabled' ? 'disabled' : 'enabled';
  await v1Put(`rules/${id}`, { status: newStatus });
  if (state.rules?.[id]) state.rules[id].status = newStatus;
  commitState();
}

function deleteRule(id) {
  const name = state.rules[id]?.name;
  deleteWithUndo('rules', id, `Rule ${id} (${name})`);
}

function addRule() {
  showDialog(`
    <h2>Create Rule (Raw JSON)</h2>
    <div class="form-row"><label>Name</label><input id="dlg-name" placeholder="Rule name"></div>
    <div class="form-row"><label>Conditions JSON</label>
      <textarea id="dlg-conditions" rows="4" style="width:100%;font-family:monospace">[{"address":"/sensors/34/state/buttonevent","operator":"eq","value":"1002"},{"address":"/sensors/34/state/lastupdated","operator":"dx"}]</textarea>
    </div>
    <div class="form-row"><label>Actions JSON</label>
      <textarea id="dlg-actions" rows="4" style="width:100%;font-family:monospace">[{"address":"/groups/81/action","method":"PUT","body":{"on":true,"bri":128}}]</textarea>
    </div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="createRule()">Create</button>
    </div>
  `);
}

async function createRule() {
  const name = document.getElementById('dlg-name').value;
  const conditions = JSON.parse(document.getElementById('dlg-conditions').value);
  const actions = JSON.parse(document.getElementById('dlg-actions').value);
  const resp = await v1Post('rules', { name, conditions, actions, status: 'enabled' });
  const newId = resp?.success?.id;
  if (newId) state.rules[newId] = { name, conditions, actions, status: 'enabled', owner: '' };
  closeDialog();
  commitState();
}

function editRule(id) {
  const r = state.rules[id];
  showDialog(`
    <h2>Edit Rule ${id}</h2>
    <div class="form-row"><label>Name</label><input id="dlg-name" value="${escapeHtml(r.name || '')}"></div>
    <div class="form-row"><label>Conditions JSON</label>
      <textarea id="dlg-conditions" rows="4" style="width:100%;font-family:monospace">${escapeHtml(JSON.stringify(r.conditions, null, 2))}</textarea>
    </div>
    <div class="form-row"><label>Actions JSON</label>
      <textarea id="dlg-actions" rows="4" style="width:100%;font-family:monospace">${escapeHtml(JSON.stringify(r.actions, null, 2))}</textarea>
    </div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="updateRule(${id})">Save</button>
    </div>
  `);
}

async function updateRule(id) {
  const name = document.getElementById('dlg-name').value;
  const conditions = JSON.parse(document.getElementById('dlg-conditions').value);
  const actions = JSON.parse(document.getElementById('dlg-actions').value);
  await v1Put(`rules/${id}`, { name, conditions, actions });
  const r = state.rules?.[id];
  if (r) { r.name = name; r.conditions = conditions; r.actions = actions; }
  closeDialog();
  commitState();
}

// ─────────────────────────────────────────────────────────────
// Sensors.
// Includes physical sensors (ZLL*/ZGP* — remotes, motion, temperature),
// virtual sensors (CLIP* — software-created), and other types.
// Battery and reachability are shown for quick health checks.
// ─────────────────────────────────────────────────────────────
function renderSensors() {
  const sensors = state.sensors || {};
  const rows = Object.entries(sensors).map(([id, s]) => {
    const stateStr = JSON.stringify(s.state || {}).slice(0, 80);
    const typeBadge = s.type?.startsWith('ZLL') || s.type?.startsWith('ZGP') ?
      '<span class="badge blue">physical</span>' :
      s.type?.startsWith('CLIP') ? '<span class="badge amber">virtual</span>' :
      '<span class="badge gray">' + s.type + '</span>';
    const battery = s.config?.battery;
    return `<tr>
      <td>${id}</td>
      <td>${escapeHtml(s.name || '?')}</td>
      <td>${typeBadge}</td>
      <td>${s.modelid || '-'}</td>
      <td>${s.manufacturername || '-'}</td>
      <td class="mono muted" style="font-size:11px">${stateStr}</td>
      <td>${battery != null ? battery+'%' : '-'}</td>
      <td>${s.config?.reachable === false ? '<span class="badge red">no</span>' : '<span class="badge green">yes</span>'}</td>
    </tr>`;
  }).join('');
  return `
    <div class="card">
      <h2>Sensors (${Object.keys(sensors).length})</h2>
      <table>
        <tr><th>ID</th><th>Name</th><th>Type</th><th>Model</th><th>Manufacturer</th><th>State</th><th>Battery</th><th>Reachable</th></tr>
        ${rows}
      </table>
    </div>
  `;
}

// ─────────────────────────────────────────────────────────────
// Schedules.
// Timed/recurring bridge commands — alarms, timers, wake-ups created by
// apps. Each runs a command (usually a group or scene action) at localtime.
// ─────────────────────────────────────────────────────────────
function renderSchedules() {
  const scheds = state.schedules || {};
  const rows = Object.entries(scheds).map(([id, s]) => {
    const cmd = s.command || {};
    const cmdStr = `${cmd.method || ''} ${cmd.address || ''} ${cmd.body ? JSON.stringify(cmd.body) : ''}`.trim();
    const when = s.localtime || s.time || '?';
    return `<tr>
      <td>${id}</td>
      <td>${escapeHtml(s.name || '?')}</td>
      <td class="muted">${escapeHtml(when)}</td>
      <td class="mono muted" style="font-size:11px">${escapeHtml(cmdStr)}</td>
      <td><span class="badge ${s.status === 'enabled' ? 'green' : 'red'}">${escapeHtml(s.status || '?')}</span></td>
      <td class="muted">${s.autodelete ? 'yes' : ''}</td>
      <td>
        <button class="btn sm" onclick="toggleSchedule('${id}')">${s.status === 'enabled' ? 'Disable' : 'Enable'}</button>
        <button class="btn sm danger" onclick="deleteSchedule('${id}')">Delete</button>
      </td>
    </tr>`;
  }).join('');
  return `
    <div class="card">
      <h2>Schedules (${Object.keys(scheds).length})</h2>
      <p class="muted" style="margin-bottom:10px">Timed or recurring bridge commands created by apps and automations.</p>
      <div class="table-scroll"><table>
        <tr><th>ID</th><th>Name</th><th>When</th><th>Command</th><th>Status</th><th>Autodel</th><th>Actions</th></tr>
        ${rows || '<tr><td colspan="7" class="muted">No schedules.</td></tr>'}
      </table></div>
    </div>
  `;
}

async function toggleSchedule(id) {
  const s = state.schedules[id];
  const newStatus = s.status === 'enabled' ? 'disabled' : 'enabled';
  await v1Put(`schedules/${id}`, { status: newStatus });
  if (state.schedules?.[id]) state.schedules[id].status = newStatus;
  commitState();
}

function deleteSchedule(id) {
  const s = state.schedules[id];
  if (!s) return;
  deleteWithUndo('schedules', id, `Schedule "${s.name || id}"`);
}

// ─────────────────────────────────────────────────────────────
// Resourcelinks.
// Resourcelinks group hidden resources (scenes, sensors, rules) used by
// Hue Labs formulas and third-party effects like Hue Essentials animations.
// They reference scenes by path (e.g. "/scenes/123") — these references are
// used by rebuildRlSceneRefs() to classify scenes as he-anim.
// ─────────────────────────────────────────────────────────────
function renderResourcelinks() {
  const rls = state.resourcelinks || {};
  const rows = Object.entries(rls).map(([id, rl]) => {
    const links = (rl.links || []).map(l => `<div class="mono muted" style="font-size:11px">${l}</div>`).join('');
    return `<tr>
      <td>${id}</td>
      <td>${escapeHtml(rl.name || '?')}</td>
      <td>${rl.type || '?'}</td>
      <td>${rl.classid || '?'}</td>
      <td>${rl.description || '-'}</td>
      <td>${links}</td>
      <td><button class="btn sm danger" onclick="deleteResourcelink(${id})">Delete</button></td>
    </tr>`;
  }).join('');
  return `
    <div class="card">
      <h2>Resourcelinks (${Object.keys(rls).length})</h2>
      <p class="muted" style="margin-bottom:10px">Resourcelinks group hidden resources (scenes, sensors, rules) used by Hue Labs formulas and third-party effects.</p>
      <table>
        <tr><th>ID</th><th>Name</th><th>Type</th><th>Class</th><th>Description</th><th>Links</th><th>Actions</th></tr>
        ${rows}
      </table>
    </div>
  `;
}

async function deleteResourcelink(id) {
  const rl = state.resourcelinks[id];
  if (!(await confirmDialog(`Delete resourcelink "${rl.name}" (id ${id})?\nThis may orphan linked scenes/rules/sensors.`))) return;
  deleteWithUndo('resourcelinks', id, `Resourcelink "${rl.name}"`);
}

// ─────────────────────────────────────────────────────────────
// Whitelist.
// Registered API application tokens. Each entry is an app that paired with
// the bridge. Stale entries (apps no longer used) can be removed, though
// some tokens require the bridge owner token to delete (firmware limitation).
// ─────────────────────────────────────────────────────────────
function renderWhitelist() {
  const wl = state.whitelist || {};
  const rows = Object.entries(wl).map(([token, info]) => {
    const shortToken = token.slice(0, 12) + '...';
    return `<tr>
      <td class="mono">${shortToken}</td>
      <td>${escapeHtml(info.name || '?')}</td>
      <td class="muted">${info['create date'] || '?'}</td>
      <td class="muted">${info['last use date'] || 'never'}</td>
      <td><button class="btn sm danger" onclick="deleteWhitelist('${token}')">Delete</button></td>
    </tr>`;
  }).join('');
  return `
    <div class="card">
      <h2>Whitelist (${Object.keys(wl).length})</h2>
      <p class="muted" style="margin-bottom:10px">Registered app tokens. Deleting a token revokes access for that app.</p>
      <table>
        <tr><th>Token</th><th>Name</th><th>Created</th><th>Last Used</th><th>Actions</th></tr>
        ${rows}
      </table>
    </div>
  `;
}

async function deleteWhitelist(token) {
  const info = state.whitelist[token];
  if (!(await confirmDialog(`Delete whitelist entry "${info.name}"?\nThis will revoke the app's access to the bridge.\n(Undo does not apply — some tokens need the bridge owner to delete.)`))) return;
  try {
    await v1Delete(`config/whitelist/${token}`);
  } catch (e) {
    showError(new Error(`${e.message} — this token may require the bridge owner token to delete.`));
    return;
  }
  delete state.whitelist[token];
  if (state.config?.whitelist) delete state.config.whitelist[token];
  commitState();
  showToast(`Deleted whitelist entry "${info.name}".`, 'done');
}

// ─────────────────────────────────────────────────────────────
// Entertainment.
// Entertainment configurations (areas) define which lights participate in
// the Hue Entertainment API streaming, with physical positions (x,y,z).
// Used by Hue Sync, screen sync apps, and Home Assistant's Entertainment
// sequencer for server-driven dynamic effects. Separate from bridge rules.
// ─────────────────────────────────────────────────────────────
function renderEntertainment() {
  const ecs = state.entertainment_configurations || [];
  if (state.entertainment_error) return `<div class="card"><p style="color:var(--danger)">${state.entertainment_error}. Refresh or check the v2 application key.</p></div>`;
  const create = '<div style="margin-bottom:10px"><button class="btn sm" onclick="createEntertainmentDialog()">+ Create Entertainment Area</button></div>';
  if (!ecs.length) return create + '<div class="card"><p class="muted">No entertainment areas configured.</p></div>';
  const cards = ecs.map(ec => {
    const channels = ec.channels || [];
    const status = ec.status || 'inactive';
    const statusBadge = status === 'active' ? '<span class="badge green">active</span>' : '<span class="badge gray">inactive</span>';
    const channelList = channels.map(ch => {
      const pos = ch.position;
      const posStr = pos ? `(${pos.x}, ${pos.y}, ${pos.z})` : '';
      const members = (ch.members || []).map(m => m.service?.rid?.slice(0,8) || '?').join(', ');
      return `<tr><td>${ch.channel_id}</td><td class="mono">${posStr}</td><td class="muted mono">${members}</td></tr>`;
    }).join('');
    return `<div class="card">
      <h2>${ec.metadata?.name || ec.name || '?'} ${statusBadge}
        <span class="actions">
          <button class="btn sm ${status === 'active' ? '' : 'primary'}" onclick="setEntertainment('${ec.id}', ${status !== 'active'})">${status === 'active' ? 'Stop' : 'Start'}</button>
          <button class="btn sm" onclick="editEntertainmentPositions('${ec.id}')">Positions</button>
          <button class="btn sm danger" onclick="deleteEntertainment('${ec.id}')">Delete</button>
        </span></h2>
      <div class="muted" style="margin-bottom:8px">ID: ${ec.id} | Type: ${ec.configuration_type} | ${channels.length} channels</div>
      <table><tr><th>Channel</th><th>Position (x,y,z)</th><th>Members</th></tr>${channelList}</table>
    </div>`;
  }).join('');
  return create + cards;
}

async function setEntertainment(id, start) {
  const ec = (state.entertainment_configurations || []).find(e => e.id === id);
  showToast(`${start ? 'Starting' : 'Stopping'} "${ec?.metadata?.name || id}"...`, 'saving');
  try {
    await v2Put(`entertainment_configuration/${id}`, { action: start ? 'start' : 'stop' });
    if (ec) ec.status = start ? 'active' : 'inactive';
    commitState();
    showToast(`${ec?.metadata?.name || id} ${start ? 'streaming' : 'stopped'}.`, 'done');
  } catch (e) {
    showError(e);
    showToast(`Failed to ${start ? 'start' : 'stop'} entertainment area.`, 'error');
  }
}

async function deleteEntertainment(id) {
  const ec = (state.entertainment_configurations || []).find(e => e.id === id);
  if (!(await confirmDialog(`Delete entertainment area "${ec?.metadata?.name || id}"?`))) return;
  await v2Delete(`entertainment_configuration/${id}`);
  state.entertainment_configurations = (state.entertainment_configurations || []).filter(e => e.id !== id);
  commitState();
  showToast(`Deleted entertainment area "${ec?.metadata?.name || id}".`, 'done');
}

// ─────────────────────────────────────────────────────────────
// Entertainment position editor.
// Draggable room map for an area's service_locations: x -1..1
// (left/right), y -1..1 (back at top/front at bottom), z 0..1 height
// via per-row sliders. Saved with PUT entertainment_configuration
// {locations:{service_locations:[...]}}; position 0 of each service is
// the dragged one, additional positions are left untouched.
// ─────────────────────────────────────────────────────────────
let _entPos = null; // { ecId, locs: [{service, positions, x, y, z}] }

function editEntertainmentPositions(ecId) {
  const ec = (state.entertainment_configurations || []).find(e => e.id === ecId);
  const sl = ec?.locations?.service_locations || [];
  if (!sl.length) { showToast('No service locations on this area.', 'error'); return; }
  _entPos = {
    ecId,
    locs: sl.map(l => ({
      service: l.service,
      positions: l.positions || [{}],
      x: l.positions?.[0]?.x ?? 0,
      y: l.positions?.[0]?.y ?? 0,
      z: l.positions?.[0]?.z ?? 0.5,
    })),
  };
  const dots = _entPos.locs.map((l, i) =>
    `<div class="ent-dot" data-idx="${i}" style="left:${((l.x + 1) / 2 * 100).toFixed(1)}%;top:${((l.y + 1) / 2 * 100).toFixed(1)}%">${i + 1}</div>`).join('');
  const zRows = _entPos.locs.map((l, i) =>
    `<div class="se-row"><span class="se-name">${i + 1} <span class="muted mono">${l.service.rid.slice(0, 8)}</span></span>
      <input type="range" min="0" max="1" step="0.05" value="${l.z}" oninput="_entPos.locs[${i}].z=parseFloat(this.value); this.nextElementSibling.textContent=parseFloat(this.value).toFixed(2)"><span class="muted" style="width:30px;text-align:right">${l.z.toFixed(2)}</span></div>`).join('');
  showDialog(`
    <h2>Positions — ${escapeHtml(ec.metadata?.name || ecId)}</h2>
    <p class="muted" style="margin-bottom:8px">Drag the dots to where each light sits (top = back). Height (z) is set per light below.</p>
    <div class="ent-map" id="ent-map">
      <span class="ent-map-label" style="top:2px;left:6px">back</span>
      <span class="ent-map-label" style="bottom:2px;left:6px">front</span>
      ${dots}
    </div>
    <div style="margin-top:10px">${zRows}</div>
    <div class="actions">
      <button class="btn" onclick="closeDialog()">Cancel</button>
      <button class="btn primary" onclick="saveEntertainmentPositions()">Save</button>
    </div>
  `);
  const map = document.getElementById('ent-map');
  map.querySelectorAll('.ent-dot').forEach(dot => {
    dot.addEventListener('pointerdown', e => {
      e.preventDefault();
      dot.setPointerCapture(e.pointerId);
      const move = ev => {
        const r = map.getBoundingClientRect();
        const i = parseInt(dot.dataset.idx);
        const x = Math.round(Math.min(1, Math.max(-1, ((ev.clientX - r.left) / r.width) * 2 - 1)) * 100) / 100;
        const y = Math.round(Math.min(1, Math.max(-1, ((ev.clientY - r.top) / r.height) * 2 - 1)) * 100) / 100;
        _entPos.locs[i].x = x;
        _entPos.locs[i].y = y;
        dot.style.left = ((x + 1) / 2 * 100) + '%';
        dot.style.top = ((y + 1) / 2 * 100) + '%';
      };
      const up = () => {
        dot.removeEventListener('pointermove', move);
        dot.removeEventListener('pointerup', up);
      };
      dot.addEventListener('pointermove', move);
      dot.addEventListener('pointerup', up);
    });
  });
}

async function saveEntertainmentPositions() {
  if (!_entPos) return;
  const { ecId, locs } = _entPos;
  const body = {
    locations: {
      service_locations: locs.map(l => ({
        service: l.service,
        positions: l.positions.map((p, pi) => pi === 0 ? { ...p, x: l.x, y: l.y, z: l.z } : p),
      })),
    },
  };
  try {
    await v2Put(`entertainment_configuration/${ecId}`, body);
  } catch (e) {
    showError(e);
    return;
  }
  _entPos = null;
  closeDialog();
  await loadState(); // channel positions are bridge-derived — refetch
  showToast('Positions saved.', 'done');
}

let _entertainmentLights = [];
async function createEntertainmentDialog() {
  const [lights, services] = await Promise.all([v2Get('light'), v2Get('entertainment')]);
  const serviceByDevice = new Map(services.data.map(service => [service.owner.rid, service.id]));
  _entertainmentLights = lights.data.filter(light => serviceByDevice.has(light.owner?.rid) && light.id_v1)
    .map(light => ({ id: light.id_v1, name: light.metadata.name, serviceId: serviceByDevice.get(light.owner.rid) }));
  const choices = _entertainmentLights.map((light, index) =>
    `<label style="display:block;padding:3px 0"><input type="checkbox" value="${index}"> ${escapeHtml(light.name)}</label>`
  ).join('');
  showDialog(`
    <h2>Create Entertainment Area</h2>
    <div class="form-row"><label>Name</label><input id="ent-name" maxlength="32" placeholder="e.g. Living room music"></div>
    <div class="form-row"><label>Streaming Lights</label><div style="max-height:240px;overflow:auto">${choices || '<p class="muted">No compatible streaming lights found.</p>'}</div></div>
    <p class="muted">Creates a Music area with lights placed evenly from left to right. Adjust their positions in the Hue app afterward.</p>
    <div class="actions"><button class="btn" onclick="closeDialog()">Cancel</button><button class="btn primary" onclick="createEntertainmentArea()" ${choices ? '' : 'disabled'}>Create</button></div>
  `);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

async function createEntertainmentArea() {
  const name = document.getElementById('ent-name').value.trim();
  const selected = [...document.querySelectorAll('.dialog input[type=checkbox]:checked')]
    .map(input => _entertainmentLights[Number(input.value)]);
  if (!name || !selected.length) { showToast('Enter a name and select at least one light.', 'error'); return; }
  if (!(await confirmDialog(`Create Entertainment area "${name}" with ${selected.length} light(s)?`, { danger: false, confirmLabel: 'Create' }))) return;
  const service_locations = selected.map((light, index) => ({
    service: { rid: light.serviceId, rtype: 'entertainment' },
    positions: [{ x: selected.length === 1 ? 0 : -1 + 2 * index / (selected.length - 1), y: 0, z: 0.5 }],
  }));
  await v2Post('entertainment_configuration', {
    metadata: { name }, configuration_type: 'music', locations: { service_locations }, stream_proxy_mode: 'auto',
  });
  closeDialog();
  await loadState();
}

// ─────────────────────────────────────────────────────────────
// Cleanup tab — detects orphaned bridge resources (HE scenes not
// referenced by any resourcelink, HE rules/sensors without a parent
// resourcelink, and duplicate scenes). Provides selective deletion.
// ─────────────────────────────────────────────────────────────

function detectOrphans() {
  const scenes = state.scenes || {};
  const rls = state.resourcelinks || {};
  const rules = state.rules || {};
  const sensors = state.sensors || {};

  const refScenes = new Set();
  const refRules = new Set();
  const refSensors = new Set();
  for (const rl of Object.values(rls)) {
    for (const l of (rl.links || [])) {
      if (l.startsWith('/scenes/')) refScenes.add(l.slice(8));
      else if (l.startsWith('/rules/')) refRules.add(l.slice(7));
      else if (l.startsWith('/sensors/')) refSensors.add(l.slice(9));
    }
  }
  for (const r of Object.values(rules)) {
    for (const action of r.actions || []) {
      if (action.body?.scene) refScenes.add(String(action.body.scene));
      const sid = action.address?.match(/^\/sensors\/(\d+)/)?.[1];
      if (sid) refSensors.add(sid);
    }
    for (const condition of r.conditions || []) {
      const sid = condition.address?.match(/^\/sensors\/(\d+)/)?.[1];
      if (sid) refSensors.add(sid);
    }
  }

  const orphanScenes = [];
  for (const [sid, s] of Object.entries(scenes)) {
    const d = s?.appdata?.data || '';
    if (d.startsWith('HE_') && !refScenes.has(sid)) {
      orphanScenes.push({ id: sid, name: s.name || '?', group: s.group || '?', lights: (s.lights||[]).length, appdata: d });
    }
  }

  const orphanRules = [];
  for (const [rid, r] of Object.entries(rules)) {
    if (r?.name === 'HueEssentialsEffect' && !refRules.has(rid)) {
      const acts = r.actions || [];
      const sceneAction = acts.find(a => a.body?.scene);
      const sensorAction = acts.find(a => a.address?.startsWith('/sensors/'));
      orphanRules.push({ id: rid, scene: sceneAction?.body?.scene || '?', sensor: sensorAction?.address || '?', status: r.status || '?' });
    }
  }

  const orphanSensors = [];
  for (const [sid, s] of Object.entries(sensors)) {
    if ((s?.modelid || '').includes('HueEssentialsEffect') && !refSensors.has(sid)) {
      orphanSensors.push({ id: sid, name: s.name || '?', modelid: s.modelid || '?', status: s.state?.status ?? '?' });
    }
  }

  return { orphanScenes, orphanRules, orphanSensors };
}

function renderCleanup() {
  const { orphanScenes, orphanRules, orphanSensors } = detectOrphans();
  const total = orphanScenes.length + orphanRules.length + orphanSensors.length;

  // Rule budget: rules grouped by owning app token. Lets one retire an
  // entire app's automation footprint at once (the table tops out at 200).
  const RULE_LIMIT = 200;
  const ruleOwners = {};
  for (const [id, r] of Object.entries(state.rules || {})) {
    const key = r.owner || '';
    const o = ruleOwners[key] = ruleOwners[key] || { ids: [], enabled: 0 };
    o.ids.push(id);
    if (r.status === 'enabled') o.enabled++;
  }
  const ruleCount = Object.keys(state.rules || {}).length;
  const ownerRows = Object.entries(ruleOwners)
    .sort((a, b) => b[1].ids.length - a[1].ids.length)
    .map(([owner, o]) => {
      const name = state.whitelist?.[owner]?.name || (owner ? owner.slice(0, 12) + '...' : '(unknown / this UI)');
      return `<tr>
        <td>${escapeHtml(name)}</td>
        <td>${o.ids.length}</td>
        <td class="muted">${o.enabled} enabled</td>
        <td><button class="btn sm danger" onclick="deleteOwnerRules('${encodeURIComponent(owner)}')">Delete all</button></td>
      </tr>`;
    }).join('');

  const sceneRows = orphanScenes.map(o => `<tr>
    <td>${o.id}</td><td>${escapeHtml(o.name)}</td><td>${o.group}</td><td>${o.lights}</td><td>${o.appdata}</td>
    <td><button class="btn sm danger" onclick="deleteOrphanScene('${o.id}')">Delete</button></td>
  </tr>`).join('');

  const ruleRows = orphanRules.map(o => `<tr>
    <td>${o.id}</td><td>${o.scene}</td><td>${o.sensor}</td><td>${o.status}</td>
    <td><button class="btn sm danger" onclick="deleteOrphanRule('${o.id}')">Delete</button></td>
  </tr>`).join('');

  const sensorRows = orphanSensors.map(o => `<tr>
    <td>${o.id}</td><td>${escapeHtml(o.name)}</td><td>${o.modelid}</td><td>${o.status}</td>
    <td><button class="btn sm danger" onclick="deleteOrphanSensor('${o.id}')">Delete</button></td>
  </tr>`).join('');

  return `<div class="split-layout" style="flex-direction:column">
    <div style="width:100%">
      <h3 style="margin:0 0 8px">Bridge Cleanup</h3>
      <p class="muted" style="margin:0 0 12px;font-size:11px">
        Finds Hue Essentials resources without resourcelink references. Scenes and sensors
        still used by bridge rules are excluded. Review each candidate before deleting.
        ${total === 0 ? '<span style="color:var(--success);margin-left:8px">No orphans found.</span>' : `<span style="color:var(--warning);margin-left:8px">${total} orphan${total>1?'s':''} found.</span>`}
      </p>
      <div class="section" style="margin-bottom:10px">
        <div class="section-header"><span class="title">Rule Budget — ${ruleCount}/${RULE_LIMIT}</span></div>
        <div class="section-body" style="padding:0">
          <table style="width:100%;font-size:11px;border-collapse:collapse">
            <thead><tr style="text-align:left;color:var(--text-dim);border-bottom:1px solid var(--border)">
              <th style="padding:6px 8px">Owner</th><th style="padding:6px 8px">Rules</th>
              <th style="padding:6px 8px"></th><th></th>
            </tr></thead>
            <tbody>${ownerRows || '<tr><td colspan="4" style="padding:6px 8px" class="muted">No rules.</td></tr>'}</tbody>
          </table>
        </div>
      </div>

      <div style="margin-bottom:12px"><button class="btn sm danger" onclick="deleteHeEffectScenes()">Delete All HE Effect Scenes</button>
        <span class="muted">Separate from orphan detection: deletes every scene classified as an HE Effect.</span></div>

      ${total > 0 ? `<button class="btn danger" onclick="deleteAllOrphans()" style="margin-bottom:12px">Delete All ${total} Orphans</button>` : ''}

      ${orphanScenes.length ? `<div class="section" style="margin-bottom:10px">
        <div class="section-header"><span class="title">Orphan HE Scenes</span><span class="count">${orphanScenes.length}</span></div>
        <div class="section-body" style="padding:0">
          <table style="width:100%;font-size:11px;border-collapse:collapse">
            <thead><tr style="text-align:left;color:var(--text-dim);border-bottom:1px solid var(--border)">
              <th style="padding:6px 8px">ID</th><th style="padding:6px 8px">Name</th>
              <th style="padding:6px 8px">Group</th><th style="padding:6px 8px">Lights</th>
              <th style="padding:6px 8px">Appdata</th><th></th>
            </tr></thead>
            <tbody>${sceneRows}</tbody>
          </table>
        </div>
      </div>` : ''}

      ${orphanRules.length ? `<div class="section" style="margin-bottom:10px">
        <div class="section-header"><span class="title">Orphan HE Rules</span><span class="count">${orphanRules.length}</span></div>
        <div class="section-body" style="padding:0">
          <table style="width:100%;font-size:11px;border-collapse:collapse">
            <thead><tr style="text-align:left;color:var(--text-dim);border-bottom:1px solid var(--border)">
              <th style="padding:6px 8px">Rule</th><th style="padding:6px 8px">Scene</th>
              <th style="padding:6px 8px">Sensor</th><th style="padding:6px 8px">Status</th><th></th>
            </tr></thead>
            <tbody>${ruleRows}</tbody>
          </table>
        </div>
      </div>` : ''}

      ${orphanSensors.length ? `<div class="section" style="margin-bottom:10px">
        <div class="section-header"><span class="title">Orphan HE Sensors</span><span class="count">${orphanSensors.length}</span></div>
        <div class="section-body" style="padding:0">
          <table style="width:100%;font-size:11px;border-collapse:collapse">
            <thead><tr style="text-align:left;color:var(--text-dim);border-bottom:1px solid var(--border)">
              <th style="padding:6px 8px">ID</th><th style="padding:6px 8px">Name</th>
              <th style="padding:6px 8px">Model</th><th style="padding:6px 8px">Status</th><th></th>
            </tr></thead>
            <tbody>${sensorRows}</tbody>
          </table>
        </div>
      </div>` : ''}
    </div>
  </div>`;
}

function deleteOrphanScene(id) {
  deleteWithUndo('scenes', id, `Orphan scene ${id}`);
}

function deleteOrphanRule(id) {
  deleteWithUndo('rules', id, `Orphan rule ${id}`);
}

function deleteOrphanSensor(id) {
  deleteWithUndo('sensors', id, `Orphan sensor ${id}`);
}

async function deleteOwnerRules(encOwner) {
  const owner = decodeURIComponent(encOwner);
  const ids = Object.entries(state.rules || {})
    .filter(([, r]) => (r.owner || '') === owner)
    .map(([id]) => id);
  const name = state.whitelist?.[owner]?.name || (owner ? owner.slice(0, 12) + '...' : '(unknown / this UI)');
  if (!ids.length || !(await confirmDialog(`Delete all ${ids.length} rules owned by "${name}"?\nTheir automations will stop working.`))) return;
  showToast(`Deleting ${ids.length} rules...`, 'saving');
  const results = await Promise.allSettled(ids.map(id => v1Delete(`rules/${id}`)));
  const failures = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') failures.push(ids[i]);
    else delete state.rules[ids[i]];
  });
  commitState();
  if (failures.length) showError(new Error(`Failed to delete ${failures.length} rule(s): ${failures.join(', ')}`));
  else showToast(`Deleted ${ids.length} rules owned by ${name}.`, 'done');
}

async function deleteAllOrphans() {
  const { orphanScenes, orphanRules, orphanSensors } = detectOrphans();
  const total = orphanScenes.length + orphanRules.length + orphanSensors.length;
  if (!total || !(await confirmDialog(`Delete ${total} candidate orphan resources? Review the list before proceeding.`))) return;
  const failures = [];
  showToast(`Deleting ${total} orphan resource(s)...`, 'saving');
  const jobs = [['scenes', orphanScenes], ['rules', orphanRules], ['sensors', orphanSensors]]
    .flatMap(([type, items]) => items.map(item => ({ type, item })));
  const results = await Promise.allSettled(
    jobs.map(({ type, item }) => v1Delete(`${type}/${item.id}`).catch(e => { throw new Error(`${type}/${item.id}: ${e.message}`); }))
  );
  results.forEach((r, i) => {
    if (r.status === 'rejected') failures.push(r.reason.message);
    else delete state[jobs[i].type][jobs[i].item.id];
  });
  commitState();
  if (failures.length) showError(new Error(`Failed to delete ${failures.length} resource(s): ${failures.join('; ')}`));
  else showToast(`Deleted ${total} orphan resource(s).`, 'done');
}

// ─────────────────────────────────────────────────────────────
// Dialog.
// Simple modal overlay for edit/create forms (lights, groups, scenes, rules).
// showDialog injects HTML into an overlay; closeDialog removes it.
// Escape closes; Enter inside a field triggers the primary/danger action;
// the first input is autofocused on open.
// ─────────────────────────────────────────────────────────────
let _dlgKeyHandler = null;

function showDialog(html) {
  closeDialog();
  const overlay = document.createElement('div');
  overlay.className = 'dialog-overlay';
  overlay.id = 'dialog-overlay';
  overlay.innerHTML = `<div class="dialog">${html}</div>`;
  overlay.onclick = (e) => { if (e.target === overlay) closeDialog(); };
  document.body.appendChild(overlay);
  _dlgKeyHandler = e => {
    if (e.key === 'Escape') { e.preventDefault(); closeDialog(); }
    else if (e.key === 'Enter' && !e.target.closest('textarea') && !e.target.closest('button')) {
      const btn = overlay.querySelector('.actions .btn.primary:not([disabled]), .actions .btn.danger:not([disabled])');
      if (btn) { e.preventDefault(); btn.click(); }
    }
  };
  document.addEventListener('keydown', _dlgKeyHandler);
  const focusEl = overlay.querySelector('input:not([type=checkbox]), select, textarea')
    || overlay.querySelector('.actions .btn.primary, .actions .btn.danger, .btn');
  focusEl?.focus();
}

function closeDialog() {
  document.getElementById('dialog-overlay')?.remove();
  if (_dlgKeyHandler) { document.removeEventListener('keydown', _dlgKeyHandler); _dlgKeyHandler = null; }
  if (_evtDirty) { _evtDirty = false; saveCache(state); renderTab(); }
}

// confirmDialog: promise-based replacement for window.confirm, styled to
// match the app. Stacks above any open dialog (so confirming from inside a
// form doesn't destroy it) and resolves true/false on any close path.
function confirmDialog(message, { danger = true, confirmLabel = 'Delete' } = {}) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'dialog-overlay';
    overlay.style.zIndex = '200';
    const body = String(message).split('\n')
      .map(line => `<p style="margin:0 0 4px">${escapeHtml(line)}</p>`).join('');
    overlay.innerHTML = `<div class="dialog">
      <h2>Confirm</h2>
      <div style="max-height:40vh;overflow:auto;font-size:12px;margin-bottom:6px">${body}</div>
      <div class="actions">
        <button class="btn" data-resolve="no">Cancel</button>
        <button class="btn ${danger ? 'danger' : 'primary'}" data-resolve="yes">${escapeHtml(confirmLabel)}</button>
      </div></div>`;
    const done = val => { overlay.remove(); document.removeEventListener('keydown', onKey, true); resolve(val); };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(true); }
    };
    overlay.addEventListener('click', e => {
      if (e.target === overlay) return done(false);
      const b = e.target.closest('[data-resolve]');
      if (b) done(b.dataset.resolve === 'yes');
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    overlay.querySelector('[data-resolve="yes"]').focus();
  });
}

// ─────────────────────────────────────────────────────────────
// Bridge v2 eventstream — server-sent events pushed by the bridge over the
// /api/events proxy. Light on/bri/xy/ct changes and grouped_light toggles
// merge into `state`; renders are debounced and skipped while a dialog is
// open or a slider has focus so live updates don't fight interactions.
// ─────────────────────────────────────────────────────────────
let _evtSource = null;
let _evtRenderTimer = null;
let _evtDirty = false;
let _evtResyncTimer = null;

function startEventStream() {
  if (_evtSource) return;
  _evtSource = new EventSource('/api/events');
  _evtSource.onmessage = e => {
    try { applyBridgeEvents(JSON.parse(e.data)); } catch { /* malformed chunk */ }
  };
  _evtSource.onerror = () => {
    // EventSource reconnects automatically; nothing to surface.
  };
}

function applyBridgeEvents(events) {
  let changed = false;
  let resync = false;
  for (const ev of (Array.isArray(events) ? events : [events])) {
    if (ev.type === 'add' || ev.type === 'delete') { resync = true; continue; }
    for (const d of (ev.data || [])) {
      const v1 = d.id_v1;
      if (!v1) continue;
      const [rtype, id] = v1.replace(/^\//, '').split('/');
      if (d.type === 'light' && rtype === 'lights' && state.lights?.[id]?.state) {
        const st = state.lights[id].state;
        if (d.on?.on != null) st.on = d.on.on;
        if (d.dimming?.brightness != null) st.bri = Math.round(d.dimming.brightness / 100 * 254);
        if (d.color?.xy) { st.xy = [d.color.xy.x, d.color.xy.y]; st.colormode = 'xy'; }
        if (d.color_temperature?.mirek != null) { st.ct = d.color_temperature.mirek; st.colormode = 'ct'; }
        changed = true;
      } else if (d.type === 'grouped_light' && rtype === 'groups' && state.groups?.[id]?.state) {
        if (d.on?.on != null) { state.groups[id].state.any_on = d.on.on; changed = true; }
      }
    }
  }
  if (resync) {
    clearTimeout(_evtResyncTimer);
    _evtResyncTimer = setTimeout(loadState, 2000);
  }
  if (changed) scheduleEventRender();
}

function scheduleEventRender() {
  clearTimeout(_evtRenderTimer);
  _evtRenderTimer = setTimeout(() => {
    if (document.getElementById('dialog-overlay') || document.activeElement?.matches('input[type=range]')) {
      _evtDirty = true;
      return;
    }
    _evtDirty = false;
    saveCache(state);
    renderTab();
  }, 400);
}

// ─────────────────────────────────────────────────────────────
// Init — hydrate persisted UI state from the server, then load bridge
// state and render the overview.
// ─────────────────────────────────────────────────────────────
(async () => { await hydrateFromServer(); applyRemotesPanelPref(); loadState(); })();
