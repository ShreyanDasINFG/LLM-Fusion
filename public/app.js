'use strict';

const state = {
  view: 'overview',
  overview: null,
  providers: [],
  keys: null,
  analytics: null,
  events: null,
  settings: null,
  usageDays: 14,
  usageMetric: 'requests',
  editingLocal: null,
  localRuntimes: null,
  providerFilter: '',
  providerReadyOnly: false,
  noticeOpen: false,
};

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (value) => (typeof value === 'number' ? value.toLocaleString() : '—');

let toastTimer = null;
function toast(message, bad = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = bad ? 'toast bad' : 'toast';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const text = await response.text();
  const body = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error((body.error && body.error.message) || `request failed (${response.status})`);
  }
  return body;
}

/* ---------- charts ---------- */

function renderChart(target, series, key) {
  const total = series.reduce((sum, point) => sum + point[key], 0);
  const max = Math.max(1, ...series.map((point) => point[key]));
  if (series.length === 0 || total === 0) {
    target.classList.add('empty-state');
    target.innerHTML = `<div class="chart-empty">Nothing recorded in the last ${series.length} days yet. A bar appears here the first time a request goes through.</div>`;
    return;
  }
  target.classList.remove('empty-state');
  target.innerHTML = series
    .map((point) => {
      const height = Math.round((point[key] / max) * 100);
      const label = point.date.slice(5);
      return `<div class="bar-wrap" title="${esc(point.date)}: ${num(point[key])}">
        <div class="bar ${point[key] === 0 ? 'empty' : ''}" style="height:${point[key] === 0 ? 2 : Math.max(6, height)}%"></div>
        <div class="bar-label">${esc(label)}</div>
      </div>`;
    })
    .join('');
}

/** A last-error string the table can show: a short label, with the raw body kept in the title. */
function errorSummary(text) {
  if (!text) return '';
  const raw = String(text);
  const status = raw.match(/\b(4\d\d|5\d\d)\b/);
  const label = status
    ? {
        400: 'bad request (400)',
        401: 'needs a key (401)',
        402: 'needs payment (402)',
        403: 'blocked (403)',
        404: 'not found (404)',
        429: 'rate limited (429)',
      }[status[1]] || `upstream error (${status[1]})`
    : /timeout|aborted|ETIMEDOUT/i.test(raw)
      ? 'timed out'
      : raw.length > 48
        ? `${raw.slice(0, 45)}…`
        : raw;
  return label;
}

/* ---------- views ---------- */

