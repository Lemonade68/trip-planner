const SEARCH_CACHE = new Map();
let activeController = null;

function photonUrl(q, { lat, lng, bbox } = {}) {
  const u = new URL('https://photon.komoot.io/api/');
  u.searchParams.set('q', q);
  u.searchParams.set('limit', '8');
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    u.searchParams.set('lat', lat.toFixed(5));
    u.searchParams.set('lon', lng.toFixed(5));
  }
  if (bbox) {
    u.searchParams.set('bbox', bbox);
  }
  return u.href;
}

function nominatimUrl(q, { lat, lng, bbox } = {}) {
  const u = new URL('https://nominatim.openstreetmap.org/search');
  u.searchParams.set('q', q);
  u.searchParams.set('format', 'jsonv2');
  u.searchParams.set('limit', '8');
  u.searchParams.set('accept-language', 'zh-CN,ko,en');
  if (bbox) {
    const parts = bbox.split(',');
    if (parts.length === 4) {
      u.searchParams.set('viewbox', `${parts[0]},${parts[3]},${parts[2]},${parts[1]}`);
    }
  } else if (Number.isFinite(lat) && Number.isFinite(lng)) {
    u.searchParams.set(
      'viewbox',
      `${(lng - 0.35).toFixed(4)},${(lat + 0.25).toFixed(4)},${(lng + 0.35).toFixed(4)},${(lat - 0.25).toFixed(4)}`
    );
  }
  return u.href;
}

export function parsePhoton(data, q = '') {
  return ((data && data.features) || [])
    .filter((f) => f.geometry && f.geometry.type === 'Point' && Array.isArray(f.geometry.coordinates))
    .map((f) => {
      const p = f.properties || {};
      const [lng, lat] = f.geometry.coordinates;
      const name =
        p.name ||
        [p.street, p.housenumber].filter(Boolean).join(' ') ||
        p.locality ||
        q ||
        '搜索结果';
      const address = [p.housenumber, p.street, p.locality, p.district, p.city, p.country]
        .filter(Boolean)
        .join(', ');
      return {
        name,
        address,
        lat: Number(lat),
        lng: Number(lng),
        source: 'Photon / OpenStreetMap',
      };
    })
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
}

function parseNominatim(list, q = '') {
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => {
      const addr = x.display_name || '';
      return {
        name: x.name || (addr ? addr.split(',')[0] : '') || q || '搜索结果',
        address: addr,
        lat: Number(x.lat),
        lng: Number(x.lon !== undefined ? x.lon : x.lng),
        source: 'Nominatim / OpenStreetMap',
      };
    })
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
}

function stripFloorNoise(text) {
  return String(text || '')
    .replace(/지하\s*\d*\s*층/gi, ' ')
    .replace(/\d+\s*층/gi, ' ')
    .replace(/\d+\s*호/gi, ' ')
    .replace(/\bB\d+F?\b/gi, ' ')
    .replace(/\b\d+\s*(?:F|st|nd|rd|th)\s*(?:floor)?\b/gi, ' ')
    .replace(/地下\s*\d*\s*层/gi, ' ')
    .replace(/\d+\s*[楼层]/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[,，\s]+|[,，\s]+$/g, '')
    .trim();
}

function isInSeoulArea(mapCenter) {
  if (!Array.isArray(mapCenter) || mapCenter.length < 2) return false;
  const lat = Number(mapCenter[0]);
  const lng = Number(mapCenter[1]);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= 37.4 && lat <= 37.72 && lng >= 126.7 && lng <= 127.2;
}

