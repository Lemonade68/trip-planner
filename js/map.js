import { getSegmentOrigin, routeFor } from './routing.js';

const BASEMAPS = {
  osm: {
    label: '街道详图 (OSM)',
    attrib: '© OpenStreetMap contributors',
    maxZoom: 19,
    filter: 'saturate(0.92)',
    url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
  },
  osm_soft: {
    label: '淡雅浅色 (路线突出)',
    attrib: '© OpenStreetMap contributors',
    maxZoom: 19,
    filter: 'saturate(0.32) brightness(1.05) contrast(0.94)',
    url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
  },
  osm_fr: {
    label: '清新街道 (OSM-FR)',
    attrib: '© OpenStreetMap France',
    maxZoom: 19,
    filter: 'none',
    url: (z, x, y) => {
      const s = 'abc'[(x + y) % 3];
      return `https://${s}.tile.openstreetmap.fr/osmfr/${z}/${x}/${y}.png`;
    },
  },
  esri_imagery: {
    label: '卫星影像 (Esri)',
    attrib: '© Esri · World Imagery',
    maxZoom: 17,
    filter: 'none',
    url: (z, x, y) =>
      `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
  },
};

const BASEMAP_STORAGE_KEY = 'trip-planner-basemap';

export function worldFromLatLng(lat, lng) {
  const clamped = Math.max(-85.05, Math.min(85.05, lat));
  const r = (clamped * Math.PI) / 180;
  return [
    ((lng + 180) / 360) * 256,
    ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 256,
  ];
}

export function latLngFromWorld(x, y) {
  return [
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 256))) * 180) / Math.PI,
    (x / 256) * 360 - 180,
  ];
}

export function createMapController(elements, callbacks) {
  const { mapEl, tilesEl, canvasEl, markersEl, scaleEl, attribEl } = elements;

  let z = 12;
  let cx = 0;
  let cy = 0;
  let rafPending = false;
  let basemapId = 'osm';
  try {
    const saved = localStorage.getItem(BASEMAP_STORAGE_KEY);
    if (saved && BASEMAPS[saved]) basemapId = saved;
  } catch {
    // ignore
  }

  let currentTrip = null;
  let activeDay = -1;
  let selected = null;
  let showWishlist = true;
  let isPicking = false;
  let userLoc = null;

  const tileCache = new Map();
  const activePointers = new Map();
  let dragState = null;
  let pinchState = null;
  let longPressTimer = null;
  let longPressStart = null;
  let justLongPressed = false;

  function toScreen(lat, lng) {
    const [wx, wy] = worldFromLatLng(lat, lng);
    const scale = 2 ** z;
    return [(wx - cx) * scale + mapEl.clientWidth / 2, (wy - cy) * scale + mapEl.clientHeight / 2];
  }

  function screenToLatLng(px, py) {
    const scale = 2 ** z;
    const wx = cx + (px - mapEl.clientWidth / 2) / scale;
    const wy = cy + (py - mapEl.clientHeight / 2) / scale;
    return latLngFromWorld(wx, wy);
  }

  function getCenter() {
    return latLngFromWorld(cx, cy);
  }

  function getBounds() {
    const w = mapEl.clientWidth || 800;
    const h = mapEl.clientHeight || 600;
    const nw = screenToLatLng(0, 0);
    const se = screenToLatLng(w, h);
    return { north: nw[0], west: nw[1], south: se[0], east: se[1] };
  }

  function setBasemap(id) {
    if (!BASEMAPS[id]) return;
    basemapId = id;
    try {
      localStorage.setItem(BASEMAP_STORAGE_KEY, id);
    } catch {
      // ignore
    }
    for (const img of tileCache.values()) img.remove();
    tileCache.clear();
    render();
  }

  function setData({ trip, day, sel, wishlistVisible }) {
    currentTrip = trip;
    activeDay = day;
    selected = sel;
    if (typeof wishlistVisible === 'boolean') showWishlist = wishlistVisible;
    render();
  }

  function setPicking(flag) {
    isPicking = Boolean(flag);
    mapEl.classList.toggle('picking', isPicking);
  }

  function focusPlace(place, targetZoom = 15) {
    if (!place || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)) return;
    const [wx, wy] = worldFromLatLng(place.lat, place.lng);
    cx = wx;
    cy = wy;
    z = Math.max(targetZoom, z);
    render();
  }

  function fitPlaces(placesList, fallbackCenter = [37.56, 126.97], fallbackZoom = 12) {
    const valid = (placesList || []).filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
    if (!valid.length) {
      const [wx, wy] = worldFromLatLng(fallbackCenter[0], fallbackCenter[1]);
      cx = wx;
      cy = wy;
      z = fallbackZoom;
      render();
      return;
    }
    if (valid.length === 1) {
      focusPlace(valid[0], 14.2);
      return;
    }
    const pts = valid.map((p) => worldFromLatLng(p.lat, p.lng));
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const x1 = Math.min(...xs);
    const x2 = Math.max(...xs);
    const y1 = Math.min(...ys);
    const y2 = Math.max(...ys);
    cx = (x1 + x2) / 2;
    cy = (y1 + y2) / 2;
    const w = Math.max(180, (mapEl.clientWidth || 600) - 110);
    const h = Math.max(180, (mapEl.clientHeight || 500) - 130);
    const spanX = Math.max(x2 - x1, 0.002);
    const spanY = Math.max(y2 - y1, 0.002);
    z = Math.max(4, Math.min(16, Math.log2(Math.min(w / spanX, h / spanY))));
    render();
  }

  function zoomBy(delta, anchorX = mapEl.clientWidth / 2, anchorY = mapEl.clientHeight / 2) {
    const oldScale = 2 ** z;
    const nextZ = Math.max(3, Math.min(18, z + delta));
    const nextScale = 2 ** nextZ;
    cx += (anchorX - mapEl.clientWidth / 2) * (1 / oldScale - 1 / nextScale);
    cy += (anchorY - mapEl.clientHeight / 2) * (1 / oldScale - 1 / nextScale);
    z = nextZ;
    render();
  }

  function render() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      renderTiles();
      renderRoutes();
      renderMarkers();
      updateScaleBar();
    });
  }

  function renderTiles() {
    const W = mapEl.clientWidth;
    const H = mapEl.clientHeight;
    if (!W || !H) return;

    const bm = BASEMAPS[basemapId] || BASEMAPS.osm;
    tilesEl.style.filter = bm.filter || 'none';
    const tz = Math.max(2, Math.min(bm.maxZoom || 18, Math.round(z)));
    const maxTile = 2 ** tz;
    const tileSize = 256 * 2 ** (z - tz);
    const ox = cx * 2 ** z - W / 2;
    const oy = cy * 2 ** z - H / 2;

    const left = Math.floor(ox / tileSize);
    const right = Math.floor((ox + W) / tileSize);
    const top = Math.max(0, Math.floor(oy / tileSize));
    const bottom = Math.min(maxTile - 1, Math.floor((oy + H) / tileSize));

    const retina = (window.devicePixelRatio || 1) > 1.2;
    const keepKeys = new Set();

    for (let i = left; i <= right; i++) {
      for (let j = top; j <= bottom; j++) {
        const wrappedX = ((i % maxTile) + maxTile) % maxTile;
        const key = `${basemapId}/${tz}/${i}/${j}`;
        keepKeys.add(key);
        let img = tileCache.get(key);
        if (!img) {
          img = document.createElement('img');
          img.alt = '';
          img.draggable = false;
          img.decoding = 'async';
          img.dataset.loaded = '0';
          img.onload = () => {
            img.dataset.loaded = '1';
            img.style.opacity = '1';
          };
          img.onerror = () => {
            img.style.opacity = '0.15';
          };
          img.style.opacity = '0';
          img.src = bm.url(tz, wrappedX, j, retina);
          tileCache.set(key, img);
          tilesEl.appendChild(img);
        }
        img.style.left = `${i * tileSize - ox}px`;
        img.style.top = `${j * tileSize - oy}px`;
        img.style.width = `${tileSize + 0.6}px`;
        img.style.height = `${tileSize + 0.6}px`;
      }
    }

    for (const [k, img] of tileCache.entries()) {
      if (!keepKeys.has(k)) {
        img.remove();
        tileCache.delete(k);
      }
    }

    if (attribEl) attribEl.textContent = bm.attrib;
  }

  function renderRoutes() {
    const W = mapEl.clientWidth;
    const H = mapEl.clientHeight;
    if (!W || !H || !currentTrip) return;
    const r = window.devicePixelRatio || 1;
    canvasEl.width = W * r;
    canvasEl.height = H * r;
    const ctx = canvasEl.getContext('2d');
    ctx.scale(r, r);

    const activeDays = activeDay < 0 ? currentTrip.days : [currentTrip.days[activeDay]].filter(Boolean);
    for (const d of activeDays) {
      const main = d.stops.filter((s) => !s.optional);
      for (let i = 1; i < main.length; i++) {
        const aStop = main[i - 1];
        const bStop = main[i];
        const pa = currentTrip.places[aStop.placeId];
        const pb = currentTrip.places[bStop.placeId];
        if (!pa || !pb) continue;

        const info = routeFor(currentTrip, aStop, bStop);
        const midCoords =
          info.coords && info.coords.length && !String(info.mode).includes('出租车')
            ? info.coords.map((c) => toScreen(c[0], c[1]))
            : [];
        const pts = [toScreen(pa.lat, pa.lng), ...midCoords, toScreen(pb.lat, pb.lng)];
        if (pts.length < 2) continue;

        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(255,255,255,0.92)';
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0], pts[k][1]);
        ctx.stroke();

        ctx.strokeStyle = d.color;
        ctx.lineWidth = 3.2;
        ctx.setLineDash(activeDay < 0 ? [7, 4] : []);
        ctx.stroke();
        ctx.setLineDash([]);

        // Direction arrow on longest segment
        let longest = 0;
        let aa = null;
        let bb = null;
        for (let k = 1; k < pts.length; k++) {
          const len = Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
          if (len > longest) {
            longest = len;
            aa = pts[k - 1];
            bb = pts[k];
          }
        }
        if (longest > 42 && aa && bb) {
          const dx = bb[0] - aa[0];
          const dy = bb[1] - aa[1];
          ctx.save();
          ctx.translate(aa[0] + dx * 0.56, aa[1] + dy * 0.56);
          ctx.rotate(Math.atan2(dy, dx));
          ctx.fillStyle = d.color;
          ctx.strokeStyle = '#fff';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(7, 0);
          ctx.lineTo(-5, -4);
          ctx.lineTo(-5, 4);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }
      }
    }
  }

  function renderMarkers() {
    markersEl.innerHTML = '';
    if (userLoc) {
      const [ux, uy] = toScreen(userLoc.lat, userLoc.lng);
      const mpp = (156543.03392 * Math.cos((userLoc.lat * Math.PI) / 180)) / 2 ** z;
      const accPx = Math.min(400, Math.max(0, (userLoc.accuracy || 0) / mpp));
      if (accPx > 14) {
        const acc = document.createElement('div');
        acc.className = 'me-acc';
        acc.style.cssText = `left:${ux}px;top:${uy}px;width:${accPx * 2}px;height:${accPx * 2}px`;
        markersEl.appendChild(acc);
      }
      const dot = document.createElement('div');
      dot.className = 'me-dot';
      dot.style.cssText = `left:${ux}px;top:${uy}px`;
      markersEl.appendChild(dot);
    }
    if (!currentTrip) return;
    const W = mapEl.clientWidth;
    const H = mapEl.clientHeight;
    if (!W || !H) return;

    const entries = new Map();
    const activeDays = activeDay < 0 ? currentTrip.days : [currentTrip.days[activeDay]].filter(Boolean);

    activeDays.forEach((d) => {
      const di = currentTrip.days.indexOf(d);
      let n = 0;
      d.stops.forEach((s, ix) => {
        if (!s.optional) n++;
        const k = s.placeId;
        const isSel = selected && selected.type === 'stop' && selected.dayIndex === di && selected.stopIndex === ix;
        if (!entries.has(k) || isSel) {
          entries.set(k, {
            kind: 'stop',
            day: d,
            dayIndex: di,
            stopIndex: ix,
            stop: s,
            place: currentTrip.places[k],
            num: s.optional ? '备' : String(n),
            color: d.color,
            optional: s.optional,
          });
        }
      });
    });

    if (showWishlist && Array.isArray(currentTrip.wishlist)) {
      for (const pid of currentTrip.wishlist) {
        if (entries.has(pid)) continue;
        const place = currentTrip.places[pid];
        if (!place) continue;
        entries.set(pid, {
          kind: 'wishlist',
          place,
          num: '★',
          color: '#b7791f',
          optional: true,
        });
      }
    }

    const items = [...entries.values()].filter((o) => o.place && Number.isFinite(o.place.lat) && Number.isFinite(o.place.lng));
    items.sort((a, b) => {
      const aSel = Number(Boolean(selected && selected.placeId === a.place.id));
      const bSel = Number(Boolean(selected && selected.placeId === b.place.id));
      if (aSel !== bSel) return bSel - aSel;
      return Number(Boolean(a.optional)) - Number(Boolean(b.optional));
    });

    const plotted = [];
    for (const o of items) {
      const [x, y] = toScreen(o.place.lat, o.place.lng);
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
      const chosen = Boolean(selected && selected.placeId === o.place.id);

      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className =
        'pin' +
        (o.kind === 'wishlist' ? ' wish' : o.optional || o.place.approximate ? ' opt' : '') +
        (chosen ? ' selected' : '');
      pin.style.left = `${x}px`;
      pin.style.top = `${y}px`;
      pin.style.setProperty('--c', o.color);
      pin.textContent =
        o.kind === 'wishlist'
          ? '★'
          : activeDay < 0
          ? o.optional
            ? '备'
            : String(o.day.date).slice(-2)
          : o.num;
      pin.title = o.place.name;
      pin.setAttribute('aria-label', o.place.name);
      pin.onclick = (e) => {
        e.stopPropagation();
        if (o.kind === 'wishlist') {
          if (callbacks.onSelectWishlist) callbacks.onSelectWishlist(o.place.id);
        } else {
          if (callbacks.onSelectStop) callbacks.onSelectStop(o.dayIndex, o.stopIndex);
        }
      };
      markersEl.appendChild(pin);
      plotted.push({ o, x, y, chosen });
    }

    const boxes = [];
    for (const { o, x, y, chosen } of plotted) {
      const label = document.createElement('div');
      label.className = 'label' + (chosen ? ' selected' : '') + (o.kind === 'wishlist' ? ' wish' : '');
      label.style.setProperty('--c', o.color);
      label.textContent = o.place.name.replace(/（待确认）|（备选）|（跨年备选）/g, '');
      label.style.left = `${x}px`;
      label.style.top = `${y}px`;
      markersEl.appendChild(label);

      const width = label.offsetWidth + 6;
      const box = [x - width / 2, y - 40, x + width / 2, y - 15];
      const coll = boxes.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
      const pinColl = plotted.some(
        (v) => v.x !== x && v.y !== y && v.x > box[0] - 7 && v.x < box[2] + 7 && v.y > box[1] - 7 && v.y < box[3] + 7
      );
      if (!chosen && (coll || pinColl || box[0] < 4 || box[2] > W - 4 || box[1] < 4)) {
        label.remove();
      } else {
        boxes.push(box);
      }
    }
  }

  function updateScaleBar() {
    if (!scaleEl) return;
    const [lat] = getCenter();
    const mpp = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
    const m = 95 * mpp;
    const base = 10 ** Math.floor(Math.log10(Math.max(m, 1)));
    const v = [1, 2, 5, 10].map((i) => i * base).filter((i) => i <= m).pop() || base;
    scaleEl.style.width = `${Math.max(24, v / mpp)}px`;
    scaleEl.textContent = v >= 1000 ? `${v / 1000} km` : `${v} m`;
  }

  function clearLongPress() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressStart = null;
  }

  mapEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      mapEl.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    if (activePointers.size === 1) {
      justLongPressed = false;
      dragState = { x: e.clientX, y: e.clientY, cx, cy, moved: false };
      pinchState = null;
      mapEl.classList.add('drag');

      if (!isPicking && e.button === 0) {
        clearLongPress();
        longPressStart = { x: e.clientX, y: e.clientY };
        longPressTimer = setTimeout(() => {
          if (dragState && !dragState.moved && activePointers.size === 1) {
            const rect = mapEl.getBoundingClientRect();
            const [lat, lng] = screenToLatLng(e.clientX - rect.left, e.clientY - rect.top);
            dragState = null;
            justLongPressed = true;
            mapEl.classList.remove('drag');
            if (callbacks.onQuickAdd) callbacks.onQuickAdd({ lat, lng });
          }
        }, 550);
      }
    } else if (activePointers.size === 2) {
      clearLongPress();
      dragState = null;
      const pts = [...activePointers.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const rect = mapEl.getBoundingClientRect();
      const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
      const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
      pinchState = { dist: Math.max(10, dist), z, midX, midY };
    }
  });

  mapEl.addEventListener('pointermove', (e) => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointers.size === 2 && pinchState) {
      const pts = [...activePointers.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const deltaZ = Math.log2(Math.max(10, dist) / pinchState.dist);
      const targetZ = Math.max(3, Math.min(18, pinchState.z + deltaZ));
      zoomBy(targetZ - z, pinchState.midX, pinchState.midY);
      return;
    }

    if (dragState && activePointers.size === 1) {
      const dx = e.clientX - dragState.x;
      const dy = e.clientY - dragState.y;
      if (Math.hypot(dx, dy) > 6) {
        dragState.moved = true;
        clearLongPress();
      }
      cx = dragState.cx - dx / 2 ** z;
      cy = dragState.cy - dy / 2 ** z;
      render();
    }
  });

  function onPointerEnd(e) {
    const wasTap =
      e.type === 'pointerup' &&
      !isPicking &&
      !justLongPressed &&
      e.button !== 2 &&
      dragState &&
      !dragState.moved &&
      activePointers.size === 1;
    activePointers.delete(e.pointerId);
    clearLongPress();
    if (activePointers.size < 2) pinchState = null;
    if (activePointers.size === 0) {
      dragState = null;
      mapEl.classList.remove('drag');
      if (wasTap && callbacks.onBlankClick) callbacks.onBlankClick();
    }
  }

  mapEl.addEventListener('pointerup', onPointerEnd);
  mapEl.addEventListener('pointercancel', onPointerEnd);

  mapEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = mapEl.getBoundingClientRect();
      const delta = e.deltaY < 0 ? 0.65 : -0.65;
      zoomBy(delta, e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false }
  );

  mapEl.addEventListener('dblclick', (e) => {
    if (e.target.closest('button') || isPicking) return;
    const rect = mapEl.getBoundingClientRect();
    zoomBy(1, e.clientX - rect.left, e.clientY - rect.top);
  });

  mapEl.addEventListener('click', (e) => {
    if (!isPicking || e.target.closest('button')) return;
    const rect = mapEl.getBoundingClientRect();
    const [lat, lng] = screenToLatLng(e.clientX - rect.left, e.clientY - rect.top);
    setPicking(false);
    if (callbacks.onPickLocation) callbacks.onPickLocation({ lat, lng });
  });

  mapEl.addEventListener('contextmenu', (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    clearLongPress();
    const rect = mapEl.getBoundingClientRect();
    const [lat, lng] = screenToLatLng(e.clientX - rect.left, e.clientY - rect.top);
    if (callbacks.onQuickAdd) callbacks.onQuickAdd({ lat, lng });
  });

  mapEl.addEventListener('keydown', (e) => {
    if (e.key === '+' || e.key === '=') {
      zoomBy(0.8);
      e.preventDefault();
    } else if (e.key === '-') {
      zoomBy(-0.8);
      e.preventDefault();
    } else {
      const vec = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      }[e.key];
      if (vec) {
        cx += (vec[0] * 90) / 2 ** z;
        cy += (vec[1] * 90) / 2 ** z;
        render();
        e.preventDefault();
      }
    }
  });

  window.addEventListener('resize', render);

  return {
    render,
    zoomBy,
    focusPlace,
    fitPlaces,
    setData,
    setPicking,
    setUserLocation(loc) {
      userLoc = loc || null;
      render();
    },
    setBasemap,
    getBasemap: () => basemapId,
    getBasemaps: () => Object.entries(BASEMAPS).map(([id, b]) => ({ id, label: b.label })),
    getCenter,
    getBounds,
  };
}
