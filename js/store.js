import { countChanges, mergeTrips } from './merge.js';
import {
  cloudDeleteFile,
  cloudGetFile,
  cloudHistory,
  cloudListDir,
  cloudPutFile,
  clearCloudConfig,
  loadCloudConfig,
  saveCloudConfig,
} from './sync.js';

const DRAFT_PREFIX = 'trip-planner-v2-draft:';
const CLOUD_REC = 'trip-planner-cloud-rec:';
const CLOUD_IDX = 'trip-planner-cloud-idx';
const INDEX_DRAFT_KEY = 'trip-planner-v2-custom-trips';
const MAX_UNDO = 30;

const DAY_COLORS = [
  '#307d74',
  '#c26b40',
  '#7558a5',
  '#b63a63',
  '#4979b8',
  '#2f855a',
  '#b7791f',
  '#319795',
];

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function hashText(text) {
  let h = 5381;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return String(h >>> 0);
}

const WEEK_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function parseIso(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function toIso(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function todayIso() {
  return toIso(new Date());
}

export function isoAddDays(iso, n) {
  const d = parseIso(iso);
  if (!d) return '';
  d.setDate(d.getDate() + n);
  return toIso(d);
}

export function weekdayCN(iso) {
  const d = parseIso(iso);
  return d ? WEEK_CN[d.getDay()] : '';
}

export function isoDiffDays(fromIso, toIsoStr) {
  const a = parseIso(fromIso);
  const b = parseIso(toIsoStr);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

export function isoToLabel(iso) {
  const m = String(iso || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
  return m ? `${m[1]}.${m[2]}` : '';
}

function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export function slugifyTripId(name) {
  const cleaned = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || `trip-${Date.now().toString(36)}`;
}

export function normalizeTrip(raw) {
  const t = clone(raw || {});
  t.schemaVersion = 2;
  t.id = String(t.id || 'trip-' + Date.now().toString(36));
  t.title = String(t.title || '未命名旅行');
  t.kicker = String(t.kicker || 'TRIP PLANNER');
  t.subtitle = String(t.subtitle || '');
  t.city = String(t.city || '');
  t.currency = String(t.currency || 'CNY');
  t.center = Array.isArray(t.center) && t.center.length === 2 ? [Number(t.center[0]) || 37.56, Number(t.center[1]) || 126.97] : [37.56, 126.97];
  t.defaultZoom = Number.isFinite(Number(t.defaultZoom)) ? Number(t.defaultZoom) : 12;
  t.useSeoulRail = Boolean(t.useSeoulRail);
  t.places = t.places && typeof t.places === 'object' ? t.places : {};
  for (const [pid, p] of Object.entries(t.places)) {
    if (!p || typeof p !== 'object') {
      delete t.places[pid];
      continue;
    }
    p.id = pid;
    p.name = String(p.name || '未命名地点');
    p.localName = String(p.localName || '');
    p.lat = Number(p.lat);
    p.lng = Number(p.lng !== undefined ? p.lng : p.lon);
    p.address = String(p.address || '');
    p.category = String(p.category || '景点');
    p.note = String(p.note || '');
    p.approximate = Boolean(p.approximate);
    p.url = String(p.url || '');
    p.hours = String(p.hours || '');
    p.cost = Number.isFinite(Number(p.cost)) ? Number(p.cost) : 0;
  }
  t.wishlist = Array.isArray(t.wishlist) ? t.wishlist.filter((id) => Boolean(t.places[id])) : [];
  t.days = Array.isArray(t.days)
    ? t.days.map((d, idx) => ({
        id: String(d.id || `day-${idx + 1}`),
        date: String(d.date || `Day ${idx + 1}`),
        week: String(d.week || ''),
        isoDate: parseIso(d.isoDate) ? String(d.isoDate) : '',
        short: String(d.short || `第 ${idx + 1} 天`),
        title: String(d.title || `第 ${idx + 1} 天行程`),
        color: String(d.color || DAY_COLORS[idx % DAY_COLORS.length]),
        summary: String(d.summary || ''),
        stops: Array.isArray(d.stops)
          ? d.stops
              .filter((s) => s && t.places[s.placeId])
              .map((s) => ({
                uid: String(s.uid || uid('s')),
                placeId: s.placeId,
                time: String(s.time || '待安排'),
                note: String(s.note || ''),
                optional: Boolean(s.optional),
                booking: ['none', 'todo', 'booked'].includes(s.booking) ? s.booking : 'none',
                cost: Number.isFinite(Number(s.cost)) ? Number(s.cost) : 0,
                transit:
                  s.transit && typeof s.transit === 'object'
                    ? {
                        mode: String(s.transit.mode || ''),
                        duration: String(s.transit.duration || ''),
                        detail: String(s.transit.detail || ''),
                      }
                    : null,
              }))
          : [],
      }))
    : [];
  t.presetLegs = t.presetLegs && typeof t.presetLegs === 'object' ? t.presetLegs : {};
  t.checklist = Array.isArray(t.checklist)
    ? t.checklist.map((c, i) => ({
        id: String(c.id || `c_${i + 1}`),
        text: String(c.text || ''),
        done: Boolean(c.done),
      }))
    : [];
  t.references = Array.isArray(t.references)
    ? t.references.filter((r) => r && r.url).map((r) => ({ label: String(r.label || r.url), url: String(r.url) }))
    : [];
  return t;
}

export function createStore() {
  const state = {
    isLocalServer: false,
    tripsIndex: { defaultTripId: '', trips: [] },
    trip: null,
    publishedSnapshot: null,
    publishedHash: '',
    conflict: false, // 线上发布版已更新，本机旧草稿已备份但未使用
    hasLocalDraft: false,
    activeDay: -1,
    selected: null, // { type: 'stop', dayIndex, stopIndex, uid, placeId } | { type: 'wishlist', placeId }
    saveStatus: 'ready', // 'local-synced' | 'saving' | 'browser-draft' | 'error'
    saveMessage: '',
    undoStack: [],
    redoStack: [],
    pauseRemote: false, // UI 打开弹窗编辑时暂停应用云端变更
    cloud: {
      enabled: false,
      cfg: null,
      active: false, // 当前行程是否由云端托管
      emptyCloud: false,
      status: 'off', // synced | pending | syncing | offline | error
      baseSha: '',
      baseSnapshot: null,
      dirty: false,
      pushing: false,
      again: false,
      saveScheduled: false,
      lastRemoteCount: 0,
      lastConflicts: 0,
      cache: {},
    },
  };

  const listeners = new Set();
  let saveTimer = null;

  function emit(reason = 'change') {
    for (const fn of listeners) fn(state, reason);
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function readLocalCustomTrips() {
    try {
      const raw = localStorage.getItem(INDEX_DRAFT_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeLocalCustomTrips(list) {
    try {
      localStorage.setItem(INDEX_DRAFT_KEY, JSON.stringify(list));
    } catch {
      // ignore quota errors
    }
  }

  async function detectLocalServer() {
    try {
      const res = await fetch('./api/health', { cache: 'no-store' });
      if (!res.ok) return false;
      const data = await res.json();
      return Boolean(data && data.ok && data.writable);
    } catch {
      return false;
    }
  }

  async function loadIndex() {
    state.isLocalServer = await detectLocalServer();
    const res = await fetch('./data/index.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`无法加载行程目录 (HTTP ${res.status})`);
    const idx = await res.json();
    const trips = Array.isArray(idx.trips) ? [...idx.trips] : [];

    if (!state.isLocalServer) {
      const custom = readLocalCustomTrips();
      for (const c of custom) {
        if (c && c.id && !trips.some((x) => x.id === c.id)) trips.push(c);
      }
    }

    state.tripsIndex = {
      defaultTripId: idx.defaultTripId || (trips[0] && trips[0].id) || '',
      trips,
    };

    if (state.cloud.enabled) {
      const cloudIdx = await loadCloudIndex(state.tripsIndex.defaultTripId);
      if (cloudIdx) state.tripsIndex = cloudIdx;
    }
    return state.tripsIndex;
  }

  async function loadTrip(tripId) {
    const id = tripId || state.tripsIndex.defaultTripId || (state.tripsIndex.trips[0] && state.tripsIndex.trips[0].id);

    state.cloud.active = false;
    if (state.cloud.enabled && !state.cloud.emptyCloud) {
      if (await loadTripCloud(id)) return state.trip;
    }
    const meta = state.tripsIndex.trips.find((t) => t.id === id);

    let published = null;
    let publishedHash = '';
    if (meta && meta.file) {
      try {
        const res = await fetch(`./${meta.file}`, { cache: 'no-store' });
        if (res.ok) {
          const text = await res.text();
          publishedHash = hashText(text);
          published = normalizeTrip(JSON.parse(text));
        }
      } catch {
        // fallback to localStorage if offline/custom
      }
    }

    let loaded = published ? clone(published) : null;
    let usedDraft = false;
    let conflict = false;

    if (!state.isLocalServer) {
      try {
        const draftRaw = localStorage.getItem(DRAFT_PREFIX + id);
        if (draftRaw) {
          const parsed = JSON.parse(draftRaw);
          // 新格式：{ base, trip }；旧格式：直接是行程对象
          const draftTrip = parsed && parsed.trip ? parsed.trip : parsed;
          const base = parsed && parsed.trip ? parsed.base : '';
          if (published && base && publishedHash && base !== publishedHash) {
            // 线上发布版在草稿之后又更新过：使用新版，并把旧草稿备份，由用户选择是否恢复
            localStorage.setItem(DRAFT_PREFIX + id + ':backup', draftRaw);
            localStorage.removeItem(DRAFT_PREFIX + id);
            conflict = true;
          } else {
            loaded = normalizeTrip(draftTrip);
            usedDraft = true;
          }
        } else if (localStorage.getItem(DRAFT_PREFIX + id + ':backup')) {
          conflict = true;
        }
      } catch {
        // ignore invalid draft
      }
    }

    if (!loaded) {
      throw new Error(`找不到行程数据：${id}`);
    }

    state.publishedSnapshot = published;
    state.publishedHash = publishedHash;
    state.conflict = conflict;
    state.trip = loaded;
    state.hasLocalDraft = usedDraft;
    state.activeDay = -1;
    state.selected = null;
    state.undoStack = [];
    state.redoStack = [];
    state.saveStatus = state.isLocalServer ? 'local-synced' : usedDraft ? 'browser-draft' : 'ready';
    state.saveMessage = state.isLocalServer
      ? '本地文件已同步 (data/trips)'
      : usedDraft
      ? '已加载此浏览器草稿'
      : conflict
      ? '线上已有新版，已使用新版（旧草稿已备份）'
      : '已加载线上发布版';
    emit('trip-loaded');
    return state.trip;
  }

  async function persistNow() {
    if (!state.trip) return;
    if (state.cloud.enabled && state.cloud.active) {
      await cloudPush();
      return;
    }
    const snap = clone(state.trip);
    if (state.isLocalServer) {
      state.saveStatus = 'saving';
      state.saveMessage = '正在写入本地 JSON…';
      emit('save-status');
      try {
        const res = await fetch(`./api/trips/${encodeURIComponent(snap.id)}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'X-Trip-Planner': '1',
          },
          body: JSON.stringify(snap),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        syncIndexEntry(snap, data.updatedAt);
        state.publishedSnapshot = clone(snap);
        state.saveStatus = 'local-synced';
        state.saveMessage = `已自动保存至 data/trips/${snap.id}.json`;
      } catch (err) {
        state.saveStatus = 'error';
        state.saveMessage = `本地保存失败：${err.message}`;
      }
      emit('save-status');
    } else {
      try {
        localStorage.setItem(
          DRAFT_PREFIX + snap.id,
          JSON.stringify({ base: state.publishedHash || '', trip: snap })
        );
        state.hasLocalDraft = true;
        state.saveStatus = 'browser-draft';
        state.saveMessage = '已暂存到此浏览器（线上发布需导出 JSON 替换）';
        syncIndexEntry(snap, new Date().toISOString());
      } catch {
        state.saveStatus = 'error';
        state.saveMessage = '浏览器存储不可用，请点击导出 JSON 备份';
      }
      emit('save-status');
    }
  }

  function syncIndexEntry(tripObj, updatedAt) {
    const entry = {
      id: tripObj.id,
      title: tripObj.title,
      subtitle: tripObj.subtitle,
      file: `data/trips/${tripObj.id}.json`,
      updatedAt: updatedAt || new Date().toISOString(),
    };
    const list = state.tripsIndex.trips;
    const i = list.findIndex((t) => t.id === tripObj.id);
    if (i >= 0) list[i] = { ...list[i], ...entry };
    else list.push(entry);

    if (!state.isLocalServer && !state.cloud.enabled) {
      const custom = readLocalCustomTrips().filter((c) => c.id !== tripObj.id);
      if (!state.publishedSnapshot) {
        custom.push({ ...entry, file: '' });
      }
      writeLocalCustomTrips(custom);
    }
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    const cloudOn = state.cloud.enabled && state.cloud.active;
    state.cloud.saveScheduled = cloudOn;
    saveTimer = setTimeout(() => {
      state.cloud.saveScheduled = false;
      persistNow();
    }, cloudOn ? 2500 : state.isLocalServer ? 320 : 120);
  }

  function markDirty() {
    if (state.cloud.enabled && state.cloud.active) {
      state.cloud.dirty = true;
      writeCloudRec();
      setCloudStatus('pending', '有修改待同步到云端');
    }
  }

  /* ================= 云同步（GitHub 私有仓库） ================= */
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const tripPath = (id) => `trips/${id}.json`;
  const nick = () => (state.cloud.cfg && state.cloud.cfg.nickname) || '我的设备';

  function readCloudRec(id) {
    try {
      const o = JSON.parse(localStorage.getItem(CLOUD_REC + id) || 'null');
      return o && o.trip ? o : null;
    } catch {
      return null;
    }
  }

  function writeCloudRec() {
    if (!state.trip) return;
    try {
      localStorage.setItem(
        CLOUD_REC + state.trip.id,
        JSON.stringify({
          baseSha: state.cloud.baseSha,
          baseSnapshot: state.cloud.baseSnapshot,
          trip: state.trip,
          dirty: state.cloud.dirty,
        })
      );
    } catch {
      // 存储已满时忽略，仍然会尝试同步到云端
    }
  }

  function setCloudStatus(status, msg) {
    state.cloud.status = status;
    state.saveStatus = `cloud-${status}`;
    state.saveMessage = msg || '';
    emit('save-status');
  }

  async function loadCloudIndex(preferredId) {
    const cfg = state.cloud.cfg;
    try {
      const names = (await cloudListDir(cfg, 'trips')).filter((n) => /\.json$/.test(n));
      const trips = [];
      await Promise.all(
        names.map(async (n) => {
          const id = n.replace(/\.json$/, '');
          const f = await cloudGetFile(cfg, tripPath(id));
          if (f) {
            const t = normalizeTrip(f.json);
            state.cloud.cache[id] = { sha: f.sha, trip: t };
            trips.push({ id, title: t.title, subtitle: t.subtitle, file: '', updatedAt: '' });
          }
        })
      );
      trips.sort((a, b) => (a.id < b.id ? -1 : 1));
      try {
        localStorage.setItem(CLOUD_IDX, JSON.stringify(trips));
      } catch {
        // ignore
      }
      if (!trips.length) {
        state.cloud.emptyCloud = true;
        setCloudStatus('error', '云端还没有行程，请在「云同步设置」里上传当前行程');
        return null;
      }
      state.cloud.emptyCloud = false;
      return {
        defaultTripId: trips.some((t) => t.id === preferredId) ? preferredId : trips[0].id,
        trips,
      };
    } catch (err) {
      if (err.kind === 'network') {
        let cached = [];
        try {
          cached = JSON.parse(localStorage.getItem(CLOUD_IDX) || '[]');
        } catch {
          cached = [];
        }
        setCloudStatus('offline', '离线：使用本机缓存的云端行程');
        if (cached.length) {
          return {
            defaultTripId: cached.some((t) => t.id === preferredId) ? preferredId : cached[0].id,
            trips: cached,
          };
        }
        return null;
      }
      setCloudStatus('error', err.message);
      return null;
    }
  }

  function finishLoad(statusKey, msg) {
    state.activeDay = -1;
    state.selected = null;
    state.undoStack = [];
    state.redoStack = [];
    state.publishedSnapshot = null;
    state.conflict = false;
    state.hasLocalDraft = false;
    state.saveStatus = `cloud-${statusKey}`;
    state.cloud.status = statusKey;
    state.saveMessage = msg;
    emit('trip-loaded');
  }

  async function loadTripCloud(id) {
    const c = state.cloud;
    const cfg = c.cfg;
    const rec = readCloudRec(id);
    let remote = null;
    try {
      remote = await cloudGetFile(cfg, tripPath(id));
    } catch (err) {
      if (err.kind === 'network') {
        const fallback = rec ? rec.trip : c.cache[id] && c.cache[id].trip;
        if (!fallback) return false;
        state.trip = normalizeTrip(fallback);
        c.baseSha = rec ? rec.baseSha : c.cache[id].sha;
        c.baseSnapshot = rec ? rec.baseSnapshot : clone(state.trip);
        c.dirty = rec ? Boolean(rec.dirty) : false;
        c.active = true;
        finishLoad('offline', '离线：已加载本机缓存，联网后自动同步');
        return true;
      }
      setCloudStatus('error', err.message);
      return false;
    }
    if (!remote) return false;

    const remoteTrip = normalizeTrip(remote.json);
    c.baseSha = remote.sha;
    c.baseSnapshot = clone(remoteTrip);
    c.active = true;
    if (rec && rec.dirty && rec.baseSnapshot) {
      const res = mergeTrips(normalizeTrip(rec.baseSnapshot), normalizeTrip(rec.trip), remoteTrip);
      state.trip = normalizeTrip(res.merged);
      c.dirty = !same(state.trip, remoteTrip);
    } else {
      state.trip = clone(remoteTrip);
      c.dirty = false;
    }
    writeCloudRec();
    finishLoad(c.dirty ? 'pending' : 'synced', c.dirty ? '有修改待同步到云端' : '已从云端加载最新行程');
    if (c.dirty) scheduleSave();
    startPolling();
    return true;
  }

  function applyRemoteMerge(remote) {
    const c = state.cloud;
    const remoteTrip = normalizeTrip(remote.json);
    const base = c.baseSnapshot
      ? normalizeTrip(c.baseSnapshot)
      : normalizeTrip({ id: remoteTrip.id, places: {}, days: [] });
    const before = clone(state.trip);
    const res = mergeTrips(base, state.trip, remoteTrip);
    state.trip = normalizeTrip(res.merged);
    c.baseSha = remote.sha;
    c.baseSnapshot = clone(remoteTrip);
    c.dirty = !same(state.trip, remoteTrip);
    c.lastRemoteCount = countChanges(before, state.trip);
    c.lastConflicts = res.stats.conflicts;
    if (state.activeDay >= state.trip.days.length) state.activeDay = state.trip.days.length - 1;
    state.selected = null;
    state.undoStack = [];
    state.redoStack = [];
    writeCloudRec();
    emit('remote-merged');
  }

  async function cloudPush() {
    const c = state.cloud;
    if (!c.active || !state.trip) return;
    if (c.pushing) {
      c.again = true;
      return;
    }
    c.pushing = true;
    clearTimeout(saveTimer);
    c.saveScheduled = false;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const snap = clone(state.trip);
        setCloudStatus('syncing', '正在同步到云端…');
        try {
          const sha = await cloudPutFile(
            c.cfg,
            tripPath(snap.id),
            snap,
            c.baseSha || undefined,
            `${nick()}: 更新「${snap.title}」`
          );
          c.baseSha = sha;
          c.baseSnapshot = snap;
          c.dirty = !same(state.trip, snap);
          writeCloudRec();
          syncIndexEntry(snap, new Date().toISOString());
          setCloudStatus(c.dirty ? 'pending' : 'synced', c.dirty ? '有新的修改待同步' : '已同步到云端');
          if (c.dirty) scheduleSave();
          return;
        } catch (err) {
          if (err.kind === 'conflict') {
            const remote = await cloudGetFile(c.cfg, tripPath(snap.id));
            if (!remote) {
              c.baseSha = '';
              continue;
            }
            applyRemoteMerge(remote);
            continue;
          }
          throw err;
        }
      }
      setCloudStatus('error', '多次合并后仍冲突，请稍后重试');
    } catch (err) {
      if (err.kind === 'network') {
        c.dirty = true;
        writeCloudRec();
        setCloudStatus('offline', '离线，联网后自动同步');
      } else {
        c.dirty = true;
        writeCloudRec();
        setCloudStatus('error', err.message);
      }
    } finally {
      c.pushing = false;
      if (c.again) {
        c.again = false;
        scheduleSave();
      }
    }
  }

  async function cloudPoll(force) {
    const c = state.cloud;
    if (!c.enabled || !c.active || c.pushing || !state.trip) return;
    if (typeof document !== 'undefined' && document.hidden && !force) return;
    if (c.dirty) {
      if (!c.saveScheduled) await cloudPush();
      return;
    }
    if (state.pauseRemote) return;
    try {
      const remote = await cloudGetFile(c.cfg, tripPath(state.trip.id));
      if (!remote) return;
      if (remote.sha !== c.baseSha) {
        applyRemoteMerge(remote);
        setCloudStatus('synced', '已同步云端的最新修改');
      } else if (c.status !== 'synced') {
        setCloudStatus('synced', '已同步到云端');
      }
    } catch (err) {
      if (err.kind === 'network') setCloudStatus('offline', '离线，联网后自动同步');
      else setCloudStatus('error', err.message);
    }
  }

  let pollingStarted = false;
  function startPolling() {
    if (pollingStarted || typeof window === 'undefined') return;
    pollingStarted = true;
    setInterval(() => cloudPoll(false), 20000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) cloudPoll(true);
    });
    window.addEventListener('online', () => cloudPoll(true));
  }

  function pickNextTripId(preferredId) {
    const trips = state.tripsIndex.trips || [];
    if (preferredId && trips.some((t) => t.id === preferredId)) return preferredId;
    return state.tripsIndex.defaultTripId || (trips[0] && trips[0].id) || undefined;
  }

  async function enableCloud(cfg) {
    saveCloudConfig(cfg);
    state.cloud.cfg = loadCloudConfig();
    state.cloud.enabled = Boolean(state.cloud.cfg);
    state.cloud.emptyCloud = false;
    state.cloud.cache = {};
    const currentId = state.trip ? state.trip.id : '';
    await loadIndex();
    await loadTrip(pickNextTripId(currentId));
  }

  async function disableCloud() {
    clearCloudConfig();
    state.cloud.cfg = null;
    state.cloud.enabled = false;
    state.cloud.active = false;
    state.cloud.status = 'off';
    const currentId = state.trip ? state.trip.id : '';
    await loadIndex();
    await loadTrip(pickNextTripId(currentId));
  }

  async function uploadTripToCloud(force) {
    const c = state.cloud;
    if (!c.enabled) throw new Error('请先启用云同步');
    const snap = clone(state.trip);
    const path = tripPath(snap.id);
    const exist = await cloudGetFile(c.cfg, path);
    if (exist && !force) {
      const err = new Error('云端已存在同名行程「' + normalizeTrip(exist.json).title + '」');
      err.kind = 'exists';
      throw err;
    }
    const sha = await cloudPutFile(c.cfg, path, snap, exist ? exist.sha : undefined, `${nick()}: 上传「${snap.title}」`);
    c.active = true;
    c.emptyCloud = false;
    c.baseSha = sha;
    c.baseSnapshot = snap;
    c.dirty = false;
    writeCloudRec();
    syncIndexEntry(snap, new Date().toISOString());
    setCloudStatus('synced', '已上传到云端');
    startPolling();
  }

  async function listCloudHistory() {
    return cloudHistory(state.cloud.cfg, tripPath(state.trip.id), 15);
  }

  async function restoreCloudVersion(commitSha) {
    const f = await cloudGetFile(state.cloud.cfg, tripPath(state.trip.id), commitSha);
    if (!f) throw new Error('找不到该历史版本');
    const restored = normalizeTrip(f.json);
    commit((t) => {
      const keepId = t.id;
      Object.keys(t).forEach((k) => delete t[k]);
      Object.assign(t, restored, { id: keepId });
    }, 'restore-version');
  }

  (function initCloud() {
    state.cloud.cfg = loadCloudConfig();
    state.cloud.enabled = Boolean(state.cloud.cfg);
  })();

  function commit(mutator, reason = 'edit') {
    if (!state.trip) return;
    state.undoStack.push(clone(state.trip));
    if (state.undoStack.length > MAX_UNDO) state.undoStack.shift();
    state.redoStack = [];
    mutator(state.trip);
    markDirty();
    if (state.activeDay >= state.trip.days.length) {
      state.activeDay = state.trip.days.length - 1;
    }
    emit(reason);
    scheduleSave();
  }

  function undo() {
    if (!state.undoStack.length) return false;
    state.redoStack.push(clone(state.trip));
    state.trip = state.undoStack.pop();
    if (state.activeDay >= state.trip.days.length) state.activeDay = -1;
    state.selected = null;
    markDirty();
    emit('undo');
    scheduleSave();
    return true;
  }

  function redo() {
    if (!state.redoStack.length) return false;
    state.undoStack.push(clone(state.trip));
    state.trip = state.redoStack.pop();
    if (state.activeDay >= state.trip.days.length) state.activeDay = -1;
    state.selected = null;
    markDirty();
    emit('redo');
    scheduleSave();
    return true;
  }

  function setActiveDay(dayIndex) {
    state.activeDay = dayIndex;
    state.selected = null;
    emit('day-changed');
  }

  function setSelected(sel) {
    state.selected = sel;
    emit('selection-changed');
  }

  async function createNewTrip({ title, subtitle, city, currency, center, daysCount, startDate }) {
    let baseId = slugifyTripId(city || title);
    let id = baseId;
    let n = 2;
    while (state.tripsIndex.trips.some((t) => t.id === id)) {
      id = `${baseId}-${n++}`;
    }
    const count = Math.max(1, Math.min(30, Number(daysCount) || 3));
    const days = Array.from({ length: count }, (_, i) => {
      const iso = parseIso(startDate) ? isoAddDays(startDate, i) : '';
      return {
        id: `day-${i + 1}`,
        date: iso ? isoToLabel(iso) : `Day ${i + 1}`,
        week: iso ? weekdayCN(iso) : '',
        isoDate: iso,
        short: `第 ${i + 1} 天`,
        title: `第 ${i + 1} 天行程`,
        color: DAY_COLORS[i % DAY_COLORS.length],
        summary: '点击「+ 添加地点」或从候选池拖入想去的地点',
        stops: [],
      };
    });
    const newTrip = normalizeTrip({
      id,
      title: title || '我的新旅行计划',
      kicker: 'CUSTOM TRIP',
      subtitle: subtitle || `${count} 天行程 · ${city || '自定义目的地'}`,
      city: city || '',
      currency: currency || 'CNY',
      center: center || [35.6812, 139.7671],
      defaultZoom: 12,
      useSeoulRail: false,
      places: {},
      wishlist: [],
      days,
      presetLegs: {},
      checklist: [
        { id: uid('c'), text: '确认护照/签证、机票与酒店预订', done: false },
      ],
      references: [],
    });

    if (state.cloud.enabled) {
      state.cloud.active = true;
      state.cloud.baseSha = '';
      state.cloud.baseSnapshot = null;
      state.cloud.dirty = true;
    }
    state.publishedSnapshot = null;
    state.trip = newTrip;
    state.activeDay = 0;
    state.selected = null;
    state.undoStack = [];
    state.redoStack = [];
    syncIndexEntry(newTrip, new Date().toISOString());
    await persistNow();
    emit('trip-loaded');
    return newTrip;
  }

  async function deleteCurrentTrip() {
    if (!state.trip || state.tripsIndex.trips.length <= 1) {
      throw new Error('至少需要保留一个行程');
    }
    const id = state.trip.id;
    if (state.cloud.enabled && state.cloud.active) {
      const f = await cloudGetFile(state.cloud.cfg, tripPath(id));
      if (f) {
        await cloudDeleteFile(state.cloud.cfg, tripPath(id), f.sha, `${nick()}: 删除「${state.trip.title}」`);
      }
      try {
        localStorage.removeItem(CLOUD_REC + id);
      } catch {
        // ignore
      }
      state.cloud.active = false;
    } else if (state.isLocalServer) {
      const res = await fetch(`./api/trips/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'X-Trip-Planner': '1' },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
    } else {
      try {
        localStorage.removeItem(DRAFT_PREFIX + id);
        localStorage.removeItem(DRAFT_PREFIX + id + ':backup');
        writeLocalCustomTrips(readLocalCustomTrips().filter((c) => c.id !== id));
      } catch {
        // ignore
      }
    }
    state.tripsIndex.trips = state.tripsIndex.trips.filter((t) => t.id !== id);
    if (state.tripsIndex.defaultTripId === id) {
      state.tripsIndex.defaultTripId = state.tripsIndex.trips[0].id;
    }
    await loadTrip(state.tripsIndex.defaultTripId);
  }

  function resetToPublished() {
    if (!state.publishedSnapshot) return false;
    try {
      localStorage.removeItem(DRAFT_PREFIX + state.trip.id);
      localStorage.removeItem(DRAFT_PREFIX + state.trip.id + ':backup');
    } catch {
      // ignore
    }
    state.conflict = false;
    state.trip = clone(state.publishedSnapshot);
    state.hasLocalDraft = false;
    state.activeDay = -1;
    state.selected = null;
    state.undoStack = [];
    state.redoStack = [];
    state.saveStatus = 'ready';
    state.saveMessage = '已恢复为发布版内容';
    emit('trip-loaded');
    return true;
  }

  function restoreConflictDraft() {
    try {
      const raw = localStorage.getItem(DRAFT_PREFIX + state.trip.id + ':backup');
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      const draftTrip = normalizeTrip(parsed && parsed.trip ? parsed.trip : parsed);
      localStorage.removeItem(DRAFT_PREFIX + state.trip.id + ':backup');
      state.trip = draftTrip;
      state.conflict = false;
      state.hasLocalDraft = true;
      state.activeDay = -1;
      state.selected = null;
      state.undoStack = [];
      state.redoStack = [];
      emit('trip-loaded');
      persistNow();
      return true;
    } catch {
      return false;
    }
  }

  function dismissConflict() {
    try {
      localStorage.removeItem(DRAFT_PREFIX + state.trip.id + ':backup');
    } catch {
      // ignore
    }
    state.conflict = false;
    emit('conflict-changed');
  }

  function importTripJson(rawText) {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.days) || !parsed.places) {
      throw new Error('JSON 缺少 days 或 places 字段');
    }
    const imported = normalizeTrip(parsed);
    // Keep current trip id when replacing, or switch if it matches another
    commit((trip) => {
      const keepId = trip.id;
      Object.assign(trip, imported, { id: keepId });
    }, 'import-json');
  }

  function exportTripJson() {
    const json = JSON.stringify(state.trip, null, 2);
    downloadFile(`${state.trip.id || 'trip'}.json`, json, 'application/json;charset=utf-8');
  }

  async function exportPortableHtml() {
    let cssText = '';
    try {
      const res = await fetch('./css/app.css', { cache: 'no-store' });
      if (res.ok) cssText = await res.text();
    } catch {
      // fallback minimal styles
    }
    const tripData = JSON.stringify(state.trip).replace(/</g, '\\u003c');
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(state.trip.title)} · 行程分享</title>
<style>
${cssText}
.share-banner{padding:10px 18px;background:#eef5eb;border-bottom:1px solid #d5e2d5;font-size:12px;color:#215f54;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
</style>
</head>
<body>
<div class="share-banner"><span><b>只读分享版</b> · ${escapeHtml(state.trip.title)}（轻量单页 HTML，需联网加载在线地图）</span><span>共 ${state.trip.days.length} 天</span></div>
<div id="shareApp"></div>
<script>
const TRIP = ${tripData};
const esc = s => String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let root = document.getElementById('shareApp');
root.innerHTML = '<header class="topbar"><div class="brand"><small>'+esc(TRIP.kicker)+'</small><h1>'+esc(TRIP.title)+'</h1><p>'+esc(TRIP.subtitle)+'</p></div></header><div style="max-width:780px;margin:0 auto;padding:16px">' +
TRIP.days.map(d => '<section style="background:#fff;border:1px solid #e4e7df;border-radius:12px;padding:16px;margin-bottom:16px"><div style="display:flex;align-items:center;gap:8px;margin-bottom:8px"><span style="width:10px;height:10px;border-radius:50%;background:'+esc(d.color)+'"></span><b>'+esc(d.date)+' '+esc(d.week)+' · '+esc(d.title)+'</b></div><p style="color:#677975;font-size:12px;margin:0 0 12px">'+esc(d.summary)+'</p>' +
d.stops.map((s,i)=>{const p=TRIP.places[s.placeId]||{};return '<div style="padding:10px 0;border-top:1px solid #eef0eb"><div style="font-size:11px;color:#6c827a">'+(s.optional?'[备选] ':'#'+(i+1)+' ')+esc(s.time)+' · '+esc(p.category)+'</div><div style="font-weight:700;margin:2px 0">'+esc(p.name)+(p.localName?' <small style="font-weight:400;color:#677975">'+esc(p.localName)+'</small>':'')+'</div><div style="font-size:12px;color:#536d61">'+esc(s.note||p.note)+'</div><div style="font-size:11px;margin-top:4px"><a target="_blank" href="https://maps.google.com/?q='+p.lat+','+p.lng+'">Google 地图 ↗</a> · <a target="_blank" href="https://map.naver.com/p/search/'+encodeURIComponent((p.localName||p.name)+' '+(p.address||''))+'">Naver ↗</a></div></div>'}).join('') +
'</section>').join('') + '</div>';
</script>
</body>
</html>`;
    downloadFile(`${state.trip.id || 'trip'}-分享版.html`, html, 'text/html;charset=utf-8');
  }

  return {
    state,
    subscribe,
    loadIndex,
    loadTrip,
    commit,
    undo,
    redo,
    setActiveDay,
    setSelected,
    createNewTrip,
    deleteCurrentTrip,
    resetToPublished,
    restoreConflictDraft,
    dismissConflict,
    importTripJson,
    exportTripJson,
    exportPortableHtml,
    persistNow,
    enableCloud,
    disableCloud,
    uploadTripToCloud,
    listCloudHistory,
    restoreCloudVersion,
    cloudSyncNow: () => cloudPoll(true),
    nextDayColor: (idx) => DAY_COLORS[idx % DAY_COLORS.length],
    uid,
  };
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