export function analyzeSearchQuery(rawQuery, mapCenter = null) {
  const raw = String(rawQuery || '').trim();
  if (!raw) return { storeName: '', rawAddress: '', candidates: [] };

  const inSeoul = isInSeoulArea(mapCenter);
  const cityPrefixRe = /(서울|부산|인천|대구|대전|광주|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주)/;
  const roadNumRe = /([가-힣A-Za-z0-9]+(?:대로|로|길)\s*\d+(?:-\d+)?)/;
  const roadOnlyRe = /([가-힣A-Za-z0-9]+(?:대로|로|길))/;

  const bracketMatch = raw.match(/^(.*?)\s*[（(]([^()（）]+)[）)]\s*$/);
  const storeName = bracketMatch ? bracketMatch[1].trim() : '';
  const bracketText = bracketMatch ? bracketMatch[2].trim() : '';
  const rawAddress = bracketText || '';

  const targetForAddr = bracketText || raw;
  const cleanedTarget = stripFloorNoise(targetForAddr);
  const hasFloorNoise = cleanedTarget !== targetForAddr;
  const roadNumMatch = cleanedTarget.match(roadNumRe);
  const roadOnlyMatch = cleanedTarget.match(roadOnlyRe);
  const roadWithNum = roadNumMatch ? roadNumMatch[1].replace(/\s+/g, ' ').trim() : '';
  const roadOnly = roadOnlyMatch ? roadOnlyMatch[1].trim() : '';

  const candidates = [];
  const seen = new Set();
  const pushCand = (q, kind, opts = {}) => {
    const cleanQ = String(q || '').trim();
    if (!cleanQ) return;
    const k = cleanQ.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    candidates.push({
      q: cleanQ,
      kind,
      labelName: opts.labelName !== undefined ? opts.labelName : storeName,
      rawAddress: opts.rawAddress !== undefined ? opts.rawAddress : rawAddress,
      approximate: Boolean(opts.approximate),
    });
  };

  if (bracketText || hasFloorNoise || roadWithNum) {
    if (roadWithNum) {
      const hasCity = cityPrefixRe.test(cleanedTarget);
      if (hasCity) {
        pushCand(cleanedTarget, 'address');
      } else if (inSeoul) {
        pushCand(`서울 ${roadWithNum}`, 'address');
      }
      pushCand(roadWithNum, 'address');
    }
    if (cleanedTarget && cleanedTarget !== roadWithNum) {
      if (/[가-힣]/.test(cleanedTarget) && !cityPrefixRe.test(cleanedTarget) && inSeoul) {
        pushCand(`서울 ${cleanedTarget}`, 'address');
      }
      pushCand(cleanedTarget, 'address');
    }
    if (storeName) {
      pushCand(storeName, 'name', { labelName: storeName, rawAddress });
    }
    if (!bracketText && !hasFloorNoise) {
      pushCand(raw, 'raw', { labelName: '', rawAddress: '' });
    }
    if (roadOnly && roadOnly !== roadWithNum) {
      pushCand(inSeoul && !cityPrefixRe.test(roadOnly) ? `서울 ${roadOnly}` : roadOnly, 'street', {
        approximate: true,
      });
    }
  } else {
    pushCand(raw, 'raw', { labelName: '', rawAddress: '' });
  }

  return { storeName, rawAddress, candidates };
}

function enrichCandidatesResults(items, cand) {
  return items.map((r) => {
    const out = { ...r };
    if (cand.labelName) {
      out.localName = cand.labelName;
      if (cand.kind === 'address' || cand.kind === 'street') {
        out.name = cand.labelName;
        if (cand.rawAddress && !String(out.address || '').includes(cand.rawAddress)) {
          out.address = out.address ? `${cand.rawAddress} (${out.address})` : cand.rawAddress;
        }
        out.source = cand.approximate
          ? `街道近似定位 (${cand.q}) · ${r.source}`
          : `地址定位 (${cand.q}) · ${r.source}`;
      }
    } else if (cand.kind === 'address' || cand.kind === 'street') {
      out.source = cand.approximate
        ? `街道近似定位 (${cand.q}) · ${r.source}`
        : `地址清洗定位 (${cand.q}) · ${r.source}`;
    }
    if (cand.approximate) out.approximate = true;
    return out;
  });
}

