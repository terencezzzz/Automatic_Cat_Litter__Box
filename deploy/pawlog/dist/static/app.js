/* PawLog with online vision visit history. */
'use strict';
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const asset = name => `/static/assets/${name}`;
const photo = asset('demo-litter-box.png');
const pill = (label, type = 'neutral', symbol = '') => `<span class="pill ${type}">${symbol ? icon(symbol) : ''}${escapeHtml(label)}</span>`;
const arrowLink = (label, href) => `<a class="text-link" href="${href}">${escapeHtml(label)}${icon('arrow')}</a>`;
const names = {overview:'Overview',camera:'Camera',history:'History',detail:'Observation',cleaning:'Cleaning',cats:'My Cats',cat:'Cat health',notifications:'Notifications',settings:'Settings',database:'Database',profile:'Profile'};
const defaultCameraIp = 'pawlog-cam.local';
const cameraIpStorageKey = 'pawlog.cameraIp';
const streamStorageKey = 'pawlog.streamOverride';
function loadCameraIp() {
  try {
    const saved = localStorage.getItem(cameraIpStorageKey);
    if (saved && validCameraIp(saved)) return saved;
  } catch {}
  return defaultCameraIp;
}
function saveCameraIp(value, streamOverride) {
  try {
    localStorage.setItem(cameraIpStorageKey, value);
    if (streamOverride !== undefined) localStorage.setItem(streamStorageKey, streamOverride);
    return true;
  } catch {
    return false;
  }
}
function loadStreamOverride() {
  try { return localStorage.getItem(streamStorageKey) || ''; } catch { return ''; }
}
const defaultSettings = () => ({cameraIp:defaultCameraIp,streamOverride:''});
const historyCategories = [
  {name:'Box visit', icon:'paw'},
];
const defaultFilters = () => ({date:'', cat:'', category:'', observation:''});
const state = {
  cats: [
    {id:'mochi',name:'Mochi',age:2,breed:'Brown & white tabby',sample:true,photo:asset('mochi.jpg')},
    {id:'luna',name:'Luna',age:3,breed:'British Shorthair',sample:true,photo:asset('luna.jpg')},
  ],
  events: [
    {id:'sample-1',time:'10:42 AM',date:'2026-11-08',kind:'Manual photo',catId:'',status:'Review image'},
    {id:'sample-2',time:'9:18 AM',date:'2026-11-08',kind:'Box visit',catId:'',status:'Review image'},
    {id:'sample-3',time:'8:05 AM',date:'2026-11-08',kind:'Box visit',catId:'luna',status:'Pending'},
    {id:'sample-4',time:'7:21 AM',date:'2026-11-08',kind:'Box visit',catId:'',status:'Failed'},
    {id:'sample-5',time:'5:03 PM',date:'2026-11-07',kind:'Box visit',catId:'mochi',status:'Review image'},
  ],
  filters:defaultFilters(), sortAscending:false, selectedRecordId:'', overviewCat:'all',
  cameraStream:null, cameraError:'',
  analysisTimer:null,
  settings:{...defaultSettings(),cameraIp:loadCameraIp(),streamOverride:loadStreamOverride()},
};
// Cat profiles and visit assignments are saved by PawLog (D1 on the hosted site, a JSON file on the local PC).
const identityKey = 'pawlog-cat-identities-v1';  // Old browser-only storage, migrated once.
const savedCatIds = new Set();

async function putJson(path, body) {
  const response = await fetch(path, {method:'PUT', headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body), signal:AbortSignal.timeout(8000)});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Request failed');
  return result;
}

// Keeps cat photos small enough for the database.
async function shrinkPhoto(source, size = 256) {
  if (!source || !source.startsWith('data:')) return source || '';
  const image = new Image();
  image.src = source;
  await image.decode();
  const scale = Math.min(1, size / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', .85);
}

async function saveCat(cat) {
  const photo = await shrinkPhoto(cat.photo);
  await putJson('/api/cats/' + encodeURIComponent(cat.id), {name:cat.name, age:cat.age, breed:cat.breed || '', photo});
  savedCatIds.add(cat.id);
  const saved = {...cat, photo, sample:false};
  state.cats = state.cats.some(item => item.id === cat.id)
    ? state.cats.map(item => item.id === cat.id ? saved : item) : [...state.cats, saved];
  return saved;
}

async function assignVisit(record, catId) {
  const cat = catById(catId);
  if (cat && !savedCatIds.has(cat.id)) await saveCat(cat);
  await putJson(`/api/vision-visits/${encodeURIComponent(record.id)}/cat`, {catId});
  record.catId = catId;
  applyHealth();
}

async function migrateBrowserIdentities() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(identityKey) || 'null'); } catch { return false; }
  if (!Array.isArray(saved?.cats) || !saved.cats.length) return false;
  for (const cat of saved.cats) {
    try { await saveCat(cat); } catch {}
  }
  for (const [visit, catId] of Object.entries(saved.assignments || {})) {
    if (!catId || !savedCatIds.has(catId)) continue;
    try { await putJson(`/api/vision-visits/${encodeURIComponent(visit)}/cat`, {catId}); } catch {}
  }
  try { localStorage.removeItem(identityKey); } catch {}
  return true;
}

async function loadCats() {
  try {
    const response = await fetch('/api/cats', {cache:'no-store', signal:AbortSignal.timeout(4000)});
    if (!response.ok) throw new Error('Cat request failed');
    const cats = await response.json();
    savedCatIds.clear();
    cats.forEach(cat => savedCatIds.add(cat.id));
    state.cats = cats;
    render();
  } catch {
    toast('Could not load cat profiles. Showing sample cats.');
  }
}

let device = {};
let motorRequestPending = false;
// The local PawLog server answers on any loopback name (127.0.0.1, localhost, [::1]).
// The hosted site is HTTPS, so it never shows the USB motor buttons.
const localDashboard = location.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);

const motorTone = {Ready:'', Running:'blue', Starting:'blue', Blocked:'amber', Fault:'red', Disconnected:'amber'};
function updateDevice() {
  const panel = $('#motor-panel');
  if (panel) {
    const connected = !!device.motor && device.motor !== 'Disconnected';
    const label = device.motor || (localDashboard ? 'Not started' : 'Local PC only');
    const pillElement = $('#motor-pill');
    pillElement.className = 'pill ' + (motorTone[device.motor] ?? 'neutral');
    pillElement.textContent = label;
    const status = device.result || (localDashboard
      ? 'Start PawLog with --demo-motor COM3 (your Arduino port) to enable the button.'
      : 'Open PawLog on the PC that is connected to the Arduino.');
    if ($('#usb-status').textContent !== status) $('#usb-status').textContent = status;
    $('[data-action="usb-run"]').disabled = !device.canRun || motorRequestPending;
    $('[data-action="usb-stop"]').disabled = !connected;
    $('#remote-hint').hidden = localDashboard;
    const log = $('#motor-log');
    const lines = Array.isArray(device.log) ? device.log : [];
    const html = lines.length ? lines.map(line => `<li>${escapeHtml(line)}</li>`).join('') : '<li class="fine">No motor messages yet.</li>';
    if (log.innerHTML !== html) log.innerHTML = html;
  }
  const banner = $('#device-banner');
  if (banner) banner.textContent = device.motor ? 'USB · ' + device.motor : localDashboard ? 'Local PawLog' : 'PawLog history';
  if ($('#overview-motor')) $('#overview-motor').textContent = device.motor || 'Local USB required';
  if ($('#overview-cat')) $('#overview-cat').textContent = device.catPresent === true ? 'Cat detected' : device.catPresent === false ? 'No cat detected' : 'Unknown';
}

async function refreshDevice() {
  if (!localDashboard) return;
  try {
    const response = await fetch('/api/local/device',{cache:'no-store',signal:AbortSignal.timeout(1200)});
    device = response.ok ? await response.json() : {};
  } catch {
    device = {};
  }
  updateDevice();
}

async function requestMotor(action) {
  const run = action === 'run';
  if (run && (!device.canRun || motorRequestPending)) return;
  if (run) motorRequestPending = true;
  updateDevice();
  try {
    const response = await fetch('/api/local/' + action,{method:'POST',signal:AbortSignal.timeout(3000)});
    const result = await response.json();
    toast(result.message || result.error);
  } catch {
    toast('USB request could not be confirmed. Check the device.');
  } finally {
    await refreshDevice();
    if (run) motorRequestPending = false;
    updateDevice();
  }
}