function renderOverview() {
  const data = state.overview;
  if (!data) return;
  const notice = $('keyless-notice');
  if (data.keyless_only) {
    const keylessCount = state.providers.filter((p) => p.keyless && p.kind !== 'local' && p.enabled !== false).length;
    notice.hidden = false;
    const open = state.noticeOpen;
    notice.innerHTML =
      `<div class="notice-line">
         <span>No provider key set: requests go to the ${keylessCount} routes that need no account.</span>
         <button class="btn ghost small" id="notice-toggle">${open ? 'Hide' : 'Details'}</button>
       </div>` +
      (open
        ? `<div class="notice-body">
             Any local model runtime that is running answers too. A free key from any of these takes a minute and needs no card:
             <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a>,
             <a href="https://console.groq.com/keys" target="_blank" rel="noopener">Groq</a>,
             <a href="https://dash.llm7.io/#/api-keys" target="_blank" rel="noopener">LLM7</a>,
             <a href="https://github.com/settings/tokens" target="_blank" rel="noopener">GitHub Models</a>.
             Paste one into the Keys view and it becomes the first route.
           </div>`
        : '');
  } else {
    notice.hidden = true;
  }

  const readiness = data.providers_total === 0 ? 0 : Math.round((data.providers_ready / data.providers_total) * 100);
  const cards = [
    { label: 'Providers ready', value: `${data.providers_ready}/${data.providers_total}`, sub: `${readiness}% of the catalogue`, cls: readiness === 100 ? 'accent' : 'warn' },
    { label: 'Requests today', value: num(data.requests_today), sub: 'across every provider' },
    { label: 'Tokens today', value: num(data.tokens_today), sub: 'as reported by providers' },
    {
      label: 'Cached replies',
      value: num((data.cache && data.cache.hits) || 0),
      sub: data.cache ? `${num(data.cache.entries)} entries kept` : 'cache off',
    },
    {
      label: 'Key storage',
      value: data.key_writable ? 'writable' : 'read-only',
      sub: data.key_source === 'encrypted' ? 'keys.enc unlocked' : 'keys from the environment',
    },
  ];
  $('overview-cards').innerHTML = cards
    .map((card) => `<div class="card ${card.cls || ''}"><div class="label">${esc(card.label)}</div>
      <div class="value">${esc(card.value)}</div><div class="sub">${esc(card.sub)}</div></div>`)
    .join('');

  const series = (state.analytics && state.analytics.series) || [];
  renderChart($('chart'), series, 'requests');
  const total = series.reduce((sum, point) => sum + point.requests, 0);
  const peak = series.reduce((best, point) => (point.requests > (best ? best.requests : -1) ? point : best), null);
  $('chart-note').textContent =
    total === 0
      ? 'nothing yet'
      : `${num(total)} ${total === 1 ? 'request' : 'requests'} in the window, peak ${num(peak.requests)} on ${peak.date.slice(5)}`;

  const trials = state.providers.filter((p) => p.tier === 'trial');
  const activeTrials = trials.filter((p) => p.has_key || (p.trial && p.trial.days_left !== null));
  $('trial-panel').hidden = trials.length === 0;
  if (trials.length) {
    if (activeTrials.length === 0) {
      $('trial-note').textContent =
        `${trials.length} one-time credits are in the catalogue and none are in use. ` +
        'They are never counted as free tiers and never routed to until a key is added.';
      $('trial-list').innerHTML = '';
    } else {
      $('trial-note').textContent = 'One-time credits in use. They stop routing when the credit window ends.';
      $('trial-list').innerHTML = activeTrials
        .map((p) => {
          const days = p.trial && p.trial.days_left !== null ? `${p.trial.days_left} days left` : 'window starts on first use';
          return `<span class="chip">${esc(p.label)} · ${esc(days)} · ${p.ready ? 'usable' : esc(p.blocked_by || 'not ready')}</span>`;
        })
        .join('');
    }
  }
}

function providerState(provider) {
  if (provider.kind === 'local' && !provider.enabled) return { cls: 'bad', text: 'not running' };
  if (!provider.enabled) return { cls: 'bad', text: 'disabled' };
  if (provider.ready) return { cls: 'ok', text: 'ready' };
  const reason = provider.blocked_by || 'not ready';
  const friendly = {
    'no-key': 'no key',
    cooldown: `cooling ${provider.cooldown_seconds_left}s`,
    'daily-cap': 'daily cap reached',
    'minute-cap': 'minute cap reached',
    'monthly-token-cap': 'monthly tokens spent',
    'trial-expired': 'credit expired',
    disabled: 'disabled',
  }[reason] || reason;
  return { cls: reason === 'cooldown' ? 'warn' : 'bad', text: friendly };
}

/** Whether a provider passes the two controls above the table. */
function providerMatches(provider) {
  if (state.providerReadyOnly && !provider.ready) return false;
  const query = state.providerFilter.trim().toLowerCase();
  if (!query) return true;
  return [provider.id, provider.label, provider.model, ...(provider.models || [])]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .includes(query);
}

