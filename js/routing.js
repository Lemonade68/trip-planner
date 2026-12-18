let seoulRailPromise = null;
let seoulRailData = null;
let seoulGraph = null;

export function haversineKm(a, b) {
  const r = Math.PI / 180;
  const dlat = (a[0] - b[0]) * r;
  const dlon = (a[1] - b[1]) * r;
  const h =
    Math.sin(dlat / 2) ** 2 +
    Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dlon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

async function ensureSeoulRail() {
  if (seoulRailData) return seoulRailData;
  if (!seoulRailPromise) {
    seoulRailPromise = fetch('./data/seoul-rail.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && data.stations && data.lines) {
          seoulRailData = data;
          seoulGraph = buildRailGraph(data);
        }
        return seoulRailData;
      })
      .catch(() => null);
  }
  return seoulRailPromise;
}

function buildRailGraph(data) {
  const net = {};
  for (const [line, arr] of Object.entries(data.lines)) {
    arr.forEach((n, i) => {
      if (!net[n]) net[n] = [];
      if (i > 0) {
        net[n].push([arr[i - 1], line]);
        net[arr[i - 1]].push([n, line]);
      }
    });
  }
  return net;
}

function stationCost(stations, a, b, line) {
  const km = haversineKm(stations[a], stations[b]);
  return line === 'AREX' ? Math.max(3, km * 1.3 + 0.7) : Math.max(2, km * 1.65 + 0.55);
}

function planSeoulRail(placeA, placeB) {
  if (!seoulRailData || !seoulGraph) return null;
  const ST = seoulRailData.stations;
  const ca = [placeA.lat, placeA.lng];
  const cb = [placeB.lat, placeB.lng];
  const near = (pt) =>
    Object.keys(seoulGraph)
      .map((s) => [s, haversineKm(pt, ST[s])])
      .sort((x, y) => x[1] - y[1])
      .slice(0, 3)
      .filter((x) => x[1] < 1.8);

  const starts = near(ca);
  const ends = near(cb);
  if (!starts.length || !ends.length) return null;

  const q = [];
  const best = {};
  const prev = {};
  for (const [s, k] of starts) {
    const key = `${s}|`;
    best[key] = k * 19 + 4;
    q.push([best[key], key]);
  }
  let target = null;
  let score = Infinity;

  while (q.length) {
    q.sort((x, y) => x[0] - y[0]);
    const [v, key] = q.shift();
    if (v !== best[key] || v > score) continue;
    const [s, line] = key.split('|');
    const end = ends.find((x) => x[0] === s);
    if (end && line && v + end[1] * 19 < score) {
      score = v + end[1] * 19;
      target = key;
    }
    for (const [n, l] of seoulGraph[s] || []) {
      const k = `${n}|${l}`;
      const c = v + stationCost(ST, s, n, l) + (line && line !== l ? 7 : 0);
      if (c < (best[k] !== undefined ? best[k] : Infinity)) {
        best[k] = c;
        prev[k] = key;
        q.push([c, k]);
      }
    }
  }
  if (!target) return null;

  const path = [];
  for (let k = target; k; k = prev[k]) path.push(k.split('|'));
  path.reverse();

  const runs = [];
  for (let i = 1; i < path.length; i++) {
    const [n, l] = path[i];
    const p = path[i - 1][0];
    const last = runs[runs.length - 1];
    if (last && last.line === l) {
      last.to = n;
      last.n++;
      last.stations.push(n);
    } else {
      runs.push({ line: l, from: p, to: n, n: 1, stations: [p, n] });
    }
  }

  const start = path[0][0];
  const end = path[path.length - 1][0];
  const km = haversineKm(ca, cb);
  const walk1 = Math.max(1, Math.ceil(haversineKm(ca, ST[start]) * 18));
  const walk2 = Math.max(1, Math.ceil(haversineKm(cb, ST[end]) * 18));
  const mins = Math.ceil(score / 5) * 5;

  if (km < 2.5 && mins > km * 20 + 8) {
    return {
      mode: '步行 / 打车',
      duration: `${Math.ceil(km * 16)}–${Math.ceil(km * 23)} 分钟`,
      detail: `直线约 ${km.toFixed(1)} km，步行或打车比绕地铁更方便。`,
      coords: [],
      custom: false,
    };
  }

  return {
    mode: runs.map((x) => x.line).join(' → '),
    duration: `${Math.max(5, mins - 5)}–${mins + 12} 分钟`,
    detail: `步行约 ${walk1} 分至${start}站；${runs.map((x) => `${x.line}：${x.from} → ${x.to}（${x.n}站）`).join('；换乘')}；下车步行约 ${walk2} 分。`,
    coords: path.map((x) => ST[x[0]]).filter(Boolean),
    custom: false,
  };
}

export async function preloadRoutingForTrip(trip) {
  if (trip && trip.useSeoulRail) {
    await ensureSeoulRail();
  }
}