const catById = id => state.cats.find(cat => cat.id === id);
const catName = id => catById(id)?.name || 'Unassigned';
const catOptions = (selected = '', all = false) => `${all ? '<option value="">All cats</option><option value="unassigned">Unassigned</option>' : '<option value="">Unassigned</option>'}${state.cats.map(cat=>`<option value="${escapeHtml(cat.id)}" ${selected===cat.id?'selected':''}>${escapeHtml(cat.name)}</option>`).join('')}`;
const catAvatar = cat => cat?.photo ? `<img src="${escapeHtml(cat.photo)}" alt="${escapeHtml(cat.name)}" width="40" height="40">` : `<span class="observation-icon">${icon('cat')}</span>`;
const heading = (title, subtitle = '', actions = '') => `<div class="page-heading"><div><h1>${title}</h1>${subtitle ? `<p>${subtitle}</p>` : ''}</div>${actions ? `<div class="heading-actions">${actions}</div>` : ''}</div>`;
const viewPhotosButton = () => `<a class="button" href="#history">${icon('camera')}View photos</a>`;
const snapshot = (className = '') => `<div class="snapshot ${className}"><img src="${photo}" alt="Gray tabby beside a clean litter tray" width="1536" height="1024"><span class="sample-label">Sample image</span></div>`;
const empty = (title, description) => `<div class="empty-state">${icon('cat')}<h2>${title}</h2><p>${description}</p></div>`;
function toast(message) {
  const element = $('#toast');
  clearTimeout(toast.timer);
  element.textContent = message;
  element.hidden = false;
  toast.timer = setTimeout(() => { element.hidden = true; }, 5000);
}
function overview() {
  const choices = [{id:'all', name:'All cats'}, ...healthCats()];
  if (!choices.some(choice => choice.id === state.overviewCat)) state.overviewCat = 'all';
  const selected = state.overviewCat;
  const visits = visitsFor(selected).slice(0,5);
  const latest = visits[0];
  return `${heading('Overview', '', viewPhotosButton())}
  <div class="segmented overview-cats" role="group" aria-label="Show overview for">${choices.map(choice =>
    `<button type="button" data-action="overview-cat" data-id="${escapeHtml(choice.id)}" aria-pressed="${choice.id === selected}">${escapeHtml(choice.name)}</button>`).join('')}</div>
  <div class="dashboard-grid">
    <div class="stack">
      ${healthCard(selected)}
      <article class="panel snapshot-panel">
        <div class="panel-heading"><h2>Latest visit</h2>${arrowLink('Open camera','#camera')}</div>
        ${latest ? `<div class="snapshot"><img src="${visitImage(latest,'cat.jpg')}" alt="Cat during the latest visit"></div>
        <div class="snapshot-meta"><span>${latest.date} · ${latest.time}</span><span>${escapeHtml(catName(latest.catId))}</span></div>
        <div class="snapshot-result">${latest.status ? `<p>${levelPill(latest) || latest.status}</p>` : ''}${arrowLink('Open full record','#detail/' + latest.id)}</div>` : '<p class="fine">Waiting for a camera visit.</p>'}
      </article>
      <article class="panel"><div class="panel-heading"><h2>Recent visits</h2>${arrowLink('History','#history')}</div>${visits.map(event=>`<a class="visit-row" href="#detail/${event.id}">${catAvatar(catById(event.catId))}<div><strong>${escapeHtml(catName(event.catId))}</strong>${event.status ? `<small>${escapeHtml(event.status)}</small>` : ''}</div><time>${event.date} · ${event.time}</time>${icon('chevron')}</a>`).join('')}</article>
    </div>
    <div class="dashboard-side">
      <article class="panel status-panel"><div class="panel-heading"><h2>Device status</h2></div><dl class="status-list"><div class="status-row">${icon('camera')}<dt>Camera</dt><dd>${state.cameraError ? pill('Connection failed','amber') : pill('Open Camera to view')}</dd></div><div class="status-row">${icon('cat')}<dt>Cat presence</dt><dd><span id="overview-cat" class="pill">Unknown</span></dd></div><div class="status-row">${icon('clean')}<dt>Motor</dt><dd><span id="overview-motor" class="pill">Local USB required</span></dd></div></dl>${arrowLink('Check device connection','#settings')}</article>
      <article class="panel"><div class="panel-heading"><h2>My Cats</h2>${arrowLink('View cats','#cats')}</div><div class="cat-chips">${state.cats.slice(0,2).map(cat=>`<a class="cat-chip" href="#cats">${catAvatar(cat)}<span><strong>${escapeHtml(cat.name)}</strong><small>${cat.age === '' ? 'Age not set' : escapeHtml(cat.age) + ' years old'}</small></span></a>`).join('')}</div></article>
    </div>
  </div>`;
}
function camera() {
  const urls = cameraEndpoints(state.settings);
  const stream = state.cameraStream;
  const status = stream ? (stream.ready ? 'Live' : 'Connecting…') : state.cameraError;
  return `${heading('Camera','',viewPhotosButton())}<div class="split-layout">
    <article class="panel">
      <div class="panel-heading"><h2>Live camera</h2></div>
      <div class="camera-view">${stream
        ? `<div id="camera-stream"></div>`
        : `<div class="offline-view">${icon('camera')}<h3>Stream is off</h3></div>`}</div>
      <p class="fine" id="camera-status" role="status">${escapeHtml(status)}</p>
      <div class="action-row">
        <button class="button" data-action="toggle-stream">${stream?'Stop live stream':'Start live stream'}</button>
        <a class="button secondary" href="${escapeHtml(urls.home)}" target="_blank" rel="noopener noreferrer">Open camera</a>
        <a class="text-link" href="${escapeHtml(urls.stream)}" target="_blank" rel="noopener noreferrer">Open stream in new tab</a>
      </div>
    </article>
    <article class="panel">
      <h2>Camera connection</h2>
      <p class="fine">${escapeHtml(state.settings.cameraIp)}</p>
      <p class="fine">Join the same Wi-Fi or hotspot as the camera. If prompted, allow local network access.</p>
      ${arrowLink('Camera settings','#settings')}
    </article>
  </div>`;
}

function stopCameraStream() {
  const stream = state.cameraStream;
  if (!stream) return;
  clearInterval(stream.frameCheck);
  stream.image.onerror = null;
  stream.image.removeAttribute('src');
  state.cameraStream = null;
}

function startCameraStream() {
  const url = new URL(cameraEndpoints(state.settings).stream);
  url.searchParams.set('_', Date.now());
  const image = new Image();
  image.className = 'live-camera-frame';
  image.alt = 'Live view from your ESP32-CAM';
  const stream = {image, ready:false, frameCheck:null};
  state.cameraStream = stream;
  state.cameraError = '';

  const fail = () => {
    stopCameraStream();
    state.cameraError = 'Could not play the stream. Check the Wi-Fi and local network permission, or open the stream in a new tab.';
    if (currentRoute().page === 'camera') render();
  };
  const deadline = Date.now() + 12000;
  image.onerror = fail;
  // An MJPEG response stays open, so check for the first decoded frame.
  stream.frameCheck = setInterval(() => {
    if (image.naturalWidth > 0) {
      clearInterval(stream.frameCheck);
      stream.ready = true;
      $('#camera-status').textContent = 'Live';
    } else if (Date.now() >= deadline) {
      fail();
    }
  }, 250);

  render();
  image.src = url.href;
}

let visionVisits = [];
let visitStatus = 'Checking for camera visits…';

let visitRevision = 0;
let deletingRecord = false;
const recordMenu = id => `<details class="profile-menu record-menu">
          <summary aria-label="Record options">⋯</summary>
          <div><button type="button" data-action="delete-record" data-id="${escapeHtml(id)}">Delete</button></div>
        </details>`;
async function deleteSelectedRecord(id) {
  const visit = visionVisits.find(item => item.id === id);
  if (!visit || deletingRecord) return;
  const menu = $('.record-menu');
  menu.open = false;
  $('summary', menu).focus();
  if (!window.confirm(`Permanently delete the record from ${visit.date} at ${visit.time} and all its photos? This cannot be undone.`)) return;
  deletingRecord = true;
  try {
    const response = await fetch('/api/vision-visits/' + encodeURIComponent(visit.id), {
      method:'DELETE', headers:{'X-PawLog-Delete':visit.id}
    });
    if (!response.ok && response.status !== 404) throw new Error();
    visitRevision++;
    visionVisits = visionVisits.filter(item => item.id !== visit.id);
    applyHealth();
    const route = currentRoute();
    if (route.page === 'detail' && route.id === visit.id) location.replace('#history');
    else if (route.page === 'history') refreshHistory();
    else render();
    toast(response.ok ? 'Record and photos deleted.' : 'Record no longer available.');
    refreshVisionVisits();
  } catch {
    toast('Could not confirm deletion. Refresh History and try again.');
  } finally {
    deletingRecord = false;
  }
}

async function refreshVisionVisits() {
  const revision = visitRevision;
  try {
    const response = await fetch('/api/vision-visits', {cache:'no-store', signal:AbortSignal.timeout(4000)});
    if (!response.ok) throw new Error('Visit request failed');
    const records = await response.json();
    if (revision !== visitRevision) return;
    const previous = JSON.stringify(visionVisits);
    visionVisits = records.map(record => {
      const captured = new Date(record.capturedAt);
      return {
        id:record.id, real:true, catId:record.catId || '', kind:'Box visit',
        date:captured.toLocaleDateString('sv-SE',{timeZone:'Asia/Kuala_Lumpur'}),
        time:captured.toLocaleTimeString('en-US',{timeZone:'Asia/Kuala_Lumpur',hour:'numeric',minute:'2-digit'}),
        timestamp:captured.getTime(),
        observation:record.observation, analysisStatus:record.analysisStatus, wasteDetected:record.wasteDetected,
        presenceSeconds:typeof record.presenceSeconds === 'number' ? record.presenceSeconds : null,
        status:record.wasteDetected?'Waste detected':'',
      };
    });
    applyHealth();
    visitStatus = visionVisits.length ? '' : 'Waiting for the first completed camera visit.';
    if (currentRoute().page === 'history') {
      $('#vision-status').textContent = visitStatus;
      if (previous !== JSON.stringify(visionVisits)) refreshHistory();
    } else if (['detail','overview','cats','cat','notifications'].includes(currentRoute().page) &&
        previous !== JSON.stringify(visionVisits) && !document.activeElement?.closest('#visit-assignment')) {
      render();
    }
  } catch {
    visitStatus = 'Could not read camera visits. Retrying…';
    if (currentRoute().page === 'history') $('#vision-status').textContent = visitStatus;
  }
}

const visitImage = (event, file) => `/visit-image/${encodeURIComponent(event.id)}/${file}`;

/* ---------- Health monitor ---------- */
const DAY = 86_400_000;
const VET_AFTER = 3;           // Unusual results in a row (same cat) before PawLog suggests a vet.
const BASELINE_DAYS = 14;      // Days used to learn a cat's usual habits.
const MIN_BASELINE_DAYS = 3;   // Need at least this much history before comparing.
const dayKey = time => new Date(time).toLocaleDateString('sv-SE',{timeZone:'Asia/Kuala_Lumpur'});
const shortDay = time => new Date(time).toLocaleDateString('en-US',{timeZone:'Asia/Kuala_Lumpur',month:'short',day:'numeric'});
const seconds = value => value >= 90 ? `${Math.round(value / 6) / 10} min` : `${Math.round(value)} s`;

// One simple word for each AI result.
function resultOf(observation) {
  if (!observation) return '';
  if (observation.blood === 'possible_red' || observation.blood === 'possible_tarry') return 'blood';
  return {typical:'normal',atypical:'unusual',unclear:'unclear'}[observation.appearance] || 'unclear';
}