function renderProviders() {
  const all = state.providers.slice().sort((a, b) => a.priority - b.priority);
  const visible = all.filter(providerMatches);
  const shown = $('provider-shown');
  if (shown) shown.textContent = `${visible.length} of ${all.length} shown`;
  const rows = visible
    .map((provider, index, list) => {
      const st = providerState(provider);
      const cap = provider.requests_per_day ? ` / ${provider.requests_per_day}` : '';
      const isLocal = provider.kind === 'local';
      const editRow = state.editingLocal === provider.id
        ? `<tr class="edit-row"><td colspan="8">
             <div class="key-form">
               <input type="text" data-edit-url="${esc(provider.id)}" value="${esc(provider.base_url)}" size="46">
               <input type="text" data-edit-model="${esc(provider.id)}" value="${esc(provider.model)}" size="18">
               <button class="btn small" data-save-local="${esc(provider.id)}">Save</button>
               <button class="btn ghost small" data-cancel-local="1">Cancel</button>
             </div>
           </td></tr>`
        : '';
      return `<tr>
        <td class="primary"><strong>${esc(provider.label)}</strong><br><span class="muted">${esc(provider.model)}</span></td>
        <td data-label="Tier"><span class="badge ${provider.tier}">${esc(provider.tier)}</span></td>
        <td data-label="State"><span class="state ${st.cls}"><i></i>${esc(st.text)}</span></td>
        <td data-label="Order" class="num">${provider.priority}</td>
        <td data-label="Requests today" class="num">${num(provider.requests_today)}${cap}</td>
        <td data-label="Key">${provider.has_key ? 'set' : provider.keyless ? 'not needed' : '<span class="muted">missing</span>'}</td>
        <td data-label="Last error" class="wrap" title="${esc(provider.last_error || '')}">${provider.last_error ? esc(errorSummary(provider.last_error)) : '<span class="muted">—</span>'}</td>
        <td class="actions">
          <button class="btn ghost small" data-move="${esc(provider.id)}" data-dir="-1" ${index === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn ghost small" data-move="${esc(provider.id)}" data-dir="1" ${index === list.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="btn ghost small" data-toggle="${esc(provider.id)}" data-enabled="${provider.enabled ? 'false' : 'true'}">${provider.enabled ? 'Disable' : 'Enable'}</button>
          ${isLocal ? `<button class="btn ghost small" data-edit-local="${esc(provider.id)}">Edit</button>` : ''}
        </td>
      </tr>${editRow}`;
    });
  const body = rows.length
    ? rows.join('')
    : '<tr><td colspan="8" class="muted">No provider matches that filter.</td></tr>';
  $('providers-table').innerHTML = `<thead><tr>
      <th>Provider</th><th>Tier</th><th>State</th><th>Order</th><th>Requests today</th><th>Key</th><th>Last error</th><th></th>
    </tr></thead><tbody>${body}</tbody>`;
}

function renderKeys() {
  const data = state.keys;
  if (!data) return;
  $('key-mode').textContent = data.writable ? 'Stored sealed in keys.enc (AES-256-GCM)' : 'Read-only: keys come from the environment';
  const lock = $('key-lock');
  if (!data.writable) {
    lock.hidden = false;
    lock.textContent = 'Key storage is locked. Set LLMFUSION_MASTER_KEY and restart the server to add or remove keys here. Keys already supplied by the environment still work.';
  } else {
    lock.hidden = true;
  }
  const byId = new Map(state.providers.map((p) => [p.id, p]));
  $('keys-table').innerHTML = `<thead><tr><th>Provider</th><th>Key</th><th></th></tr></thead><tbody>${data.keys
    .map((entry) => {
      const provider = byId.get(entry.id);
      const label = provider ? provider.label : entry.id;
      const status = entry.has_key ? '<span class="state ok"><i></i>set</span>' : entry.keyless ? '<span class="muted">not needed</span>' : '<span class="state bad"><i></i>missing</span>';
      return `<tr>
        <td class="primary"><strong>${esc(label)}</strong><br><span class="muted">${esc(entry.id)}</span></td>
        <td data-label="Key">${status}</td>
        <td class="actions">${entry.keyless ? '' : `<div class="key-form">
            <input type="password" placeholder="paste key" data-key-input="${esc(entry.id)}" ${data.writable ? '' : 'disabled'}>
            <button class="btn small" data-save-key="${esc(entry.id)}" ${data.writable ? '' : 'disabled'}>Save</button>
            <button class="btn danger small" data-delete-key="${esc(entry.id)}" ${data.writable && entry.has_key ? '' : 'disabled'}>Remove</button>
          </div>`}</td>
      </tr>`;
    })
    .join('')}</tbody>`;
}