export function routeFor(trip, fromStop, toStop) {
  if (!trip || !fromStop || !toStop) {
    return { mode: '待确认', duration: '—', detail: '', coords: [], custom: false };
  }
  const a = fromStop.placeId;
  const b = toStop.placeId;

  if (toStop.transit && (toStop.transit.mode || toStop.transit.duration || toStop.transit.detail)) {
    return {
      mode: toStop.transit.mode || '自定义交通',
      duration: toStop.transit.duration || '—',
      detail: toStop.transit.detail || '已设置自定义交通说明。',
      coords: [],
      custom: true,
    };
  }

  const placeA = trip.places[a];
  const placeB = trip.places[b];
  if (!placeA || !placeB) {
    return { mode: '待确认', duration: '—', detail: '', coords: [], custom: false };
  }

  if (a === b) {
    return { mode: '原地停留', duration: '0 分钟', detail: '同一地点内活动，无需乘车。', coords: [], custom: false };
  }

  const preset = trip.presetLegs && trip.presetLegs[`${a}>${b}`];
  if (preset) {
    const stations = seoulRailData ? seoulRailData.stations : {};
    const coords = Array.isArray(preset.stations)
      ? preset.stations.map((s) => stations[s]).filter(Boolean)
      : [];
    return {
      mode: preset.mode,
      duration: preset.duration,
      detail: preset.detail,
      coords,
      custom: false,
    };
  }

  const km = haversineKm([placeA.lat, placeA.lng], [placeB.lat, placeB.lng]);
  if (km < 0.95) {
    const min = Math.max(1, Math.round(km * 16));
    const max = Math.max(3, Math.ceil(km * 22) + 2);
    return {
      mode: '步行',
      duration: `${min}–${max} 分钟`,
      detail: `直线约 ${(km * 1000).toFixed(0)} m，从${placeA.name}步行前往${placeB.name}。`,
      coords: [],
      custom: false,
    };
  }

  if (trip.useSeoulRail && seoulRailData) {
    const railRes = planSeoulRail(placeA, placeB);
    if (railRes) return railRes;
  }

  if (km < 3.2) {
    const tMin = Math.max(6, Math.round(km * 4 + 3));
    const tMax = Math.max(10, Math.round(km * 6 + 6));
    return {
      mode: '打车 / 公交',
      duration: `${tMin}–${tMax} 分钟`,
      detail: `直线约 ${km.toFixed(1)} km，可乘公交/地铁或打车前往（也可点击修改自定义交通）。`,
      coords: [],
      custom: false,
    };
  }

  const mMin = Math.max(12, Math.round(km * 2.2 + 8));
  const mMax = Math.max(20, Math.round(km * 3.5 + 14));
  return {
    mode: '轨道交通 / 打车',
    duration: `${mMin}–${mMax} 分钟`,
    detail: `直线约 ${km.toFixed(1)} km，建议用地图 App 确认实时换乘或打车时间。`,
    coords: [],
    custom: false,
  };
}

export function getSegmentOrigin(day, stopIndex) {
  const s = day.stops[stopIndex];
  if (!s) return null;
  if (s.placeId === 'icn2' && s.optional) {
    const t1 = day.stops.find((x) => x.placeId === 't1');
    if (t1) return t1;
  }
  for (let i = stopIndex - 1; i >= 0; i--) {
    if (!day.stops[i].optional) return day.stops[i];
  }
  return null;
}

export function calcDayStats(trip, day) {
  let mins = 0;
  let max = 0;
  let unknown = 0;
  let cost = 0;
  const main = day.stops.filter((s) => !s.optional);
  for (let i = 1; i < main.length; i++) {
    const info = routeFor(trip, main[i - 1], main[i]);
    const m = String(info.duration).match(/(\d+)\s*[–-]\s*(\d+)/);
    if (m) {
      mins += Number(m[1]);
      max += Number(m[2]);
    } else {
      const single = String(info.duration).match(/(\d+)\s*分钟/);
      if (single) {
        mins += Number(single[1]);
        max += Number(single[1]);
      } else if (!String(info.duration).includes('0 分钟')) {
        unknown++;
      }
    }
  }
  for (const s of day.stops) {
    const sc = Number(s.cost) || 0;
    const pc = Number((trip.places[s.placeId] && trip.places[s.placeId].cost) || 0);
    cost += sc > 0 ? sc : pc;
  }
  return { mins, max, unknown, cost };
}

export function lineBadgeHtml(mode, esc) {
  const colors = (seoulRailData && seoulRailData.colors) || {
    AREX: '#0090d2',
    '京义中央线': '#5ab7a9',
    '1号线': '#164c98',
    '2号线': '#00a650',
    '3号线': '#ed8626',
    '4号线': '#32a4d5',
    '5号线': '#8559ad',
    '6号线': '#b87f35',
    '9号线': '#a49963',
  };
  return esc(mode).replace(/(AREX|京义中央线|[1-9]号线)/g, (x) => {
    const col = colors[x] || '#215f54';
    return `<b class="railbadge" style="--lc:${col}">${x}</b>`;
  });
}