// Health level for each visit, using the cat's earlier results:
// one unusual result = "watch"; VET_AFTER in a row = "vet"; possible blood is always "urgent".
function applyHealth() {
  const groups = new Map();
  for (const visit of [...visionVisits].sort((a,b) => a.timestamp - b.timestamp)) {
    const key = visit.catId || '';
    const streak = groups.get(key) || 0;
    const result = resultOf(visit.observation);
    let next = streak;
    if (result === 'unusual' || result === 'blood') next = streak + 1;
    else if (result === 'normal') next = 0;
    groups.set(key, next);
    visit.result = result;
    visit.streak = result === 'unusual' || result === 'blood' ? next : 0;
    visit.level = result === 'blood' ? 'urgent' : result === 'unusual' ? (next >= VET_AFTER ? 'vet' : 'watch')
      : result === 'normal' ? 'ok' : result === 'unclear' ? 'unclear' : visit.wasteDetected ? 'pending' : '';
    visit.status = visit.wasteDetected ? levelInfo[visit.level]?.label || 'Waste detected' : '';
  }
}

// Three health levels for each poop photo:
//   Looks healthy   = brown poop that holds its shape.
//   Looks unusual   = loose, hard or odd-colored poop (fewer than VET_AFTER times in a row).
//   Looks unhealthy = possible blood, or VET_AFTER unusual results in a row.
// "Hard to tell" (blurry or covered photo) is not a level and does not change the streak.
const levelInfo = {
  ok:{label:'Looks healthy',tone:'green'},
  watch:{label:'Looks unusual',tone:'amber'},
  vet:{label:'Looks unhealthy',tone:'red',why:'unusual again'},
  urgent:{label:'Looks unhealthy',tone:'red',why:'possible blood'},
  unclear:{label:'Hard to tell',tone:'neutral'},
  pending:{label:'Waiting for AI',tone:'blue'},
};
const levelText = level => levelInfo[level] ? levelInfo[level].label + (levelInfo[level].why ? ' · ' + levelInfo[level].why : '') : '';
const levelPill = visit => levelInfo[visit.level] ? pill(levelInfo[visit.level].label, levelInfo[visit.level].tone) : '';

const visitsFor = catId => catId === 'all' ? visionVisits : visionVisits.filter(visit => (visit.catId || '') === catId);

// Health summary time range: 'all', '30' or '7' days. Remembered in this browser.
const healthRanges = [['all','All'],['30','Last 30 days'],['7','Last 7 days']];
let healthRange = '7';
try { if (healthRanges.some(([value]) => value === localStorage.getItem('pawlog.healthRange'))) healthRange = localStorage.getItem('pawlog.healthRange'); } catch {}
const inRange = (visit, range, now = Date.now()) => range === 'all' || visit.timestamp > now - Number(range) * DAY;

function healthSummary(catId, range = '7', now = Date.now()) {
  const recent = visitsFor(catId).filter(visit => inRange(visit, range, now));
  const count = (...levels) => recent.filter(visit => levels.includes(visit.level)).length;
  return {visits:recent.length, healthy:count('ok'), unusual:count('watch'), unhealthy:count('vet', 'urgent'),
    unclear:count('unclear'), pending:count('pending')};
}

// Compares the last 24 hours with the cat's usual day (previous BASELINE_DAYS days).
function catBaseline(catId, now = Date.now()) {
  const visits = visitsFor(catId);
  const windowEnd = now - DAY;
  const earlier = visits.filter(visit => visit.timestamp <= windowEnd && visit.timestamp > windowEnd - BASELINE_DAYS * DAY);
  const first = Math.min(...visits.map(visit => visit.timestamp));
  const days = Math.min(BASELINE_DAYS, Math.floor((windowEnd - first) / DAY));
  const last = visits.filter(visit => visit.timestamp > windowEnd);
  const averageTime = list => {
    const times = list.map(visit => visit.presenceSeconds).filter(value => typeof value === 'number');
    return times.length ? times.reduce((sum, value) => sum + value, 0) / times.length : null;
  };
  const result = {learning:!Number.isFinite(first) || days < MIN_BASELINE_DAYS, daysLearned:Math.max(0, days || 0),
    perDay:days > 0 ? earlier.length / days : 0, today:last.length,
    usualTime:averageTime(earlier), todayTime:averageTime(last), alerts:[]};
  if (result.learning) return result;
  if (result.perDay >= 1 && result.today === 0) {
    result.alerts.push({tone:'red', title:'No visits in the last 24 hours',
      text:`Usually about ${result.perDay.toFixed(1)} visits a day. Make sure your cat can reach the box. A cat that cannot pee needs a vet today.`});
  } else if (result.today >= Math.max(2 * result.perDay, result.perDay + 2)) {
    result.alerts.push({tone:'amber', title:'Many more visits than usual',
      text:`${result.today} visits in the last 24 hours, usually about ${result.perDay.toFixed(1)}. Frequent trips can mean a bladder or tummy problem.`});
  }
  if (result.usualTime && result.todayTime && result.todayTime >= Math.max(1.5 * result.usualTime, result.usualTime + 20)) {
    result.alerts.push({tone:'amber', title:'Longer visits than usual',
      text:`About ${seconds(result.todayTime)} per visit today, usually ${seconds(result.usualTime)}. Straining can be a sign of constipation or a urinary problem.`});
  }
  return result;
}

const healthCats = () => {
  const cats = state.cats.map(cat => ({id:cat.id, name:cat.name}));
  if (visionVisits.some(visit => !visit.catId)) cats.push({id:'', name:'Unassigned'});
  return cats;
};

function baselineBlock(catId, name) {
  const base = catBaseline(catId);
  if (base.learning) {
    return `<p class="fine baseline-line">${escapeHtml(name)}: learning usual habits (${base.daysLearned} of ${MIN_BASELINE_DAYS} days so far).</p>`;
  }
  const usual = `${base.perDay.toFixed(1)} visits/day${base.usualTime ? ` · ${seconds(base.usualTime)} each` : ''}`;
  const today = `${base.today} visits${base.todayTime ? ` · ${seconds(base.todayTime)} each` : ''}`;
  return `<dl class="baseline-grid"><div><dt>${escapeHtml(name)} usually</dt><dd>${usual}</dd></div><div><dt>Last 24 hours</dt><dd>${today}</dd></div></dl>
    ${base.alerts.map(alert => `<div class="callout ${alert.tone} spaced-small">${icon('info')}<p><strong>${escapeHtml(alert.title)}</strong><br>${escapeHtml(alert.text)}</p></div>`).join('')}
    ${base.alerts.length ? '' : `<p class="fine baseline-line">${icon('check')}Visits look like ${escapeHtml(name)}’s usual pattern.</p>`}`;
}

function healthCard(catId, showTrends = true) {
  const summary = healthSummary(catId, healthRange);
  const rangeLabel = healthRanges.find(([value]) => value === healthRange)[1];
  const name = catId === 'all' ? 'All cats' : catName(catId);
  const tiles = [['Healthy', summary.healthy, 'green'], ['Unusual', summary.unusual, summary.unusual ? 'amber' : 'neutral'],
    ['Unhealthy', summary.unhealthy, summary.unhealthy ? 'red' : 'neutral']];
  const cats = catId === 'all' ? healthCats() : [{id:catId, name}];
  const worst = visitsFor(catId).filter(visit => ['urgent','vet'].includes(visit.level) && inRange(visit, healthRange))[0];
  return `<article class="panel health-card"><div class="panel-heading"><h2>Health summary</h2>${catId !== 'all' && showTrends ? arrowLink('30-day trends', '#cat/' + (catId ? encodeURIComponent(catId) : 'unassigned')) : ''}</div>
    <div class="segmented health-range" role="group" aria-label="Health summary time range">${healthRanges.map(([value, label]) =>
      `<button type="button" data-action="health-range" data-range="${value}" aria-pressed="${value === healthRange}">${label}</button>`).join('')}</div>
    <p class="fine no-margin">${escapeHtml(name)} · ${healthRange === 'all' ? 'all time' : rangeLabel.toLowerCase()} · ${summary.visits} ${summary.visits === 1 ? 'visit' : 'visits'}</p>
    <div class="health-tiles">${tiles.map(([label, value, tone]) => `<div class="health-tile ${tone}"><strong>${value}</strong><span>${label}</span></div>`).join('')}</div>
    ${summary.unclear ? `<p class="fine no-margin">${summary.unclear} hard to tell (photo not clear enough to rate).</p>` : ''}
    ${summary.pending ? `<p class="fine no-margin">${summary.pending} waiting for the AI.</p>` : ''}
    ${worst ? `<div class="callout red spaced-small">${icon('info')}<p><strong>${escapeHtml(levelText(worst.level))}</strong><br>${escapeHtml(catName(worst.catId))} · ${worst.date} ${worst.time}. ${arrowLink('Open record', '#detail/' + worst.id)}</p></div>` : ''}
    <h3 class="health-subheading">Usual habits</h3>
    ${cats.length ? cats.map(cat => baselineBlock(cat.id, cat.name)).join('') : '<p class="fine">Assign visits to a cat to learn its habits.</p>'}
  </article>`;
}

// Single-series bar chart for 30 days. Native <title> gives a hover tooltip on each bar.
function barChart(title, days, valueOf, format, tone = 'green') {
  const values = days.map(valueOf);
  const known = values.filter(value => value !== null);
  const max = Math.max(1, ...known);
  const width = 600, height = 150, left = 34, bottom = 22, top = 10;
  const slot = (width - left) / days.length, bar = Math.max(4, slot - 4);
  const y = value => top + (height - top - bottom) * (1 - value / max);
  const bars = days.map((day, index) => {
    const value = values[index];
    const x = left + index * slot + (slot - bar) / 2;
    const tip = `<title>${day.label}: ${value === null ? 'no data' : format(value)}</title>`;
    if (!value) return `<g><rect class="chart-hit" x="${x - 2}" y="${top}" width="${bar + 4}" height="${height - top - bottom}">${tip}</rect></g>`;
    const top_ = y(value), base = height - bottom, r = Math.min(4, bar / 2, base - top_);
    return `<g><rect class="chart-hit" x="${x - 2}" y="${top}" width="${bar + 4}" height="${height - top - bottom}">${tip}</rect>
      <path class="chart-bar ${tone}" d="M${x},${base}V${top_ + r}Q${x},${top_} ${x + r},${top_}H${x + bar - r}Q${x + bar},${top_} ${x + bar},${top_ + r}V${base}Z">${tip}</path></g>`;
  }).join('');
  const rows = days.map((day, index) => `<tr><td>${day.label}</td><td>${values[index] === null ? '–' : format(values[index])}</td></tr>`).join('');
  return `<figure class="trend-chart"><figcaption><strong>${title}</strong><span>${known.length ? 'Max ' + format(Math.max(...known)) : 'No data yet'}</span></figcaption>
    <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${title}, last 30 days">
      <line class="chart-grid" x1="${left}" x2="${width}" y1="${y(max)}" y2="${y(max)}"/><text class="chart-axis" x="${left - 6}" y="${y(max) + 4}" text-anchor="end">${format(max)}</text>
      <line class="chart-base" x1="${left}" x2="${width}" y1="${height - bottom}" y2="${height - bottom}"/><text class="chart-axis" x="${left - 6}" y="${height - bottom + 4}" text-anchor="end">0</text>
      ${bars}
      <text class="chart-axis" x="${left}" y="${height - 4}">${days[0].label}</text><text class="chart-axis" x="${width}" y="${height - 4}" text-anchor="end">${days.at(-1).label}</text>
    </svg>
    <details class="chart-table"><summary>Show as table</summary><table><thead><tr><th>Day</th><th>${title}</th></tr></thead><tbody>${rows}</tbody></table></details></figure>`;
}