function renderUsage() {
  const series = (state.analytics && state.analytics.series) || [];
  const metric = state.usageMetric;
  renderChart($('usage-chart'), series, metric);

  const totalRequests = series.reduce((sum, point) => sum + point.requests, 0);
  const totalTokens = series.reduce((sum, point) => sum + point.tokens, 0);
  const todayRequests = state.providers.reduce((sum, p) => sum + p.requests_today, 0);
  const shareBase = todayRequests || 1;
  const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
  $('usage-summary').textContent =
    `${plural(totalRequests, 'request')} and ${num(totalTokens)} tokens over ${series.length} days; ` +
    `${plural(todayRequests, 'request')} today.`;

  const rows = state.providers
    .slice()
    .sort((a, b) => b.requests_today - a.requests_today)
    .map((p) => {
      const share = Math.round((p.requests_today / shareBase) * 100);
      return `<tr>
      <td class="primary"><strong>${esc(p.label)}</strong></td>
      <td data-label="Tier"><span class="badge ${p.tier}">${esc(p.tier)}</span></td>
      <td data-label="Requests today" class="num">${num(p.requests_today)}</td>
      <td data-label="Share" class="num">${p.requests_today ? share + '%' : '—'}</td>
      <td data-label="Daily cap" class="num">${p.requests_per_day ? num(p.requests_per_day) : '—'}</td>
      <td data-label="Tokens this month" class="num">${num(p.tokens_this_month)}</td>
      <td data-label="Last minute" class="num">${p.requests_per_minute ? `${p.requests_last_minute} / ${p.requests_per_minute}` : '—'}</td>
    </tr>`;
    });
  $('usage-table').innerHTML = `<thead><tr><th>Provider</th><th>Tier</th><th>Requests today</th><th>Share</th><th>Daily cap</th><th>Tokens this month</th><th>Last minute</th></tr></thead><tbody>${rows.join('')}</tbody>`;
}

function renderMonitoring() {
  const data = state.events;
  if (!data) return;
  const stats = data.stats || { total: 0, failed: 0, last_hour: 0 };
  const events = data.events || [];
  const latencies = events.filter((e) => e.ok).map((e) => e.ms).sort((a, b) => a - b);
  const pct = (p) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] : null);
  const success = events.length ? Math.round(((events.length - events.filter((e) => !e.ok).length) / events.length) * 100) : null;
  const cards = [
    { label: 'Attempts in buffer', value: num(stats.total) },
    { label: 'Success rate', value: success === null ? '—' : success + '%', cls: success !== null && success < 90 ? 'warn' : '' },
    { label: 'Median latency', value: pct(50) === null ? '—' : pct(50) + ' ms' },
    { label: 'p95 latency', value: pct(95) === null ? '—' : pct(95) + ' ms' },
    { label: 'Failed attempts', value: num(stats.failed), cls: stats.failed ? 'warn' : '' },
    { label: 'Last hour', value: num(stats.last_hour) },
  ];
  $('monitor-cards').innerHTML = cards
    .map((card) => `<div class="card ${card.cls || ''}"><div class="label">${esc(card.label)}</div><div class="value">${esc(card.value)}</div></div>`)
    .join('');

  const detailOf = (event) => event.reason || event.model || '';
  const rows = (data.events || []).map((event) => `<tr>
      <td class="primary num">${esc(new Date(event.ts).toLocaleTimeString())}</td>
      <td data-label="Provider">${esc(event.provider)}</td>
      <td data-label="Result"><span class="state ${event.ok ? 'ok' : 'bad'}"><i></i>${event.ok ? 'ok' : 'failed'}</span></td>
      <td data-label="Status" class="num">${event.status || '—'}</td>
      <td data-label="Took" class="num">${event.ms} ms</td>
      <td data-label="Detail" class="wrap" title="${esc(detailOf(event))}">${esc(detailOf(event).slice(0, 160))}${detailOf(event).length > 160 ? '…' : ''}</td>
    </tr>`);
  $('events-table').innerHTML = `<thead><tr><th>Time</th><th>Provider</th><th>Result</th><th>Status</th><th>Took</th><th>Detail</th></tr></thead>
    <tbody>${rows.length ? rows.join('') : '<tr><td colspan="6" class="muted">No requests yet in this run.</td></tr>'}</tbody>`;
}