async function fetchJsonWithTimeout(url, opts = {}, timeout = 16000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  activeController = ctl;
  try {
    const resp = await fetch(url, { ...opts, signal: ctl.signal });
    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`;
      try {
        const d = await resp.json();
        if (d.error) msg += `：${d.error}`;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
    if (activeController === ctl) activeController = null;
  }
}

export function searchLocalPlaces(places, query) {
  const t = String(query || '').trim().toLowerCase();
  if (!t || !places) return [];
  const analyzed = analyzeSearchQuery(t);
  const terms = [t];
  if (analyzed.storeName) terms.push(analyzed.storeName.toLowerCase());
  if (analyzed.rawAddress) terms.push(analyzed.rawAddress.toLowerCase());

  return Object.values(places)
    .filter((p) =>
      terms.some((term) =>
        [p.name, p.localName, p.address, p.category, p.note].some((v) =>
          String(v || '').toLowerCase().includes(term)
        )
      )
    )
    .slice(0, 6)
    .map((p) => ({
      id: p.id,
      name: p.name,
      localName: p.localName || '',
      address: p.address || '',
      category: p.category || '',
      lat: p.lat,
      lng: p.lng,
      source: '已有地点',
    }));
}

export function abortActiveSearch() {
  if (activeController) activeController.abort();
  activeController = null;
}

async function queryStaticProviders(cand, { lat, lng, bbox }) {
  let results = [];
  let lastErr = null;
  const preferNominatim = cand.kind === 'address' || cand.kind === 'street';
  const order = preferNominatim ? ['nominatim', 'photon'] : ['photon', 'nominatim'];

  for (const engine of order) {
    try {
      if (engine === 'photon') {
        const pData = await fetchJsonWithTimeout(
          photonUrl(cand.q, { lat, lng, bbox }),
          { headers: { Accept: 'application/json' }, credentials: 'omit', mode: 'cors' },
          14000
        );
        results = parsePhoton(pData, cand.q);
      } else {
        const nData = await fetchJsonWithTimeout(
          nominatimUrl(cand.q, { lat, lng, bbox }),
          { headers: { Accept: 'application/json' }, credentials: 'omit', mode: 'cors' },
          14000
        );
        results = parseNominatim(nData, cand.q);
      }
      if (results.length) return results;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr && !results.length) throw lastErr;
  return results;
}

export async function searchOnlinePlaces(
  query,
  { isLocalServer = false, mapCenter = null, mapBounds = null, restrictToView = false } = {}
) {
  const q = String(query || '').trim();
  if (!q) return [];
  abortActiveSearch();

  // Direct link / coordinate recognition right in search box
  if (/^-?\d{1,2}\.\d+|https?:\/\//.test(q)) {
    const direct = parseSmartInput(q, '地图坐标点');
    if (direct.length) return direct;
  }

  const lat = mapCenter ? mapCenter[0] : undefined;
  const lng = mapCenter ? mapCenter[1] : undefined;
  const bbox =
    restrictToView && mapBounds
      ? `${mapBounds.west.toFixed(4)},${mapBounds.south.toFixed(4)},${mapBounds.east.toFixed(4)},${mapBounds.north.toFixed(4)}`
      : undefined;

  const cacheKey = `${q.toLowerCase()}|${bbox || (Number.isFinite(lat) ? `${lat.toFixed(2)},${lng.toFixed(2)}` : 'global')}`;
  if (SEARCH_CACHE.has(cacheKey)) return SEARCH_CACHE.get(cacheKey);

  let results = [];
  if (isLocalServer) {
    const u = new URL('./api/search', location.href);
    u.searchParams.set('q', q);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      u.searchParams.set('lat', String(lat));
      u.searchParams.set('lon', String(lng));
    }
    if (bbox) u.searchParams.set('bbox', bbox);
    const data = await fetchJsonWithTimeout(
      u.href,
      { headers: { Accept: 'application/json', 'X-Trip-Planner': '1' } },
      32000
    );
    results = (data.results || []).map((r) => ({
      name: r.name,
      localName: r.localName || '',
      address: r.address || '',
      lat: Number(r.lat),
      lng: Number(r.lon !== undefined ? r.lon : r.lng),
      source: r.source || '在线搜索',
      approximate: Boolean(r.approximate),
    }));
  } else {
    const analyzed = analyzeSearchQuery(q, mapCenter);
    const maxTries = Math.min(4, analyzed.candidates.length);
    let lastErr = null;
    for (let i = 0; i < maxTries; i++) {
      const cand = analyzed.candidates[i];
      try {
        const rawRes = await queryStaticProviders(cand, { lat, lng, bbox });
        if (rawRes.length) {
          results = enrichCandidatesResults(rawRes, cand);
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    if (!results.length && lastErr) throw lastErr;
  }

  if (results.length) SEARCH_CACHE.set(cacheKey, results);
  return results;
}

function extractCoordsFromString(raw) {
  let dec = raw;
  try {
    dec = decodeURIComponent(raw);
  } catch {
    // ignore
  }
  const m =
    dec.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) ||
    dec.match(/@(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/) ||
    dec.match(/(?:[?&](?:q|ll|query|destination|center)=|^|\/)(-?\d+\.\d+)\s*[,，]\s*(-?\d+\.\d+)(?:$|[&,/?\s|])/) ||
    dec.match(/(-?\d{1,2}\.\d{3,})\s*[,，\s]\s*(-?\d{1,3}\.\d{3,})/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) < 90 && Math.abs(lng) <= 180) {
    return { lat, lng };
  }
  return null;
}

export function parseSmartInput(rawText, fallbackName = '导入地点') {
  const text = String(rawText || '').trim();
  if (!text) return [];

  // 1. Try JSON first
  try {
    const data = JSON.parse(text);
    if (data && data.type === 'FeatureCollection') return parsePhoton(data, fallbackName);
    if (Array.isArray(data)) {
      return data
        .map((x) => ({
          name: x.name || (x.display_name ? x.display_name.split(',')[0] : '') || fallbackName,
          address: x.display_name || x.address || '',
          category: x.category || '',
          note: x.note || '',
          lat: Number(x.lat),
          lng: Number(x.lng !== undefined ? x.lng : x.lon),
          source: 'JSON 导入',
        }))
        .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));
    }
    if (data && Array.isArray(data.results)) {
      return data.results
        .map((x) => ({
          name: x.name || fallbackName,
          address: x.address || '',
          category: x.category || '',
          note: x.note || '',
          lat: Number(x.lat),
          lng: Number(x.lng !== undefined ? x.lng : x.lon),
          source: 'JSON 导入',
        }))
        .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));
    }
  } catch {
    // not JSON, fall through to link / multi-line parser
  }

  // 2. Line-by-line parsing (supports single URL/coords or batch lines: "Name | 37.55,126.92 | Category | Note")
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = [];

  for (const line of lines) {
    if (line.includes('|') || line.includes('\t')) {
      const parts = line.split(line.includes('|') ? '|' : '\t').map((s) => s.trim());
      let coords = null;
      let coordIdx = -1;
      for (let i = 0; i < parts.length; i++) {
        coords = extractCoordsFromString(parts[i]);
        if (coords) {
          coordIdx = i;
          break;
        }
      }
      if (!coords && parts.length >= 3) {
        const lat = Number(parts[1]);
        const lng = Number(parts[2]);
        if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) < 90 && Math.abs(lng) <= 180) {
          coords = { lat, lng };
          coordIdx = 1;
        }
      }
      if (coords) {
        const rest = parts.filter((_, idx) => idx !== 0 && idx !== coordIdx);
        out.push({
          name: parts[0] || fallbackName,
          lat: coords.lat,
          lng: coords.lng,
          category: rest[0] || '',
          note: rest.slice(1).join(' · '),
          address: '',
          source: '批量文本导入',
        });
        continue;
      }
    }

    const coords = extractCoordsFromString(line);
    if (coords) {
      const stripped = line
        .replace(/https?:\/\/\S+/g, '')
        .replace(/(-?\d{1,2}\.\d{3,})\s*[,，\s]\s*(-?\d{1,3}\.\d{3,})/g, '')
        .trim();
      out.push({
        name: stripped || (lines.length === 1 ? fallbackName : `导入地点 ${out.length + 1}`),
        lat: coords.lat,
        lng: coords.lng,
        address: line.startsWith('http') ? '从地图链接提取坐标' : '',
        category: '',
        note: '',
        source: line.startsWith('http') ? '地图链接导入' : '坐标导入',
      });
    }
  }

  return out;
}