function catTrends(catId) {
  const now = Date.now();
  const visits = visitsFor(catId);
  const days = Array.from({length:30}, (_, index) => {
    const time = now - (29 - index) * DAY;
    const key = dayKey(time);
    const list = visits.filter(visit => visit.date === key);
    const times = list.map(visit => visit.presenceSeconds).filter(value => typeof value === 'number');
    return {label:shortDay(time), visits:list.length,
      time:times.length ? times.reduce((sum, value) => sum + value, 0) / times.length : null,
      unusual:list.filter(visit => visit.result === 'unusual' || visit.result === 'blood').length};
  });
  return `<article class="panel"><div class="panel-heading"><h2>Last 30 days</h2></div><div class="trend-grid">
    ${barChart('Visits per day', days, day => day.visits, value => String(Math.round(value)))}
    ${barChart('Average visit time', days, day => day.time, seconds)}
    ${barChart('Unusual or unhealthy poop', days, day => day.unusual, value => String(Math.round(value)), 'amber')}
  </div><p class="fine no-margin">Hover a bar for the exact value. Days without a visit time were recorded before PawLog measured visit length.</p></article>`;
}

function catPage(identifier) {
  const catId = identifier === 'unassigned' ? '' : decodeURIComponent(identifier);
  const cat = catById(catId);
  if (catId && !cat) return `${heading('Cat not found')}${arrowLink('Back to My Cats','#cats')}`;
  const name = cat ? cat.name : 'Unassigned visits';
  return `${arrowLink('Back to My Cats','#cats')}${heading(escapeHtml(name) + ' · Health', 'Visits, visit time and poop results from PawLog')}
    <div class="split-layout"><div class="stack">${catTrends(catId)}</div><div class="stack">${healthCard(catId, false)}</div></div>`;
}