function renderSettings() {
  const data = state.settings;
  if (!data) return;
  const form = $('settings-form');
  const timeout = data.settings.timeout_ms ?? data.env.timeout_ms;
  const cooldown = data.settings.cooldown_seconds ?? data.env.cooldown_seconds;
  if (document.activeElement !== form.timeout_ms) form.timeout_ms.value = timeout;
  if (document.activeElement !== form.cooldown_seconds) form.cooldown_seconds.value = cooldown;

  const rows = [
    ['Endpoint', '/v1/chat/completions'],
    ['Listen', `${data.config.host}:${data.config.port}`],
    ['State file', data.config.statePath],
    ['Key source', data.env.key_source],
    ['Key storage writable', data.env.key_writable ? 'yes' : 'no (set LLMFUSION_MASTER_KEY)'],
    ['API token required', data.config.apiTokenRequired ? 'yes' : 'no'],
    ['Effective timeout', `${timeout} ms`],
    ['Effective cooldown', `${cooldown} s`],
  ];
  $('config-table').innerHTML = `<tbody>${rows
    .map(([key, value]) => `<tr><td class="muted">${esc(key)}</td><td>${esc(value)}</td></tr>`)
    .join('')}</tbody>`;
}

/* ---------- data loading ---------- */

async function loadView(view) {
  if (view === 'overview') {
    const [overview, providers, analytics] = await Promise.all([
      api('/api/overview'),
      api('/api/providers'),
      api('/api/analytics?days=14'),
    ]);
    state.overview = overview;
    state.providers = providers.providers;
    state.analytics = analytics;
    renderOverview();
  } else if (view === 'providers') {
    state.providers = (await api('/api/providers')).providers;
    renderProviders();
  } else if (view === 'keys') {
    const [keys, providers] = await Promise.all([api('/api/keys'), api('/api/providers')]);
    state.keys = keys;
    state.providers = providers.providers;
    renderKeys();
  } else if (view === 'usage') {
    const [analytics, providers] = await Promise.all([
      api(`/api/analytics?days=${state.usageDays}`),
      api('/api/providers'),
    ]);
    state.analytics = analytics;
    state.providers = providers.providers;
    renderUsage();
  } else if (view === 'monitoring') {
    state.events = await api('/api/events?limit=80');
    renderMonitoring();
  } else if (view === 'settings') {
    state.settings = await api('/api/settings');
    renderSettings();
  }
  $('last-updated').textContent = `updated ${new Date().toLocaleTimeString()}`;
}

async function refresh() {
  try {
    await loadView(state.view);
    const health = await api('/health');
    const pill = $('status-pill');
    pill.textContent = `${health.providers_ready}/${health.providers_total} providers ready`;
    pill.className = health.providers_ready > 0 ? 'pill ok' : 'pill warn';
  } catch (error) {
    const pill = $('status-pill');
    pill.textContent = 'server unreachable';
    pill.className = 'pill bad';
  }
}

function setView(view) {
  state.view = view;
  if (location.hash.slice(1) !== view) history.replaceState(null, '', `#${view}`);
  document.querySelectorAll('.nav-item').forEach((button) => {
    button.classList.toggle('active', button.dataset.view === view);
  });
  document.querySelectorAll('.view').forEach((section) => {
    section.hidden = section.id !== `view-${view}`;
  });
  $('view-title').textContent = view.charAt(0).toUpperCase() + view.slice(1);
  refresh();
}

/* ---------- interactions ---------- */

document.getElementById('nav').addEventListener('click', (event) => {
  const button = event.target.closest('.nav-item');
  if (button) setView(button.dataset.view);
});

$('refresh').addEventListener('click', refresh);

$('usage-days').addEventListener('change', (event) => {
  state.usageDays = Number(event.target.value);
  loadView('usage').catch((error) => toast(error.message, true));
});

$('usage-metric').addEventListener('change', (event) => {
  state.usageMetric = event.target.value;
  renderUsage();
});

$('refresh-local').addEventListener('click', async () => {
  const button = $('refresh-local');
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const result = await api('/api/local/refresh', { method: 'POST' });
    const running = (result.runtimes || []).filter((r) => r.running);
    toast(running.length ? `found ${running.map((r) => r.label).join(', ')}` : 'no local runtime answered');
    await loadView('providers');
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'Check local runtimes';
  }
});