function matchingHistoryEvents() {
  const {date, cat, observation} = state.filters;
  return visionVisits.filter(event =>
    (!date || event.date === date) &&
    (!cat || (cat === 'unassigned' ? !event.catId : event.catId === cat)) &&
    (!observation || (event.status || 'No observation') === observation)
  );
}
function eventTimestamp(event) {
  if (event.real) return event.timestamp;
  const [hour, minute, period] = event.time.split(/[: ]/);
  const hour24 = Number(hour) % 12 + (period === 'PM' ? 12 : 0);
  return Date.parse(event.date) + (hour24 * 60 + Number(minute)) * 60_000;
}
function historyResults() {
  const {category} = state.filters;
  const matches = matchingHistoryEvents();
  const events = matches.filter(event => !category || event.kind === category);
  const direction = state.sortAscending ? 1 : -1;
  events.sort((first, second) => direction * (eventTimestamp(first) - eventTimestamp(second)));
  const selected = events.find(event => event.id === state.selectedRecordId) || events[0];
  state.selectedRecordId = selected?.id || '';

  return `<div class="history-workspace">
    <section class="panel" aria-label="History results">
      <div class="history-categories" role="group" aria-label="Record category">
        ${historyCategories.map(item => `<button type="button" class="button secondary category-filter" data-action="history-category" data-category="${item.name}" aria-pressed="${category === item.name}">${icon(item.icon)}${item.name}<strong>${matches.filter(event => event.kind === item.name).length}</strong></button>`).join('')}
      </div>
      <p class="history-count" role="status">${events.length} ${events.length === 1 ? 'record' : 'records'}</p>
      ${events.length ? `<table class="history-table"><thead><tr>
        <th scope="col" aria-sort="${state.sortAscending ? 'ascending' : 'descending'}"><button class="text-link" type="button" data-action="history-sort">Capture time <span aria-hidden="true">${state.sortAscending ? '↑' : '↓'}</span></button></th>
        <th scope="col">Cat</th><th scope="col" class="type-column">Event</th><th scope="col">Observation</th>
      </tr></thead><tbody>${events.map(event => {
        const active = event.id === selected.id;
        return `<tr class="${active ? 'selected-record' : ''}" data-history-row="${event.id}">
          <td><a class="record-time history-record" href="#detail/${encodeURIComponent(event.id)}"><img src="${visitImage(event,'cat.jpg')}" alt="" width="65" height="46"><span><strong>${event.time}</strong><small>${event.date}</small></span></a></td>
          <td>${escapeHtml(catName(event.catId))}</td><td class="type-column">${event.kind}</td>
          <td>${event.status ? (levelPill(event) || pill(event.status, 'amber')) : ''}</td>
        </tr>`;
      }).join('')}</tbody></table>` : empty('No records found', visionVisits.length ? 'Try changing or resetting the filters.' : 'Completed camera visits will appear here automatically.')}
    </section>
    <aside class="panel history-detail" aria-labelledby="history-detail-title">
      <div class="panel-heading">
        <h2 id="history-detail-title">Record details</h2>
        ${selected ? recordMenu(selected.id) : ''}
      </div>
      <div id="history-selected">${selected ? historyRecordDetails(selected) : '<p class="fine">No record selected.</p>'}</div>
    </aside>
  </div>`;
}
function historyRecordDetails(event) {
  const portrait = visitImage(event,'cat.jpg');
  return `<div class="snapshot"><img src="${escapeHtml(portrait)}" alt="Cat visit from your camera"></div>
    <h3>${escapeHtml(catName(event.catId))}</h3>
    <dl class="status-list">
      <div class="status-row"><dt>Captured</dt><dd>${event.date} · ${event.time}</dd></div>
      <div class="status-row"><dt>Event</dt><dd>${event.kind}</dd></div>
      ${event.status ? `<div class="status-row"><dt>Observation</dt><dd>${levelPill(event) || escapeHtml(event.status)}</dd></div>` : ''}
      ${typeof event.presenceSeconds === 'number' ? `<div class="status-row"><dt>Time in box</dt><dd>${seconds(event.presenceSeconds)}</dd></div>` : ''}
    </dl>
    ${arrowLink('Open full record', '#detail/' + event.id)}`;
}
const observationOptions = [...new Set(Object.values(levelInfo).map(info => info.label)), 'No observation'];
function history() {
  const {date, cat, observation} = state.filters;
  return `${heading('History')}<p class="fine" id="vision-status" role="status">${escapeHtml(visitStatus)}</p><form id="history-filter" class="panel filter-bar">
    <label>Date<input type="date" name="date" value="${escapeHtml(date)}"></label>
    <label>Cat<select name="cat">${catOptions(cat,true)}</select></label>
    <label>Observation<select name="observation">
      <option value="">All observations</option>
      ${observationOptions.map(label => `<option${label === observation ? ' selected' : ''}>${label}</option>`).join('')}
    </select></label>
    <button class="text-link" type="button" data-action="reset-filters">Reset filters</button>
  </form><div id="history-results">${historyResults()}</div>`;
}
function refreshHistory(focusSelector) {
  $('#history-results').innerHTML = historyResults();
  if (focusSelector) $(focusSelector)?.focus({preventScroll:true});
}
function visitPhotos(event) {
  if(event.kind!=='Box visit') return `<div class="callout">${icon('cat')}<p>Cat photos are saved for box visits. ${arrowLink('Explore a sample visit','#detail/sample-2')}</p></div>`;
  // One sample portrait is reused with different presentation styles, not real captured frames.
  event.visitPhoto ||= catById(event.catId)?.photo || asset('mochi.jpg');
  event.coverFrame ??= 1;
  const frames=['Partial view','Full body','Less clear'];
  const selected=event.coverFrame;
  return `<article class="panel visit-photo-panel"><div class="panel-heading"><h2>Visit photos</h2>${pill('3 sample frames','blue')}</div><ol class="selection-flow"><li>Collect visit photos</li><li>AI suggests a cover</li><li>You confirm the cat</li></ol><div class="cover-preview"><div class="selected-cat-photo frame-${selected}"><img src="${escapeHtml(event.visitPhoto)}" alt="Selected sample cat photo, ${frames[selected].toLowerCase()}"><span class="sample-label">Demo image</span></div><div class="cover-explanation"><span>${pill(event.selecting?'Choosing…':event.manualCover?'Your cover choice':'Suggested cover · Demo',event.manualCover?'blue':'green')}</span><h3>${event.selecting?'Choosing a sample frame…':`Frame 0${selected+1} · ${frames[selected]}`}</h3> ${!event.selecting && selected===1?'<p>Full body and markings visible.</p>':''}<button class="button secondary" data-action="pick-cover" data-id="${event.id}" ${event.selecting?'disabled aria-busy="true"':''}>${icon('clean')}${event.selecting?'Selecting…':'Preview AI pick'}</button><p class="fine">Confirm the cat under Cat assignment.</p></div></div><div class="visit-filmstrip" aria-label="All cat photos from this sample visit">${frames.map((label,index)=>`<button class="visit-frame" data-action="choose-cover" data-id="${event.id}" data-frame="${index}" aria-pressed="${selected===index}" aria-label="Use frame 0${index+1}: ${label}" ${event.selecting?'disabled':''}><span class="frame-image frame-${index}"><img src="${escapeHtml(event.visitPhoto)}" alt=""></span><span><strong>Frame 0${index+1}</strong><small>${label}${selected===index?' · Cover':''}</small></span></button>`).join('')}</div><p class="fine no-margin spaced">These frames use different crops and effects from one sample photo.</p></article>`;
}
// The AI result for one visit, written to be read at a glance.
function stoolGuidance(observation, event = {}) {
  const {appearance, finding, blood} = observation;
  const possibleBlood = blood === 'possible_red' || blood === 'possible_tarry';
  const level = event.level || (possibleBlood ? 'urgent' : appearance === 'typical' ? 'ok' : appearance === 'atypical' ? 'watch' : 'unclear');
  const title = levelInfo[level]?.label || 'Hard to tell';
  const summary = possibleBlood ? (blood === 'possible_red'
      ? 'A red area on the poop may be blood. The photo alone cannot confirm it.'
      : 'A black, tar-like look may mean digested blood. The photo alone cannot confirm it.')
    : appearance === 'typical' ? 'The poop looks brown and holds its shape.'
    : appearance === 'atypical' ? ({loose:'The poop looks loose or watery.', hard:'The poop looks like hard, dry pellets.',
      unusual_color:'The color looks different from normal brown.'}[finding] || 'Something looks different in this photo.')
    : 'The photo does not show enough detail for a rating.';
  const details = {
    loose:'Check how your cat is eating and acting, and look at the next poop.',
    hard:'Watch for straining and check that your cat is eating, drinking and peeing as usual.',
    unusual_color:'Litter and lighting can change how poop looks. Check the next fresh poop in good light.',
  };
  const name = event.catId ? catName(event.catId) : 'this cat';
  const streak = event.streak || 1;
  let advice = 'Nothing to do. Keep an eye out for changes in poop or behavior.';
  let step = '';
  if (level === 'unclear') advice = 'Check the next fresh poop yourself in good light.';
  if (level === 'watch') {
    step = `Unusual result ${streak} of ${VET_AFTER} in a row for ${name}. One odd poop is common, so PawLog is watching.`;
    advice = (details[finding] || 'Compare it with your cat’s usual poop.') + ' Contact your vet sooner if your cat vomits, eats less or has less energy.';
  }
  if (level === 'vet') {
    step = `${streak} unusual results in a row for ${name}.`;
    advice = 'This keeps happening. Contact your vet and show them these photos. ' + (details[finding] || '');
  }
  if (level === 'urgent') advice = 'Call your vet soon and show them the photo. Get urgent care if your cat is bleeding heavily, has severe diarrhea, is very weak or keeps vomiting.';
  const tone = {ok:'green', watch:'amber', vet:'red', urgent:'red', unclear:'neutral'}[level] || 'neutral';
  const badge = {ok:'check', watch:'info', vet:'info', urgent:'info', unclear:'camera'}[level] || 'info';
  const facts = [['Color', observation.color], ['Shape', observation.shape], ['What the AI saw', observation.visible_details]];
  const clean = text => /\b(?:blood|bleeding|bloody|haemorrhage|hemorrhage)\b/i.test(text || '') ? 'See the result above.' : text;
  const retake = observation.photo && observation.photo !== 'waste-original.png';
  return `<div class="health-result ${tone}">
      <span class="health-badge">${icon(badge)}</span>
      <div><p class="health-kicker">${level === 'vet' ? 'See your vet' : level === 'watch' ? 'Keep watching' : level === 'urgent' ? 'Call your vet' : 'AI result'}</p>
      <h3>${title}</h3><p>${escapeHtml(summary)}</p></div>
    </div>
    ${step ? `<div class="streak ${tone}" aria-label="${escapeHtml(step)}">${Array.from({length:VET_AFTER}, (_, index) =>
      `<span class="${index < Math.min(streak, VET_AFTER) ? 'on' : ''}"></span>`).join('')}<p>${escapeHtml(step)}</p></div>` : ''}
    <div class="callout ${tone === 'green' || tone === 'neutral' ? '' : tone} spaced-small">${icon('info')}<p><strong>What to do</strong><br>${escapeHtml(advice)}</p></div>
    <dl class="health-facts">${facts.map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(clean(value))}</dd></div>`).join('')}</dl>
    ${retake ? `<div class="retake-note"><img src="${visitImage(event, observation.photo)}" alt="Extra photo the AI rated" width="96" height="64"><p class="fine no-margin">The first photo was unclear, so the AI rated a clearer extra photo (${observation.attempts || 2} photos tried).</p></div>`
      : observation.attempts > 1 ? `<p class="fine">The AI tried ${observation.attempts} photos and none were clear enough.</p>` : ''}
    <p class="fine no-margin">Photo limits: ${escapeHtml(clean(observation.limitations))}</p>
    ${level !== 'ok' && level !== 'unclear' ? `<p class="fine spaced-small"><a href="https://www.vet.cornell.edu/departments-centers-and-institutes/cornell-feline-health-center/health-information/feline-health-topics/diarrhea" target="_blank" rel="noopener noreferrer">Cornell Feline Health Center</a>${finding === 'hard' ? ' · <a href="https://vcahospitals.com/all-pets-hospital/know-your-pet/constipation-in-cats" target="_blank" rel="noopener noreferrer">VCA constipation guidance</a>' : ''}</p>` : ''}`;
}

function aiObservation(event) {
  const observation = event.observation;
  if (!event.wasteDetected) return '';
  const message = event.analysisStatus === 'failed'
    ? 'AI could not analyze this photo. PawLog will retry automatically.'
    : 'Waiting for the AI photo check.';
  return `<article class="panel ai-observation"><div class="panel-heading"><h2>Poop health check</h2>${pill('AI photo check','neutral')}</div>
    ${observation ? stoolGuidance(observation, event)
      : `<p class="fine" role="status">${message}</p>`}</article>`;
}

function visitAssignment(event) {
  return `<form id="visit-assignment" data-id="${escapeHtml(event.id)}" class="form-stack spaced">
    <label>Assign cat<select name="cat">${catOptions(event.catId)}<option value="new">Create new cat…</option></select></label>
    <label class="new-cat-name" hidden>Cat name<input name="catName" maxlength="60" autocomplete="off"></label>
    <button class="button" type="submit">Save assignment</button>
    <p class="fine no-margin">Saved to PawLog, so every device sees it.</p>
  </form>`;
}

function detail(identifier) {
  const event=visionVisits.find(item=>item.id===identifier) || state.events.find(item=>item.id===identifier);
  if(event?.real) {
    const images = [
      ['Cat visit','cat.jpg'],
      ['After the visit','waste-original.png'],
      ['Waste detection','detection.jpg'],
    ];
    return `<div class="record-toolbar">${arrowLink('Back to History','#history')}${recordMenu(event.id)}</div>${heading('Camera visit',`${event.date} · ${event.time} MYT`)}
      ${aiObservation(event)}<div class="split-layout ${event.wasteDetected ? 'spaced' : ''}">${images.map(([label,file])=>`
        <article class="panel"><h2>${label}</h2><div class="snapshot full-frame"><img src="${visitImage(event,file)}" alt="${label}"></div>${file === 'cat.jpg' ? visitAssignment(event) : ''}${file === 'detection.jpg' && event.wasteDetected === false ? '<p class="fine spaced no-margin">No poop detected</p>' : ''}</article>
      `).join('')}</div>
      <p class="detail-disclaimer spaced">AI can make mistakes. If you’re concerned about your cat’s health, consult a licensed veterinarian.</p>`;
  }
  if(!event) return `${heading('Record not found')}${arrowLink('Back to History','#history')}`;
  const pending=event.status==='Pending' || event.status==='Analyzing';
  const failed=event.status==='Failed';
  return `<a class="back-link" href="#history">${icon('arrow')}Back to History</a>${heading('Photo details','Sample photo observation · Nov '+event.date.slice(-2)+', '+event.time,`<button class="button secondary" data-action="retry" data-id="${event.id}" ${pending?'disabled':''}>${icon('clean')}${pending?'Analysis pending':'Preview analysis again'}</button>`)}<div class="split-layout"><div class="stack">${visitPhotos(event)}<article class="panel"><div class="panel-heading"><h2>Litter box photos</h2>${pill('Demo image')}</div><div class="detail-pictures"><div><h3>Original image</h3>${snapshot()}</div><div><h3>Detection image</h3><div class="detection-placeholder">${icon('camera')}No detection output.<br>Detector not connected.</div></div></div><div class="snapshot-meta"><span>${event.kind} · Sample record</span><span>No inference performed</span></div></article><article class="panel"><div class="panel-heading"><h2>Photo observation</h2>${pill(event.status,failed?'red':'amber')}</div>${pending?`<div class="callout">${icon('clock')}<p>Simulated analysis pending.<br><button class="text-link" data-action="finish-analysis" data-id="${event.id}">Show sample result ${icon('arrow')}</button></p></div>`:failed?`<div class="callout red">${icon('info')}<p>Sample analysis failed. The original photo is above.</p></div>`:`<div class="observation-intro"><span class="observation-icon">${icon('clean')}</span><div><h3>No visible stool in this sample.</h3></div></div><dl class="detail-observations"><div><dt>Observed color</dt><dd>Unable to assess</dd></div><div><dt>Observed shape</dt><dd>Unable to assess</dd></div><div><dt>Visible changes</dt><dd>Unable to assess</dd></div><div><dt>Image limitations</dt><dd>Generated sample image</dd></div></dl><div class="callout spaced">${icon('info')}<p><strong>Care guidance</strong><br>Contact your vet if you are concerned about your cat.</p></div>`}<p class="detail-disclaimer">Photo observations are not a diagnosis.</p></article></div><div class="stack"><article class="panel"><h2>Cat assignment</h2>${event.kind==='Box visit'?`<div class="identity-photo"><img src="${escapeHtml(event.visitPhoto)}" class="identity-frame-${event.coverFrame}" alt="Sample cover to help you identify the visiting cat"></div><p class="fine">${event.manualCover?'Your chosen':'Suggested'} cover · Frame 0${event.coverFrame+1} · Demo</p>`:''}<form id="assign-form" data-id="${event.id}" class="form-stack"><label>Assign to a cat<select name="cat">${catOptions(event.catId)}</select></label><button class="button" type="submit">Save assignment</button></form><p class="fine spaced">Changes reset on reload.</p></article></div></div>`;
}
async function manageCat(id, remove) {
  const cat = state.cats.find(item => item.id === id);
  if (!cat) return;
  if (remove && !window.confirm(`Delete ${cat.name} permanently? This deletes the profile, its assigned visits and their photos.`)) return;
  try {
    const response = await fetch('/api/cats/' + encodeURIComponent(id), {
      method: remove ? 'DELETE' : 'PATCH',
      headers: {'Content-Type': 'application/json'},
      body: remove ? undefined : JSON.stringify({archived: !cat.archived})
    });
    if (!response.ok) throw new Error((await response.json()).error || 'Request failed');
    await refreshVisionVisits();
    await loadCats();
  } catch (error) {
    toast(error.message);
  }
}
function cats() {
  return `${heading('My Cats','',`<button class="button" data-action="add-cat">${icon('plus')}Add a cat</button>`)}<div class="cat-grid">${state.cats.map((cat,index)=>`<article class="panel cat-profile ${cat.archived?'archived':''}"><details class="profile-menu"><summary aria-label="Options for ${escapeHtml(cat.name)}">⋯</summary><div><button data-action="archive-cat" data-id="${escapeHtml(cat.id)}">${cat.archived?'Unarchive':'Archive'}</button><button data-action="delete-cat" data-id="${escapeHtml(cat.id)}">Delete</button></div></details><div class="cat-cover ${index%2?'luna':''}">${icon('paw')}<img class="cat-avatar" src="${escapeHtml(cat.photo || asset('mochi.jpg'))}" alt="${cat.photo ? escapeHtml(cat.name) : ''}" width="83" height="83"></div><div class="cat-profile-body"><div class="cat-title"><h2>${escapeHtml(cat.name)}</h2>${pill(cat.archived ? 'Archived' : cat.sample ? 'Sample profile' : 'Cat profile')}</div><p>${escapeHtml(cat.breed||'Breed not set')}</p><dl class="cat-facts"><div><dt>Age</dt><dd>${cat.age === '' ? 'Age not set' : escapeHtml(cat.age) + ' years old'}</dd></div><div><dt>Assigned records</dt><dd>${visionVisits.filter(event=>event.catId===cat.id).length}</dd></div></dl><div class="cat-card-bottom"><span class="cat-links">${arrowLink('Health trends','#cat/' + encodeURIComponent(cat.id))}<button class="text-link" data-action="cat-history" data-id="${escapeHtml(cat.id)}">View history ${icon('arrow')}</button></span><button class="icon-button" data-action="edit-cat" data-id="${escapeHtml(cat.id)}" aria-label="Edit ${escapeHtml(cat.name)}">${icon('edit')}</button></div></div></article>`).join('')}<button class="panel cat-add" data-action="add-cat">${icon('cat')}<span class="text-link">${icon('plus')}Add a cat</span></button></div>`;
}
function cleaning() {
  return `${heading('Cleaning','Press the button to run one motor cycle and show the prototype tilting the tray.')}
  <div class="split-layout">
    <article id="motor-panel" class="panel motor-panel">
      <div class="panel-heading"><h2>Motor control</h2><span id="motor-pill" class="pill neutral">Checking…</span></div>
      <p id="usb-status" class="motor-status" role="status" aria-live="polite"></p>
      <div class="motor-actions">
        <button class="button motor-run" data-action="usb-run" disabled>${icon('clean')}Run motor</button>
        <button class="button danger" data-action="usb-stop" disabled>${icon('stop')}Stop</button>
      </div>
      <div id="remote-hint" class="callout amber" hidden>${icon('lock')}<p>The motor is plugged into the PawLog PC by USB, so these buttons only work on that PC at <strong>http://127.0.0.1:8080/#cleaning</strong> (or <strong>http://localhost:8080/#cleaning</strong>).</p></div>
      <div class="callout">${icon('info')}<p>One press = tilt, pause, then return. Keep hands clear of the tray and press <strong>Stop</strong> at any time.</p></div>
    </article>
    <article class="panel"><h2>Arduino messages</h2><ul id="motor-log" class="motor-log"></ul></article>
  </div>`;
}
function notifications() {
  const records = visionVisits.filter(event=>event.wasteDetected).slice(0,10);
  // Newest serious result per cat, so one ongoing problem shows once.
  const seen = new Set();
  const important = visionVisits.filter(event => ['urgent','vet'].includes(event.level) && event.timestamp > Date.now() - 7 * DAY &&
    !seen.has(event.catId || '') && seen.add(event.catId || ''));
  const habits = healthCats().flatMap(cat => catBaseline(cat.id).alerts.map(alert => ({...alert, cat})));
  const alerts = [
    ...important.map(event => `<div class="notification-row alert ${levelInfo[event.level].tone}"><span class="notification-icon">${icon('info')}</span>
      <div><h3>${escapeHtml(levelInfo[event.level].label)}</h3><p>${escapeHtml(catName(event.catId))}${event.level === 'vet' ? ` · ${event.streak} unusual results in a row` : ' · possible blood in the photo'}</p><time>${event.date} · ${event.time} MYT</time><br>
      ${arrowLink('Open full record','#detail/' + event.id)}</div></div>`),
    ...habits.map(alert => `<div class="notification-row alert ${alert.tone}"><span class="notification-icon">${icon('clock')}</span>
      <div><h3>${escapeHtml(alert.title)}</h3><p>${escapeHtml(alert.cat.name)} · ${escapeHtml(alert.text)}</p>
      ${arrowLink('Health trends','#cat/' + (alert.cat.id ? encodeURIComponent(alert.cat.id) : 'unassigned'))}</div></div>`),
  ];
  return `${heading('Notifications')}
    ${alerts.length ? `<article class="panel"><h2>Needs attention</h2>${alerts.join('')}</article>` : ''}
    <article class="panel ${alerts.length ? 'spaced' : ''}"><h2>Recent results</h2>${records.length
    ? records.map(record=>`<div class="notification-row"><span class="notification-icon">${icon('clean')}</span>
      <div><h3>${levelPill(record) || 'Waste detected'}</h3><p>${escapeHtml(catName(record.catId))}</p><time>${record.date} · ${record.time} MYT</time><br>
      ${arrowLink('Open full record','#detail/' + record.id)}</div></div>`).join('')
    : empty('No notifications','Waste detections will appear here.')}</article>`;
}
function validCameraIp(value) {
  if (/^(?=.{1,63}\.local$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.local$/i.test(value.trim())) return true;
  const parts=value.trim().split('.');
  return parts.length===4&&parts.every(part=>/^(0|[1-9]\d{0,2})$/.test(part)&&Number(part)<=255);
}
function cameraEndpoints(config) {
  const valid=validCameraIp(config.cameraIp);
  return {
    home:valid?`http://${config.cameraIp.trim()}/`:'',
    stream:config.streamOverride.trim()||(valid?`http://${config.cameraIp.trim()}:81/stream`:''),
  };
}
function cameraConnectionFields(config) {
  const urls=cameraEndpoints(config);
  return `<label>Camera address<input name="cameraIp" value="${escapeHtml(config.cameraIp)}" placeholder="${defaultCameraIp}" required maxlength="69" autocomplete="off" spellcheck="false"></label><dl class="camera-endpoints"><div><dt>Live stream URL <span id="stream-source">${config.streamOverride?'Custom override':'Automatic'}</span></dt><dd><output id="stream-preview">${escapeHtml(urls.stream)||'Enter a valid Camera address'}</output></dd></div></dl><details class="camera-advanced" ${config.streamOverride?'open':''}><summary>Advanced settings</summary><div class="form-stack"><p class="fine no-margin">Custom URLs stay fixed when you change the Camera address.</p><label>Live stream URL override<input name="streamOverride" type="url" value="${escapeHtml(config.streamOverride)}" placeholder="Automatic: port 81 /stream" maxlength="300" spellcheck="false"><small>Leave blank to use the automatic URL.</small></label><button class="text-link" data-action="automatic-camera-urls" type="button">Use automatic URLs ${icon('arrow')}</button></div></details>`;
}
function syncCameraFields(form) {
  const config={cameraIp:form.elements.cameraIp.value,streamOverride:form.elements.streamOverride.value};
  const urls=cameraEndpoints(config);
  $('#stream-preview').textContent=urls.stream||'Enter a valid Camera address';
  $('#stream-source').textContent=config.streamOverride.trim()?'Custom override':'Automatic';
}
function settings() {
  const config=state.settings;
  return `${heading('Settings')}<div class="settings-layout"><form id="settings-form" class="panel">
    <section class="settings-section"><h2>Live camera</h2><div class="form-stack">${cameraConnectionFields(config)}</div></section>
    <div class="action-row"><button class="button" type="submit">Save camera settings</button><button class="text-link" type="button" data-action="reset-settings">Reset</button></div>
    <p class="fine spaced no-margin">Live camera settings are saved in this browser.</p></form>
    <article class="panel"><h2>Database</h2><p class="fine">View saved History records and their database fields.</p><a class="button secondary" href="#database">Open database</a></article><article class="panel"><h2>Automatic monitoring</h2><p class="fine">Set the camera IP, USB port and cleaning mode when starting PawLog on the controller PC.</p></article></div>`;

}
// ---- Database page (inside the app, so the left navigation stays) ----
const LIVE_SITE = 'https://pawlog-workshop-demo.shangkeytchong.chatgpt.site';
// The local PC dashboard reads the live D1 database through preview.py; photos stay on the live site.
const dbPhotoBase = localDashboard ? LIVE_SITE : '';
const db = {page:null, offset:0, selectedId:'', loading:false, status:'Reading the live database…', error:false};
const dbValue = value => value === null || value === undefined ? 'NULL' : String(value);
function dbFields(row) {
  if (!row || !db.page) return `<p class="fine no-margin">${db.page && !db.page.rows.length ? 'No record selected.' : 'Select a record ID to inspect its values.'}</p>`;
  const fields = db.page.columns.map(column => {
    const value = row[column.name];
    let shown = `<dd${value === null ? ' class="db-null"' : ''}>${escapeHtml(dbValue(value))}</dd>`;
    if (column.name === 'observation' && value !== null) {
      let text = String(value);
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch {}
      shown = `<dd><pre>${escapeHtml(text)}</pre></dd>`;
    }
    return `<dt>${escapeHtml(column.name)}</dt>${shown}`;
  }).join('');
  const photos = [['Cat photo','cat.jpg'],['Waste photo','waste-original.png'],['Detection','detection.jpg']].map(([label, name]) =>
    `<a class="text-link" href="${dbPhotoBase}/visit-image/${encodeURIComponent(row.id)}/${name}" target="_blank" rel="noopener">${label}${icon('arrow')}</a>`).join('');
  return `<p class="fine no-margin">Raw values from history</p><dl class="db-fields">${fields}<dt>Photos in R2</dt><dd class="db-photos">${photos}</dd></dl>`;
}
function database() {
  const page = db.page;
  const rows = page ? page.rows : [];
  const selected = rows.find(row => row.id === db.selectedId) || rows[0];
  if (selected) db.selectedId = selected.id;
  const schema = page ? page.columns.map(column => `<tr><td>${escapeHtml(column.name)}</td><td>${escapeHtml(column.type)}</td><td>${[column.pk?'PRIMARY KEY':'',column.notnull?'NOT NULL':''].filter(Boolean).join(' · ')||'Nullable'}</td></tr>`).join('') : '';
  const body = !page ? `<tr><td colspan="4">${db.error ? 'Could not load records.' : 'Loading…'}</td></tr>` : !rows.length ? `<tr><td colspan="4">No records yet. Completed camera visits will appear here after upload.</td></tr>` :
    rows.map(row => `<tr class="${row.id === db.selectedId ? 'selected' : ''}"><td><button type="button" class="db-record" data-action="db-select" data-id="${escapeHtml(row.id)}" aria-pressed="${row.id === db.selectedId}">${escapeHtml(row.id)}</button></td>${['captured_at','waste_detected','analysis_status'].map(key => `<td>${escapeHtml(dbValue(row[key]))}</td>`).join('')}</tr>`).join('');
  const range = page && rows.length ? `${db.offset + 1}–${db.offset + rows.length} of ${page.total}` : page ? '0 records' : '';
  return `${heading('Database', `Cloudflare D1 · DB · Read only${page ? ' · ' + page.total + (page.total === 1 ? ' record' : ' records') : ''}`, `<button class="button secondary" data-action="db-refresh" ${db.loading ? 'disabled' : ''}>${icon('history')}Refresh records</button>`)}
  <p id="db-status" class="db-status ${db.error ? 'error' : ''}" role="status" aria-live="polite">${escapeHtml(db.status)}</p>
  <details class="panel db-schema"><summary>Table structure <span>history · fields and data types</span></summary><div class="db-scroll"><table class="db-table"><thead><tr><th>Field</th><th>Type</th><th>Constraints</th></tr></thead><tbody>${schema}</tbody></table></div></details>
  <div class="db-layout"><section class="panel db-records" aria-label="Database rows"><div class="db-scroll" tabindex="0" role="region" aria-label="History records table"><table class="db-table"><thead><tr><th scope="col">id</th><th scope="col">captured_at</th><th scope="col">waste_detected</th><th scope="col">analysis_status</th></tr></thead><tbody>${body}</tbody></table></div>
  <div class="db-pagination"><span>${range}</span><div><button class="button secondary" data-action="db-page" data-dir="-1" ${!page || db.offset === 0 || db.loading ? 'disabled' : ''}>Previous</button><button class="button secondary" data-action="db-page" data-dir="1" ${!page || db.offset + page.limit >= page.total || db.loading ? 'disabled' : ''}>Next</button></div></div></section>
  <aside class="panel db-detail" aria-labelledby="db-detail-title"><h2 id="db-detail-title">Record fields</h2>${dbFields(selected)}</aside></div>
  <p class="fine">Live database values. <code>1</code> = waste detected; <code>0</code> = no waste detected. Photos stay in R2 and are linked from each record.</p>`;
}
async function loadDatabase(nextOffset = db.offset) {
  if (db.loading) return;
  db.loading = true; db.error = false; db.status = 'Reading the live database…';
  if (currentRoute().page === 'database') render();
  try {
    const response = await fetch('/api/database/history?offset=' + nextOffset, {cache:'no-store', signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw new Error('Database request failed (' + response.status + ').');
    const page = await response.json();
    db.page = page; db.offset = page.offset;
    // A deletion on the last page can leave this offset outside the result set.
    if (db.offset > 0 && !page.rows.length && page.total > 0) { db.loading = false; return loadDatabase(Math.floor((page.total - 1) / page.limit) * page.limit); }
    db.status = 'Read from D1 · Updated ' + new Date().toLocaleTimeString();
  } catch (error) {
    db.error = true; db.status = error.message + ' Use Refresh records to retry.';
  } finally {
    db.loading = false;
    if (currentRoute().page === 'database') render();
  }
}

// ---- Account profile (saved in this browser; PawLog has no sign-in) ----
const profileKey = 'pawlog.profile';
function loadProfile() {
  try { return {name:'', email:'', phone:'', ...JSON.parse(localStorage.getItem(profileKey) || '{}')}; } catch { return {name:'', email:'', phone:''}; }
}
function updateAccountButton() {
  const profile = loadProfile();
  const avatar = $('.profile-button .owner-avatar');
  const label = $('.profile-button [data-account-name]');
  if (avatar) avatar.textContent = (profile.name.trim()[0] || 'Y').toUpperCase();
  if (label) label.textContent = profile.name.trim() || 'Account';
}
function profile() {
  const me = loadProfile();
  const cats = state.cats.filter(cat => !cat.archived);
  const visits = visionVisits.length;
  const waste = visionVisits.filter(event => event.wasteDetected).length;
  const last = visionVisits.reduce((latest, event) => !latest || event.timestamp > latest.timestamp ? event : latest, null);
  const initial = escapeHtml((me.name.trim()[0] || 'Y').toUpperCase());
  return `${heading('Profile', 'Your PawLog account and household.')}
  <div class="settings-layout profile-layout"><div class="profile-main">
    <section class="panel profile-card"><span class="owner-avatar profile-avatar" aria-hidden="true">${initial}</span><div><h2>${escapeHtml(me.name.trim() || 'Cat parent')}</h2><p class="fine no-margin">${escapeHtml(me.email.trim() || 'No email added')}</p><div class="profile-pills">${pill('Cat parent', 'neutral', 'paw')}${pill(state.cats.length + (state.cats.length === 1 ? ' cat' : ' cats'), 'neutral', 'home')}</div></div></section>
    <form id="profile-form" class="panel"><section class="settings-section"><h2>Personal details</h2><div class="form-stack">
      <label>Display name<input name="name" maxlength="40" value="${escapeHtml(me.name)}" placeholder="e.g. Terence" autocomplete="name"></label>
      <label>Email<input name="email" type="email" maxlength="80" value="${escapeHtml(me.email)}" placeholder="name@example.com" autocomplete="email"></label>
      <label>Phone<input name="phone" type="tel" maxlength="20" value="${escapeHtml(me.phone)}" placeholder="Optional" autocomplete="tel"></label>
    </div></section>
    <div class="action-row"><button class="button" type="submit">Save profile</button><button class="text-link" type="button" data-action="reset-profile">Clear</button></div>
    <p class="fine spaced no-margin">Profile details are saved in this browser only. PawLog has no sign-in or password.</p></form>
  </div>
  <div class="profile-side">
    <article class="panel"><div class="panel-heading"><h2>My household</h2>${arrowLink('My Cats', '#cats')}</div>
      ${cats.length ? `<ul class="profile-cats">${cats.map(cat => `<li><a href="#cat/${encodeURIComponent(cat.id)}"><img src="${escapeHtml(cat.photo || asset('mochi.jpg'))}" alt="" width="40" height="40"><span>${escapeHtml(cat.name)}<small>${escapeHtml(cat.breed || 'Breed not set')}</small></span>${icon('chevron')}</a></li>`).join('')}</ul>` : `<p class="fine no-margin">No cats yet.</p>`}
    </article>
    <article class="panel"><h2>Activity</h2><dl class="status-list">
      <div class="status-row">${icon('history')}<dt>Visits recorded</dt><dd>${visits}</dd></div>
      <div class="status-row">${icon('info')}<dt>Waste detected</dt><dd>${waste}</dd></div>
      <div class="status-row">${icon('clock')}<dt>Last visit</dt><dd>${last ? escapeHtml(last.date + ' ' + last.time) : '—'}</dd></div>
    </dl></article>
    <article class="panel"><h2>Shortcuts</h2><div class="profile-links">${arrowLink('Settings', '#settings')}${arrowLink('Database', '#database')}${arrowLink('Notifications', '#notifications')}</div></article>
  </div></div>`;
}
function currentRoute() {
  const parts=location.hash.slice(1).split('/');
  return {page:names[parts[0]]?parts[0]:'overview',id:parts[1]||'sample-1'};
}
function render(moveFocus=false) {
  const route=currentRoute();
  const views={overview,camera,history,cleaning,cats,notifications,settings,database,profile,detail:()=>detail(route.id),cat:()=>catPage(route.id)};
  $('#main').innerHTML=views[route.page]();
  const count = $('#workspace-cat-count');
  if (count) count.textContent = state.cats.length + (state.cats.length === 1 ? ' cat' : ' cats');
  updateDevice();
  updateAccountButton();
  if (route.page === 'camera' && state.cameraStream) $('#camera-stream').append(state.cameraStream.image);
  document.title=`PawLog · ${names[route.page]}`;
  $('#breadcrumb-page').textContent=names[route.page];
  const navPage=route.page==='detail'?'history':route.page==='cat'?'cats':route.page;
  $$('[data-nav]').forEach(link=>{if(link.dataset.nav===navPage)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');});
  const more=$('#more-button');
  if(['cleaning','notifications','settings','database','profile'].includes(route.page))more.setAttribute('aria-current','page');else more.removeAttribute('aria-current');
  if(route.page==='history')$('#history-filter').elements.cat.value=state.filters.cat;
  if(route.page==='database'&&!db.page&&!db.loading&&!db.error)loadDatabase();
  if(moveFocus){$('#main').focus({preventScroll:true});window.scrollTo({top:0,behavior:'instant'});}
}
function openCatForm(identifier='') {
  const form=$('#cat-form'); form.reset(); $('#cat-error').textContent='';
  const cat=catById(identifier);
  $('#cat-dialog-title').textContent=cat?`Edit ${cat.name}`:'Add a cat';
  form.elements.id.value=identifier;
  if(cat){form.elements.name.value=cat.name;form.elements.age.value=cat.age;form.elements.breed.value=cat.breed;}
  $('#cat-dialog').showModal();
}
document.addEventListener('click',event=>{
  if(event.target.closest('.skip-link')){event.preventDefault();$('#main').focus();return;}
  const close=event.target.closest('.close-dialog');
  if(close){close.closest('dialog').close();return;}
  if (!event.target.closest('.record-menu')) $('.record-menu[open]')?.removeAttribute('open');
  const button=event.target.closest('[data-action]');
  if (button?.dataset.action === 'delete-record') { deleteSelectedRecord(button.dataset.id); return; }
  if(button&&!button.disabled){
    const action=button.dataset.action;
    if (action === 'usb-run' || action === 'usb-stop') { requestMotor(action.slice(4)); return; }
    if (action === 'health-range') {
      healthRange = button.dataset.range;
      try { localStorage.setItem('pawlog.healthRange', healthRange); } catch {}
      render();
      $(`[data-action="health-range"][data-range="${healthRange}"]`)?.focus();
      return;
    }
    if (action === 'overview-cat') { state.overviewCat = button.dataset.id; render(); $(`[data-action="overview-cat"][data-id="${CSS.escape(button.dataset.id)}"]`)?.focus(); return; }
    if(action==='automatic-camera-urls'){
      const form=$('#settings-form');
      for(const name of ['streamOverride']){form.elements[name].value='';form.elements[name].setCustomValidity('');}
      syncCameraFields(form);
    }
    if(action==='choose-cover'){
      const record=visionVisits.find(item=>item.id===button.dataset.id);
      record.coverFrame=Number(button.dataset.frame);record.manualCover=true;render();
      toast('Sample cover changed. Cat identity still needs your confirmation.');
    }
    if(action==='pick-cover'){
      const record=visionVisits.find(item=>item.id===button.dataset.id);
      if(record.selecting)return;
      record.selecting=true;render();
      setTimeout(()=>{record.selecting=false;record.coverFrame=1;record.manualCover=false;if(currentRoute().page==='detail'&&currentRoute().id===record.id)render();toast('Demo: full-body frame suggested. No photos were uploaded or analyzed.');},1100);
    }
    if(action==='account')location.hash='profile';
    if(action==='db-refresh')loadDatabase();
    if(action==='db-page')loadDatabase(Math.max(0,db.offset+Number(button.dataset.dir)*(db.page?.limit||25)));
    if(action==='db-select'){db.selectedId=button.dataset.id;render();$(`[data-action="db-select"][data-id="${CSS.escape(db.selectedId)}"]`)?.focus();}
    if(action==='reset-profile'){try{localStorage.removeItem(profileKey);}catch{}render();toast('Profile cleared.');}
    if(action==='account-info')toast('Account settings are a design preview. No real sign-in or credentials are used.');
    if(action==='add-cat')openCatForm();
    if(action==='archive-cat'||action==='delete-cat')manageCat(button.dataset.id,action==='delete-cat');
    if(action==='edit-cat')openCatForm(button.dataset.id);
    if(action==='cat-history'){state.filters={...defaultFilters(),cat:button.dataset.id};state.selectedRecordId='';location.hash='history';}
    if(action==='reset-filters'){
      state.filters=defaultFilters();
      render();
      $('[data-action="reset-filters"]').focus();
    }
    if(action==='history-category'){
      const {category}=button.dataset;
      state.filters.category=state.filters.category===category ? '' : category;
      refreshHistory(`[data-category="${category}"]`);
    }
    if(action==='history-sort'){
      state.sortAscending=!state.sortAscending;
      refreshHistory('[data-action="history-sort"]');
    }
    if(action==='toggle-stream'){
      if(state.cameraStream){stopCameraStream();render();}
      else startCameraStream();
      $('[data-action="toggle-stream"]').focus({preventScroll:true});
    }
    if(action==='retry'){
      const item=state.events.find(record=>record.id===button.dataset.id);if(!item)return;
      item.status='Analyzing';render();
      clearTimeout(state.analysisTimer);
      state.analysisTimer=setTimeout(()=>{item.status='Review image';if(currentRoute().page==='detail')render();toast('Sample observation displayed. No cloud AI request was made.');},1200);
    }
    if(action==='finish-analysis'){const item=state.events.find(record=>record.id===button.dataset.id);item.status='Review image';render();}
    if(action==='reset-settings'){
      state.settings=defaultSettings();
      state.cameraError='';
      const saved=saveCameraIp(defaultCameraIp, '');
      render();
      toast(saved?'Camera settings reset.':'Settings reset for this tab. Browser storage is unavailable.');
    }
  }
  const historyRow=event.target.closest('[data-history-row]');
  if (historyRow) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    state.selectedRecordId = historyRow.dataset.historyRow;
    if (!event.target.closest('a')) location.hash = $('.history-record', historyRow).hash;
    return;
  }
  if(event.target.closest('#more-button'))$('#more-dialog').showModal();
  if(event.target.closest('#more-dialog a'))$('#more-dialog').close();
});
document.addEventListener('input',event=>{
  if(event.target.closest('#settings-form')&&['cameraIp','streamOverride'].includes(event.target.name)){
    event.target.setCustomValidity('');syncCameraFields(event.target.form);
    const value=event.target.value.trim();
    if(event.target.name==='cameraIp'&&validCameraIp(value)){
      if (state.settings.cameraIp !== value) {
        state.cameraError='';
      }
      state.settings.cameraIp=value;
      saveCameraIp(value);
    }
  }
});
document.addEventListener('change',event=>{
  if (event.target.form?.id === 'visit-assignment' && event.target.name === 'cat') {
    const field = event.target.form.elements.catName;
    field.required = event.target.value === 'new';
    field.closest('label').hidden = !field.required;
    if (field.required) field.focus();
  }
  if(event.target.form?.id==='history-filter' && ['date','cat','observation'].includes(event.target.name)){
    state.filters[event.target.name]=event.target.value;
    refreshHistory();
  }
});
document.addEventListener('submit',async event=>{
  event.preventDefault();
  const form=event.target;
  const formId=form.getAttribute('id');
  if(formId==='history-filter') return;
  if (formId === 'visit-assignment') {
    const record = visionVisits.find(item=>item.id===form.dataset.id);
    if (!record) return;
    let catId = form.elements.cat.value;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      if (catId === 'new') {
        const name = form.elements.catName.value.trim();
        if (!name) { toast('Enter a cat name.'); return; }
        catId = crypto.randomUUID();
        await saveCat({id:catId,name,age:'',breed:'',photo:''});
      }
      await assignVisit(record, catId);
    } catch (error) {
      toast('Assignment could not be saved. ' + error.message);
      return;
    } finally {
      button.disabled = false;
    }
    render();
    $('#visit-assignment select').focus();
    toast('Cat assignment saved.');
    return;
  }
  if(formId==='assign-form'){
    const record=state.events.find(item=>item.id===form.dataset.id);
    record.catId=form.elements.cat.value;render();toast('Sample assignment updated for this tab.');
  }
  if(formId==='profile-form'){
    if(!form.reportValidity())return;
    const next={name:form.elements.name.value.trim(),email:form.elements.email.value.trim(),phone:form.elements.phone.value.trim()};
    try{localStorage.setItem(profileKey,JSON.stringify(next));}catch{toast('Could not save the profile in this browser.');return;}
    render();toast('Profile saved.');return;
  }
  if(formId==='settings-form'){
    if(!validCameraIp(form.elements.cameraIp.value)){
      form.elements.cameraIp.setCustomValidity('Enter a .local name or an IPv4 address.');
      form.elements.cameraIp.reportValidity();return;
    }
    for(const name of ['streamOverride']){
      const field=form.elements[name];
      if(field.value.trim()){
        let valid=false;
        try{const url=new URL(field.value.trim());valid=['http:','https:'].includes(url.protocol)&&!!url.hostname&&!url.username&&!url.password&&url.pathname.replace(/\/+$/,'').toLowerCase()!=='/capture';}catch{}
        if(!valid){$('#settings-form details').open=true;field.setCustomValidity('Enter a live stream URL, such as http://pawlog-cam.local:81/stream.');field.reportValidity();return;}
      }
    }
    state.settings={...state.settings,cameraIp:form.elements.cameraIp.value.trim(),streamOverride:form.elements.streamOverride.value.trim()};
    state.cameraError='';
    const saved=saveCameraIp(state.settings.cameraIp,state.settings.streamOverride);
    toast(saved?'Camera settings saved.':'Settings applied for this tab. Browser storage is unavailable.');
  }
  if(formId==='cat-form'){
    const name=form.elements.name.value.trim();if(!name){$('#cat-error').textContent='Please enter a name.';return;}
    const existing=catById(form.elements.id.value);
    const file=form.elements.photo.files[0];let image=existing?.photo||'';
    if(file){
      if(!['image/jpeg','image/png','image/webp'].includes(file.type)||file.size>5*1024*1024){$('#cat-error').textContent='Choose a JPG, PNG or WebP photo under 5 MB.';return;}
      try {
        image = await new Promise((resolve,reject)=>{
          const reader = new FileReader();
          reader.onload = ()=>resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        const check = new Image();
        check.src = image;
        await check.decode();
      } catch {
        $('#cat-error').textContent='This file could not be opened as a photo.';
        return;
      }
    }
    const cat={id:existing?.id||`cat-${Date.now()}`,name,age:form.elements.age.value === '' ? '' : Number(form.elements.age.value),breed:form.elements.breed.value.trim(),photo:image};
    try {
      await saveCat(cat);
    } catch (error) {
      $('#cat-error').textContent='Could not save the profile. ' + error.message;
      return;
    }
    $('#cat-dialog').close();render();toast('Cat profile saved.');
  }
});
window.addEventListener('hashchange',event=>{
  if (currentRoute().page !== 'camera') stopCameraStream();
  render(true);
  if (currentRoute().page === 'history' && new URL(event.oldURL).hash.startsWith('#detail/')) {
    $('.selected-record .history-record')?.focus({preventScroll:true});
    $('.selected-record')?.scrollIntoView({block:'nearest',behavior:'instant'});
  }
});
window.addEventListener('pagehide',stopCameraStream);
render();

refreshVisionVisits().then(loadCats);
setInterval(refreshVisionVisits,5000);
if (localDashboard) {
  refreshDevice();
  setInterval(refreshDevice,1500);
}