document.addEventListener('click', async (event) => {
  const toggle = event.target.closest('[data-toggle]');
  if (toggle) {
    try {
      await api(`/api/providers/${toggle.dataset.toggle}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: toggle.dataset.enabled === 'true' }),
      });
      toast(`${toggle.dataset.toggle} ${toggle.dataset.enabled === 'true' ? 'enabled' : 'disabled'}`);
      await loadView('providers');
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }

  const move = event.target.closest('[data-move]');
  if (move) {
    const ordered = state.providers.slice().sort((a, b) => a.priority - b.priority);
    const index = ordered.findIndex((p) => p.id === move.dataset.move);
    const target = index + Number(move.dataset.dir);
    if (index < 0 || target < 0 || target >= ordered.length) return;
    const reordered = ordered.slice();
    const [moved] = reordered.splice(index, 1);
    reordered.splice(target, 0, moved);
    try {
      await Promise.all(
        reordered.map((provider, position) =>
          api(`/api/providers/${provider.id}`, { method: 'PATCH', body: JSON.stringify({ priority: position * 10 }) }),
        ),
      );
      await loadView('providers');
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }

  const editLocal = event.target.closest('[data-edit-local]');
  if (editLocal) {
    state.editingLocal = state.editingLocal === editLocal.dataset.editLocal ? null : editLocal.dataset.editLocal;
    renderProviders();
    return;
  }

  if (event.target.closest('[data-cancel-local]')) {
    state.editingLocal = null;
    renderProviders();
    return;
  }

  const saveLocal = event.target.closest('[data-save-local]');
  if (saveLocal) {
    const id = saveLocal.dataset.saveLocal;
    const url = document.querySelector(`[data-edit-url="${id}"]`).value.trim();
    const model = document.querySelector(`[data-edit-model="${id}"]`).value.trim();
    try {
      await api(`/api/providers/${id}`, { method: 'PATCH', body: JSON.stringify({ base_url: url, model }) });
      await api('/api/local/refresh', { method: 'POST' });
      state.editingLocal = null;
      toast(`${id} updated`);
      await loadView('providers');
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }

  const saveKey = event.target.closest('[data-save-key]');
  if (saveKey) {
    const id = saveKey.dataset.saveKey;
    const input = document.querySelector(`[data-key-input="${id}"]`);
    const value = input ? input.value.trim() : '';
    if (!value) {
      toast('paste a key first', true);
      return;
    }
    try {
      await api(`/api/keys/${id}`, { method: 'PUT', body: JSON.stringify({ key: value }) });
      if (input) input.value = '';
      toast(`key stored for ${id}`);
      await loadView('keys');
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }

  const deleteKey = event.target.closest('[data-delete-key]');
  if (deleteKey) {
    try {
      await api(`/api/keys/${deleteKey.dataset.deleteKey}`, { method: 'DELETE' });
      toast(`key removed for ${deleteKey.dataset.deleteKey}`);
      await loadView('keys');
    } catch (error) {
      toast(error.message, true);
    }
  }
});

$('provider-filter').addEventListener('input', (event) => {
  state.providerFilter = event.target.value;
  if (state.view === 'providers') renderProviders();
});

$('provider-ready-only').addEventListener('change', (event) => {
  state.providerReadyOnly = event.target.checked;
  if (state.view === 'providers') renderProviders();
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('#notice-toggle')) return;
  state.noticeOpen = !state.noticeOpen;
  if (state.overview) renderOverview();
});

$('settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  try {
    await api('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify({
        timeout_ms: Number(form.timeout_ms.value),
        cooldown_seconds: Number(form.cooldown_seconds.value),
      }),
    });
    $('settings-status').textContent = 'saved';
    await loadView('settings');
  } catch (error) {
    toast(error.message, true);
  }
});

/* ---------- boot ---------- */

api('/health')
  .then((health) => {
    $('brand-version').textContent = `v${health.version}`;
  })
  .catch(() => {});

const initialView = ['overview', 'providers', 'keys', 'usage', 'monitoring', 'settings'].includes(location.hash.slice(1))
  ? location.hash.slice(1)
  : 'overview';
setView(initialView);

window.addEventListener('hashchange', () => {
  const view = location.hash.slice(1);
  if (view && view !== state.view) setView(view);
});

setInterval(() => {
  if (document.hidden) return;
  if (state.view === 'monitoring' || state.view === 'overview') refresh();
}, 6000);
