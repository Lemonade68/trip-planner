import {
  calcDayStats,
  getSegmentOrigin,
  haversineKm,
  lineBadgeHtml,
  preloadRoutingForTrip,
  routeFor,
} from './routing.js';
import {
  abortActiveSearch,
  parseSmartInput,
  searchLocalPlaces,
  searchOnlinePlaces,
} from './search.js';
import { DEFAULT_REPO, cloudTest, readRawCloudConfig } from './sync.js';
import { isoAddDays, isoDiffDays, isoToLabel, todayIso, weekdayCN } from './store.js';

function parseTimeRange(str) {
  const m = [...String(str || '').matchAll(/(\d{1,2}):(\d{2})/g)];
  if (!m.length) return null;
  const toMin = (x) => Number(x[1]) * 60 + Number(x[2]);
  return { start: toMin(m[0]), end: toMin(m[m.length - 1]) };
}

function findNextStopIndex(dayObj) {
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  for (let i = 0; i < dayObj.stops.length; i++) {
    const s = dayObj.stops[i];
    if (s.optional) continue;
    const r = parseTimeRange(s.time);
    if (r && r.end >= nowMin) return i;
  }
  return -1;
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy copy
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

const CLOUD_TEXT = {
  'cloud-synced': '☁ 已同步',
  'cloud-pending': '☁ 待同步',
  'cloud-syncing': '☁ 同步中…',
  'cloud-offline': '☁ 离线待同步',
  'cloud-error': '☁ 同步失败',
};

function fmtDist(km) {
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
}

const $ = (id) => document.getElementById(id);

export function esc(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

export function createUI(store, map) {
  let showWishlistOnMap = true;
  let pickContext = null; // { target: 'add' | 'edit' }
  let addDraftChoice = null;
  let parsedImportList = [];
  let editingTarget = null; // { type: 'stop', dayIndex, stopIndex } | { type: 'wishlist', placeId }
  let transitTarget = null; // { dayIndex, stopIndex }
  let dayModalMode = 'edit'; // 'edit' | 'new'
  let tripModalMode = 'edit'; // 'edit' | 'new'
  let dragInfo = null;
  let toastTimer = null;
  let driverText = '';

  function showToast(msg, ms = 2300) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function openModal(id) {
    const el = $(id);
    if (!el) return;
    el.classList.add('open');
    el.setAttribute('aria-hidden', 'false');
    store.state.pauseRemote = true;
  }

  function closeModal(id) {
    const el = $(id);
    if (!el) return;
    el.classList.remove('open');
    el.setAttribute('aria-hidden', 'true');
    store.state.pauseRemote = Boolean(document.querySelector('.modal-backdrop.open'));
  }

  function switchSidebarTab(tab) {
    document.querySelectorAll('.side-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
    if (tab === 'timeline') $('tabTimeline').classList.add('active');
    else if (tab === 'wishlist') $('tabWishlist').classList.add('active');
    else if (tab === 'checklist') $('tabChecklist').classList.add('active');
  }

  function switchMobileTab(tab) {
    $('workspace').dataset.mobileTab = tab;
    if (document.body && document.body.dataset) {
      document.body.dataset.mobileTab = tab;
    }
    document.querySelectorAll('.m-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.mtab === tab);
    });
    if (tab !== 'map') {
      switchSidebarTab(tab);
    } else {
      requestAnimationFrame(() => map.render());
    }
  }

  function isMobileView() {
    return window.matchMedia('(max-width: 860px)').matches;
  }

  function formatMoney(trip, amount) {
    const n = Number(amount) || 0;
    if (!n) return '';
    return `${n.toLocaleString()} ${trip.currency || ''}`.trim();
  }

  function renderTopbar() {
    const { trip, tripsIndex, undoStack, redoStack, saveStatus, saveMessage } = store.state;
    if (!trip) return;

    const sel = $('tripSelect');
    sel.innerHTML = '';
    for (const item of tripsIndex.trips) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.title;
      sel.append(opt);
    }
    sel.value = trip.id;

    $('tripKicker').textContent = trip.kicker || 'TRIP PLANNER';
    $('tripTitle').textContent = trip.title;
    $('tripSubtitle').textContent = trip.subtitle || '';
    document.title = `${trip.title} · 旅行路线图`;

    $('conflictBar').hidden = !store.state.conflict;

    const cd = $('tripCountdown');
    const firstDay = trip.days.find((d) => d.isoDate);
    const lastDay = [...trip.days].reverse().find((d) => d.isoDate);
    cd.hidden = true;
    if (firstDay && lastDay) {
      const today = todayIso();
      const toStart = isoDiffDays(today, firstDay.isoDate);
      const toEnd = isoDiffDays(today, lastDay.isoDate);
      if (toStart > 0) {
        cd.textContent = `⏳ 距出发 ${toStart} 天`;
        cd.hidden = false;
      } else if (toStart <= 0 && toEnd >= 0) {
        const n = trip.days.findIndex((d) => d.isoDate === today);
        cd.textContent = n >= 0 ? `✈ 旅行第 ${n + 1} 天 · 点击回到今天` : '✈ 旅行中';
        cd.hidden = false;
      }
    }

    $('undoBtn').disabled = !undoStack.length;
    $('redoBtn').disabled = !redoStack.length;

    const pill = $('syncBtn');
    pill.dataset.status = saveStatus;
    $('syncText').textContent =
      saveStatus === 'local-synced'
        ? '本地自动保存'
        : saveStatus === 'saving'
        ? '保存中…'
        : saveStatus === 'browser-draft'
        ? '浏览器草稿'
        : saveStatus === 'error'
        ? '保存异常'
        : CLOUD_TEXT[saveStatus] || '线上发布版';
    pill.title = saveMessage || '';
  }

  function renderDaysNav() {
    const { trip, activeDay } = store.state;
    const nav = $('daysNav');
    nav.innerHTML = '';

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'day-btn' + (activeDay < 0 ? ' active' : '');
    allBtn.innerHTML = `<div><b>全程总览</b><br><span>${trip.days.length} 天</span></div>`;
    allBtn.onclick = () => selectDay(-1);
    nav.append(allBtn);

    trip.days.forEach((d, idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      const isToday = d.isoDate && d.isoDate === todayIso();
      b.className = 'day-btn' + (activeDay === idx ? ' active' : '');
      b.innerHTML = `<i style="--c:${esc(d.color)}"></i><div><b>${esc(d.date)} ${esc(d.week)}${isToday ? ' <em class="today-tag">今天</em>' : ''}</b><br><span>${esc(d.short)}</span></div>`;
      b.onclick = () => selectDay(idx);
      nav.append(b);
    });

    const addDayBtn = document.createElement('button');
    addDayBtn.type = 'button';
    addDayBtn.className = 'day-add-btn';
    addDayBtn.textContent = '＋ 加一天';
    addDayBtn.onclick = () => openDayModal('new');
    nav.append(addDayBtn);
  }

  function buildDayStatsLine(trip, d) {
    const st = calcDayStats(trip, d);
    const parts = [`交通预估 ${st.mins}–${st.max} 分钟`];
    if (st.unknown) parts[0] += `（另有 ${st.unknown} 段待确认）`;
    if (st.cost > 0) parts.push(`预估花销 ${formatMoney(trip, st.cost)}`);
    return parts.join(' · ');
  }

  function renderTimeline() {
    const { trip, activeDay, selected } = store.state;
    const header = $('dayHeader');
    const editDayBtn = $('editDayBtn');
    const d = activeDay >= 0 ? trip.days[activeDay] : null;

    if (d) {
      header.innerHTML = `<small>${esc(d.date)}${d.week ? ' · ' + esc(d.week) : ''}</small><h2>${esc(d.title)}</h2><p>${esc(d.summary)}</p><p class="travel-total">${esc(buildDayStatsLine(trip, d))}</p>`;
      editDayBtn.hidden = false;
    } else {
      header.innerHTML = `<small>${trip.days.length} 天 · 全程规划</small><h2>${esc(trip.title)}</h2><p>点击上方日期查看单天详情；也可在地图上右键或长按随时加点。</p>`;
      editDayBtn.hidden = true;
    }

    const list = $('timelineList');
    list.innerHTML = '';
    const daysToShow = d ? [d] : trip.days;

    for (const dayObj of daysToShow) {
      const di = trip.days.indexOf(dayObj);
      if (activeDay < 0) {
        const sec = document.createElement('div');
        sec.className = 'section-title';
        sec.style.setProperty('--c', dayObj.color);
        sec.innerHTML = `<div class="st-left"><i></i><span>${esc(dayObj.date)} ${esc(dayObj.title)}</span></div><small>${esc(buildDayStatsLine(trip, dayObj))}</small>`;
        sec.style.cursor = 'pointer';
        sec.onclick = () => selectDay(di);
        list.append(sec);
      }

      if (!dayObj.stops.length) {
        const em = document.createElement('p');
        em.className = 'empty-state';
        em.textContent = '这一天还没有安排站点，点击「＋ 添加地点」或从候选池排入吧。';
        list.append(em);
        continue;
      }

      const nextIx = dayObj.isoDate && dayObj.isoDate === todayIso() ? findNextStopIndex(dayObj) : -1;
      let seq = 0;
      dayObj.stops.forEach((stop, ix) => {
        const prev = getSegmentOrigin(dayObj, ix);
        if (prev) {
          const info = routeFor(trip, prev, stop);
          const pA = trip.places[prev.placeId];
          const pB = trip.places[stop.placeId];
          const seg = document.createElement('details');
          seg.className = 'segment' + (stop.optional ? ' optseg' : '');
          seg.innerHTML = `
            <summary>
              <span class="seg-icon">${info.mode.includes('步行') && !info.mode.includes('线') ? '↳' : '⇢'}</span>
              <span class="seg-text">
                <span>${lineBadgeHtml(info.mode, esc)}${info.custom ? ' <small>(自定义)</small>' : ''}</span>
                <strong>${esc(info.duration)}</strong>
              </span>
              <span class="seg-toggle">⌄</span>
            </summary>
            <div class="seg-detail">
              <b>${esc(pA && pA.name)} → ${esc(pB && pB.name)}</b>
              <p>${esc(info.detail)}</p>
              <div class="seg-actions">
                <button type="button" class="seg-edit-btn">✎ 编辑交通</button>
                <a target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&origin=${pA && pA.lat},${pA && pA.lng}&destination=${pB && pB.lat},${pB && pB.lng}">Google 路线 ↗</a>
                <a target="_blank" rel="noopener" href="https://map.kakao.com/link/to/${encodeURIComponent((pB && pB.name) || '')},${pB && pB.lat},${pB && pB.lng}">Kakao ↗</a>
              </div>
            </div>
          `;
          seg.querySelector('.seg-edit-btn').onclick = (e) => {
            e.preventDefault();
            openTransitModal(di, ix);
          };
          list.append(seg);
        }

        const place = trip.places[stop.placeId];
        if (!place) return;
        const labelNum = stop.optional ? '备' : String(++seq);
        const isSelected =
          selected && selected.type === 'stop' && selected.dayIndex === di && selected.stopIndex === ix;

        const row = document.createElement('div');
        row.className = 'stop-row' + (isSelected ? ' selected' : '') + (ix === nextIx ? ' next-stop' : '');
        row.style.setProperty('--c', dayObj.color);
        row.dataset.key = `${di}-${ix}`;
        row.dataset.di = String(di);
        row.dataset.ix = String(ix);

        const bookingTag =
          stop.booking === 'todo'
            ? '<span class="pill-tag todo">待预约</span>'
            : stop.booking === 'booked'
            ? '<span class="pill-tag booked">已预约</span>'
            : '';
        const nowTag = ix === nextIx ? '<span class="pill-tag now">▶ 当前/下一站</span>' : '';
        const costVal = Number(stop.cost) || Number(place.cost) || 0;
        const costTag = costVal > 0 ? `<span class="pill-tag cost">${esc(formatMoney(trip, costVal))}</span>` : '';

        row.innerHTML = `
          <div class="drag-handle" title="按住拖动调整顺序">⋮⋮</div>
          <button type="button" class="stop">
            <span class="num ${stop.optional ? 'opt' : ''}">${esc(labelNum)}</span>
            <div class="details">
              <div class="meta-line">
                <span>${esc(stop.time)}</span>
                <span class="pill-tag">${esc(place.category)}</span>
                ${nowTag}${bookingTag}${costTag}
              </div>
              <strong>${esc(place.name)}</strong>
              <div class="desc">${esc(stop.note || place.note)}</div>
            </div>
          </button>
          <button type="button" class="stop-edit-btn" data-quick-edit title="编辑站点" aria-label="编辑站点">✎</button>
        `;

        row.querySelector('[data-quick-edit]').onclick = (ev) => {
          ev.stopPropagation();
          openEditModal({ type: 'stop', dayIndex: di, stopIndex: ix });
        };
        row.querySelector('.stop').onclick = () => selectStop(di, ix, true);

        list.append(row);
      });
    }
  }

  function renderWishlist() {
    const { trip } = store.state;
    const wishIds = trip.wishlist || [];
    $('wishBadge').textContent = String(wishIds.length);

    // Populate category filter
    const catSel = $('wishCategory');
    const prevCat = catSel.value;
    const cats = [...new Set(wishIds.map((id) => trip.places[id] && trip.places[id].category).filter(Boolean))];
    catSel.innerHTML = '<option value="">全部分类</option>';
    for (const c of cats) {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      catSel.append(opt);
    }
    if (cats.includes(prevCat)) catSel.value = prevCat;

    const q = $('wishSearch').value.trim().toLowerCase();
    const cat = catSel.value;
    const container = $('wishlistList');
    container.innerHTML = '';

    const items = wishIds
      .map((id) => trip.places[id])
      .filter(Boolean)
      .filter((p) => (!cat || p.category === cat))
      .filter(
        (p) =>
          !q ||
          [p.name, p.localName, p.address, p.note].some((v) =>
            String(v || '').toLowerCase().includes(q)
          )
      );

    if (!items.length) {
      const em = document.createElement('p');
      em.className = 'empty-state';
      em.innerHTML = wishIds.length
        ? '没有符合筛选条件的候选地点。'
        : '候选池是空的。<br>刷攻略时可以先点「＋ 收藏地点」或「📋 批量导入」把想去的店存进来！';
      container.append(em);
      return;
    }

    const targetDayIdx = store.state.activeDay >= 0 ? store.state.activeDay : 0;
    const targetDayLabel = trip.days[targetDayIdx] ? trip.days[targetDayIdx].date : 'Day 1';

    for (const p of items) {
      const card = document.createElement('div');
      card.className = 'wish-card';
      card.innerHTML = `
        <div class="wish-card-head">
          <div>
            <h4>${esc(p.name)}</h4>
            <small>${esc(p.category)}${p.localName ? ' · ' + esc(p.localName) : ''}</small>
          </div>
          <span class="pill-tag">★ 候选</span>
        </div>
        ${p.address ? `<small>${esc(p.address)}</small>` : ''}
        ${p.note ? `<p>${esc(p.note)}</p>` : ''}
        <div class="wish-actions">
          <button type="button" class="btn-primary wish-plan-btn">＋ 排入 ${esc(targetDayLabel)}</button>
          <button type="button" class="btn-secondary wish-loc-btn">地图定位</button>
          <button type="button" class="btn-secondary wish-edit-btn">编辑</button>
          <button type="button" class="btn-danger wish-del-btn">移除</button>
        </div>
      `;

      card.querySelector('.wish-plan-btn').onclick = () => {
        if (!trip.days.length) {
          showToast('请先添加一天行程');
          return;
        }
        store.commit((t) => {
          t.days[targetDayIdx].stops.push({
            uid: store.uid('s'),
            placeId: p.id,
            time: '待安排',
            note: p.note || '',
            optional: false,
            booking: 'none',
            cost: p.cost || 0,
            transit: null,
          });
          t.wishlist = (t.wishlist || []).filter((id) => id !== p.id);
        }, 'plan-from-wishlist');
        showToast(`已排入 ${targetDayLabel}`);
      };

      card.querySelector('.wish-loc-btn').onclick = () => {
        selectWishlistPlace(p.id, true);
      };

      card.querySelector('.wish-edit-btn').onclick = () => {
        openEditModal({ type: 'wishlist', placeId: p.id });
      };

      card.querySelector('.wish-del-btn').onclick = () => {
        store.commit((t) => {
          t.wishlist = (t.wishlist || []).filter((id) => id !== p.id);
        }, 'remove-wishlist');
        showToast('已从候选池移除');
      };

      container.append(card);
    }
  }

  function renderChecklistAndBudget() {
    const { trip } = store.state;
    const list = trip.checklist || [];
    const doneCount = list.filter((c) => c.done).length;
    $('checkProgressText').textContent = `${doneCount} / ${list.length} 已完成`;

    const ul = $('checklistItems');
    ul.innerHTML = '';
    list.forEach((item, idx) => {
      const li = document.createElement('li');
      li.className = 'check-item' + (item.done ? ' done' : '');
      li.innerHTML = `
        <label>
          <input type="checkbox" ${item.done ? 'checked' : ''}>
          <span>${esc(item.text)}</span>
        </label>
        <button type="button" class="icon-del" title="删除">×</button>
      `;
      li.querySelector('input').onchange = (e) => {
        store.commit((t) => {
          t.checklist[idx].done = e.target.checked;
        }, 'check-toggle');
      };
      li.querySelector('.icon-del').onclick = () => {
        store.commit((t) => {
          t.checklist.splice(idx, 1);
        }, 'check-delete');
      };
      ul.append(li);
    });

    // Budget summary
    const budgetEl = $('budgetSummary');
    let grandTotal = 0;
    const rowsHtml = trip.days
      .map((d) => {
        const st = calcDayStats(trip, d);
        grandTotal += st.cost;
        return `<div class="budget-row"><span>${esc(d.date)} · ${esc(d.short)}</span><b>${st.cost ? esc(formatMoney(trip, st.cost)) : '—'}</b></div>`;
      })
      .join('');
    budgetEl.innerHTML = `${rowsHtml}<div class="budget-total"><span>行程预估总花销</span><span>${grandTotal ? esc(formatMoney(trip, grandTotal)) : '暂未填写费用'}</span></div>`;

    // References
    const refEl = $('refList');
    refEl.innerHTML = '';
    (trip.references || []).forEach((ref, idx) => {
      const row = document.createElement('div');
      row.className = 'ref-row';
      row.innerHTML = `<a target="_blank" rel="noopener" href="${esc(ref.url)}">${esc(ref.label)} ↗</a><button type="button" class="icon-del" title="删除">×</button>`;
      row.querySelector('.icon-del').onclick = () => {
        store.commit((t) => {
          t.references.splice(idx, 1);
        }, 'ref-delete');
      };
      refEl.append(row);
    });
  }

  function renderPopup() {
    const popup = $('popup');
    const { trip, selected } = store.state;
    if (!trip || !selected) {
      popup.classList.remove('on');
      return;
    }

    if (selected.type === 'wishlist') {
      const p = trip.places[selected.placeId];
      if (!p) {
        popup.classList.remove('on');
        return;
      }
      popup.style.setProperty('--c', '#b7791f');
      const q = encodeURIComponent(`${p.localName || p.name} ${p.address || ''}`.trim());
      const dayOpts = trip.days
        .map((d, i) => `<option value="${i}">${esc(d.date)} · ${esc(d.short)}</option>`)
        .join('');
      popup.innerHTML = `
        <div class="popup-handle" aria-hidden="true"></div>
        <button type="button" class="close" aria-label="关闭">×</button>
        <small>★ 候选池 · ${esc(p.category)}</small>
        <h3>${esc(p.name)}</h3>
        ${p.localName ? `<div class="kr">${esc(p.localName)}</div>` : ''}
        <p class="desc">${esc(p.note || '暂无备注')}</p>
        <div class="address">${esc(p.address || '无详细地址')}<br>${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</div>
        <div class="links">
          <a target="_blank" rel="noopener" href="https://maps.google.com/?q=${p.lat},${p.lng}">Google 地图 ↗</a>
          <a target="_blank" rel="noopener" href="https://map.naver.com/p/search/${q}">Naver ↗</a>
          <a target="_blank" rel="noopener" href="https://map.kakao.com/?q=${q}">Kakao ↗</a>
        </div>
        <div class="edit-row"><button type="button" class="driver-btn" data-driver>🚕 出示给司机 / 复制地址</button></div>
        ${
          trip.days.length
            ? `<div class="edit-row" style="align-items:center">
                <select id="popupAssignDay" style="padding:5px;border-radius:6px;border:1px solid #d7e0d6;font-size:11px">${dayOpts}</select>
                <button type="button" id="popupAssignBtn" style="background:#215f54;color:#fff;border-color:#215f54">＋ 排入当天</button>
                <button type="button" id="popupEditWishBtn">✎ 编辑</button>
              </div>`
            : ''
        }
      `;
      popup.querySelector('.close').onclick = () => store.setSelected(null);
      popup.querySelector('[data-driver]').onclick = () => openDriverModal(p);
      const assignBtn = popup.querySelector('#popupAssignBtn');
      if (assignBtn) {
        if (store.state.activeDay >= 0) popup.querySelector('#popupAssignDay').value = String(store.state.activeDay);
        assignBtn.onclick = () => {
          const di = Number(popup.querySelector('#popupAssignDay').value);
          store.commit((t) => {
            t.days[di].stops.push({
              uid: store.uid('s'),
              placeId: p.id,
              time: '待安排',
              note: p.note || '',
              optional: false,
              booking: 'none',
              cost: p.cost || 0,
              transit: null,
            });
            t.wishlist = (t.wishlist || []).filter((id) => id !== p.id);
          }, 'assign-from-popup');
          showToast(`已排入 ${trip.days[di].date}`);
          selectDay(di);
        };
      }
      const editWishBtn = popup.querySelector('#popupEditWishBtn');
      if (editWishBtn) {
        editWishBtn.addEventListener('click', () => {
          openEditModal({ type: 'wishlist', placeId: p.id });
        });
      }
      popup.classList.add('on');
      return;
    }

    const { dayIndex, stopIndex } = selected;
    const d = trip.days[dayIndex];
    const s = d && d.stops[stopIndex];
    const p = s && trip.places[s.placeId];
    if (!d || !s || !p) {
      popup.classList.remove('on');
      return;
    }

    popup.style.setProperty('--c', d.color);
    const q = encodeURIComponent(`${p.localName || p.name} ${p.address || ''}`.trim());
    const prev = getSegmentOrigin(d, stopIndex);
    let routeHtml = '';
    if (prev) {
      const info = routeFor(trip, prev, s);
      const pA = trip.places[prev.placeId];
      routeHtml = `
        <div class="route-popup">
          <strong>从 ${esc(pA && pA.name)} 出发 · ${esc(info.duration)}</strong>
          ${lineBadgeHtml(info.mode, esc)}
          <p style="margin:4px 0 0">${esc(info.detail)}</p>
        </div>
      `;
    }

    popup.innerHTML = `
      <div class="popup-handle" aria-hidden="true"></div>
      <button type="button" class="close" aria-label="关闭">×</button>
      <small>${esc(d.date)} · ${esc(s.time)} · ${esc(p.category)}${p.approximate ? ' · 近似点' : ''}</small>
      <h3>${esc(p.name)}</h3>
      ${p.localName ? `<div class="kr">${esc(p.localName)}</div>` : ''}
      <p class="desc">${esc(s.note || '')}${s.note && p.note ? ' · ' : ''}${esc(p.note || '')}</p>
      ${p.hours ? `<small style="display:block;margin-bottom:6px">营业时间：${esc(p.hours)}</small>` : ''}
      <div class="address">${esc(p.address || '无详细地址')}<br>${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</div>
      <div class="links">
        <a target="_blank" rel="noopener" href="https://maps.google.com/?q=${p.lat},${p.lng}">Google 地图 ↗</a>
        <a target="_blank" rel="noopener" href="https://map.naver.com/p/search/${q}">Naver ↗</a>
        <a target="_blank" rel="noopener" href="https://map.kakao.com/?q=${q}">Kakao ↗</a>
        ${p.url ? `<a target="_blank" rel="noopener" href="${esc(p.url)}">攻略/官网 ↗</a>` : ''}
      </div>
      <div class="edit-row"><button type="button" class="driver-btn" data-driver>🚕 出示给司机 / 复制地址</button></div>
      ${routeHtml}
      <div class="edit-row">
        <button type="button" data-act="up" ${stopIndex === 0 ? 'disabled' : ''}>↑ 提前</button>
        <button type="button" data-act="down" ${stopIndex === d.stops.length - 1 ? 'disabled' : ''}>↓ 推后</button>
        <button type="button" data-act="edit">✎ 完整编辑</button>
        ${prev ? '<button type="button" data-act="transit">⇢ 改交通</button>' : ''}
        <button type="button" data-act="delete">移除</button>
      </div>
    `;

    popup.querySelector('.close').onclick = () => store.setSelected(null);
    popup.querySelector('[data-driver]').onclick = () => openDriverModal(p);
    popup.querySelectorAll('[data-act]').forEach((btn) => {
      btn.onclick = () => handleStopAction(dayIndex, stopIndex, btn.dataset.act);
    });
    popup.classList.add('on');
  }

  function renderLegend() {
    const { trip, activeDay } = store.state;
    const activeDays = activeDay < 0 ? trip.days : [trip.days[activeDay]].filter(Boolean);
    $('legend').innerHTML =
      activeDays
        .map((d) => `<span><i style="--c:${esc(d.color)}"></i>${esc(d.date)} ${esc(d.short)}</span>`)
        .join('') +
      (showWishlistOnMap && trip.wishlist && trip.wishlist.length ? '<span>★ = 候选池</span>' : '') +
      '<span>虚线 = 备选/近似</span>';
  }

  function syncMap(shouldFit = false) {
    const { trip, activeDay, selected } = store.state;
    if (!trip) return;
    map.setData({ trip, day: activeDay, sel: selected, wishlistVisible: showWishlistOnMap });
    if (shouldFit) {
      const activeDays = activeDay < 0 ? trip.days : [trip.days[activeDay]].filter(Boolean);
      const places = activeDays
        .flatMap((d) => d.stops.filter((s) => !s.optional).map((s) => trip.places[s.placeId]))
        .filter(Boolean);
      if (!places.length && showWishlistOnMap && trip.wishlist && trip.wishlist.length) {
        for (const pid of trip.wishlist) {
          if (trip.places[pid]) places.push(trip.places[pid]);
        }
      }
      map.fitPlaces(places, trip.center, trip.defaultZoom);
    }
    renderLegend();
  }

  function renderAll(shouldFit = false) {
    renderTopbar();
    renderDaysNav();
    renderTimeline();
    renderWishlist();
    renderChecklistAndBudget();
    renderPopup();
    syncMap(shouldFit);
  }

  function selectDay(dayIdx) {
    store.setActiveDay(dayIdx);
    renderDaysNav();
    renderTimeline();
    renderPopup();
    syncMap(true);
  }

  function selectStop(dayIndex, stopIndex, panToMap = false) {
    const d = store.state.trip.days[dayIndex];
    const s = d && d.stops[stopIndex];
    if (!s) return;
    store.setSelected({ type: 'stop', dayIndex, stopIndex, uid: s.uid, placeId: s.placeId });
    if (panToMap) {
      if (isMobileView()) switchMobileTab('map');
      map.focusPlace(store.state.trip.places[s.placeId], 15);
    }
  }

  function selectWishlistPlace(placeId, panToMap = false) {
    const p = store.state.trip.places[placeId];
    if (!p) return;
    store.setSelected({ type: 'wishlist', placeId });
    if (panToMap) {
      if (isMobileView()) switchMobileTab('map');
      map.focusPlace(p, 15);
    }
  }

  function handleStopAction(di, ix, act) {
    if (act === 'up' && ix > 0) {
      store.commit((t) => {
        const arr = t.days[di].stops;
        [arr[ix - 1], arr[ix]] = [arr[ix], arr[ix - 1]];
      }, 'move-up');
      selectStop(di, ix - 1, false);
    } else if (act === 'down' && ix < store.state.trip.days[di].stops.length - 1) {
      store.commit((t) => {
        const arr = t.days[di].stops;
        [arr[ix + 1], arr[ix]] = [arr[ix], arr[ix + 1]];
      }, 'move-down');
      selectStop(di, ix + 1, false);
    } else if (act === 'delete') {
      store.commit((t) => {
        t.days[di].stops.splice(ix, 1);
      }, 'delete-stop');
      store.setSelected(null);
      showToast('已从当天移除（可点撤销恢复）');
    } else if (act === 'edit') {
      openEditModal({ type: 'stop', dayIndex: di, stopIndex: ix });
    } else if (act === 'transit') {
      openTransitModal(di, ix);
    }
  }

  /* ---------- Add Modal ---------- */
  function setAddMode(mode) {
    document.querySelectorAll('#addModeTabs .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === mode);
    });
    $('addSearchPane').classList.toggle('active', mode === 'search');
    $('addImportPane').classList.toggle('active', mode === 'import');
    $('addReusePane').classList.toggle('active', mode === 'reuse');
    if (mode === 'reuse') renderReuseList();
  }

  function refreshAddTargets(defaultToWishlist = false) {
    const { trip, activeDay } = store.state;
    const sel = $('addTargetDay');
    sel.innerHTML = '<option value="wishlist">★ 先加入候选池（稍后再排）</option>';
    trip.days.forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = `${d.date} · ${d.short}`;
      sel.append(opt);
    });
    if (defaultToWishlist || !trip.days.length) {
      sel.value = 'wishlist';
    } else {
      sel.value = String(activeDay >= 0 ? activeDay : 0);
    }
    refreshAddAfter();
  }

  function refreshAddAfter() {
    const val = $('addTargetDay').value;
    const isWish = val === 'wishlist';
    $('addAfterWrap').style.display = isWish ? 'none' : '';
    $('addOptionalWrap').style.display = isWish ? 'none' : '';
    if (isWish) return;

    const d = store.state.trip.days[Number(val)];
    const after = $('addAfterIdx');
    after.innerHTML = '<option value="-1">当天第一站之前</option>';
    if (d) {
      d.stops.forEach((s, idx) => {
        const p = store.state.trip.places[s.placeId];
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = `${idx + 1}. ${(p && p.name) || s.placeId} (${s.time})`;
        after.append(opt);
      });
      after.value = String(d.stops.length - 1);
    }
  }

  function fillAddForm(place) {
    addDraftChoice = place;
    $('addName').value = place.name || '';
    $('addLocalName').value = place.localName || '';
    if (place.category) $('addCategory').value = place.category;
    $('addAddress').value = place.address || '';
    $('addLat').value = Number.isFinite(place.lat) ? place.lat.toFixed(6) : '';
    $('addLng').value = Number.isFinite(place.lng) ? place.lng.toFixed(6) : '';
    if (place.note) $('addNote').value = place.note;
  }

  function openAddModal({ mode = 'search', prefill = null, toWishlist = false } = {}) {
    setAddMode(mode);
    refreshAddTargets(toWishlist);
    $('placeQuery').value = '';
    $('searchResults').innerHTML = '';
    $('searchMsg').textContent = store.state.isLocalServer
      ? '本地代理搜索已就绪（按当前地图视野智能优先）；也可右键/长按地图直接取点。'
      : '在线搜索已就绪（Photon + Nominatim 自动切换）。';
    $('smartImportText').value = '';
    $('importMsg').textContent = '';
    $('importPreview').innerHTML = '';
    $('batchAddBtn').hidden = true;
    parsedImportList = [];

    $('addName').value = '';
    $('addLocalName').value = '';
    $('addCategory').value = '景点';
    $('addAddress').value = '';
    $('addLat').value = '';
    $('addLng').value = '';
    $('addTime').value = '';
    $('addCost').value = '';
    $('addNote').value = '';
    $('addOptional').checked = false;
    addDraftChoice = null;

    if (prefill) fillAddForm(prefill);
    openModal('addModal');
    if (mode === 'search' && !prefill) {
      setTimeout(() => $('placeQuery').focus(), 40);
    }
  }

  function renderSearchList(container, items, onChoose) {
    container.innerHTML = '';
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'search-result';
      btn.innerHTML = `<strong>${esc(item.name)}</strong><small>${esc(item.address || '')}</small><small>${esc(item.source || '')} · ${item.lat.toFixed(5)}, ${item.lng.toFixed(5)}</small>`;
      btn.onclick = () => {
        container.querySelectorAll('.search-result').forEach((x) => x.classList.remove('chosen'));
        btn.classList.add('chosen');
        onChoose(item);
      };
      container.append(btn);
    }
  }

  function renderReuseList() {
    const q = $('reuseFilterInput').value.trim().toLowerCase();
    const list = Object.values(store.state.trip.places)
      .filter(
        (p) =>
          !q ||
          [p.name, p.localName, p.address, p.category].some((v) =>
            String(v || '').toLowerCase().includes(q)
          )
      )
      .map((p) => ({
        id: p.id,
        name: p.name,
        localName: p.localName,
        category: p.category,
        address: p.address,
        lat: p.lat,
        lng: p.lng,
        note: p.note,
        source: '已保存地点',
      }));
    renderSearchList($('reuseList'), list, (item) => {
      fillAddForm(item);
      showToast('已填入地点，请确认目标日期后保存');
    });
  }

  function startMapPick(target) {
    pickContext = { target };
    if (target === 'add') closeModal('addModal');
    else if (target === 'edit') closeModal('editStopModal');
    if (isMobileView()) switchMobileTab('map');
    map.setPicking(true);
    $('pickBanner').hidden = false;
  }

  function cancelMapPick() {
    const prev = pickContext;
    pickContext = null;
    map.setPicking(false);
    $('pickBanner').hidden = true;
    if (prev && prev.target === 'add') openModal('addModal');
    else if (prev && prev.target === 'edit') openModal('editStopModal');
  }

  /* ---------- Edit Stop / Place Modal ---------- */
  function openEditModal(target) {
    editingTarget = target;
    const { trip } = store.state;
    const isStop = target.type === 'stop';
    $('editScheduleSection').style.display = isStop ? '' : 'none';

    let place = null;
    if (isStop) {
      const d = trip.days[target.dayIndex];
      const s = d && d.stops[target.stopIndex];
      if (!s) return;
      place = trip.places[s.placeId];
      const daySel = $('editDayIdx');
      daySel.innerHTML = '';
      trip.days.forEach((dayItem, i) => {
        const opt = document.createElement('option');
        opt.value = String(i);
        opt.textContent = `${dayItem.date} · ${dayItem.short}`;
        daySel.append(opt);
      });
      daySel.value = String(target.dayIndex);
      $('editBooking').value = s.booking || 'none';
      $('editTime').value = s.time || '';
      $('editStopCost').value = s.cost ? String(s.cost) : '';
      $('editStopNote').value = s.note || '';
      $('editOptional').checked = Boolean(s.optional);
      $('editDeleteBtn').textContent = '移除此站';
    } else {
      place = trip.places[target.placeId];
      $('editDeleteBtn').textContent = '从候选池移除';
    }

    if (!place) return;
    $('editPlaceName').value = place.name || '';
    $('editPlaceLocal').value = place.localName || '';
    $('editPlaceCategory').value = place.category || '景点';
    $('editPlaceAddress').value = place.address || '';
    $('editPlaceLat').value = place.lat.toFixed(6);
    $('editPlaceLng').value = place.lng.toFixed(6);
    $('editPlaceHours').value = place.hours || '';
    $('editPlaceUrl').value = place.url || '';
    $('editPlaceNote').value = place.note || '';

    openModal('editStopModal');
  }

  /* ---------- Transit Modal ---------- */
  function openTransitModal(di, ix) {
    transitTarget = { dayIndex: di, stopIndex: ix };
    const { trip } = store.state;
    const d = trip.days[di];
    const s = d.stops[ix];
    const prev = getSegmentOrigin(d, ix);
    const info = routeFor(trip, prev, s);

    const pA = prev ? trip.places[prev.placeId] : null;
    const pB = trip.places[s.placeId];
    $('transitRouteLabel').textContent = `${(pA && pA.name) || '上一站'} → ${(pB && pB.name) || '本站'}`;
    $('transitMode').value = info.mode || '';
    $('transitDuration').value = info.duration || '';
    $('transitDetail').value = info.detail || '';
    $('resetTransitBtn').style.display = s.transit ? '' : 'none';
    openModal('transitModal');
  }

  /* ---------- Day Modal ---------- */
  function openDayModal(mode) {
    dayModalMode = mode;
    const { trip, activeDay } = store.state;
    if (mode === 'new') {
      $('dayModalTitle').textContent = '新增一天行程';
      $('dayDateInput').value = `Day ${trip.days.length + 1}`;
      $('dayWeekInput').value = '';
      $('dayShortInput').value = `第 ${trip.days.length + 1} 天`;
      const lastIso = [...trip.days].reverse().map((x) => x.isoDate).find(Boolean);
      const nextIso = lastIso ? isoAddDays(lastIso, 1) : '';
      $('dayIsoInput').value = nextIso;
      if (nextIso) {
        $('dayDateInput').value = isoToLabel(nextIso);
        $('dayWeekInput').value = weekdayCN(nextIso);
      }
      $('dayColorInput').value = store.nextDayColor(trip.days.length);
      $('dayTitleInput').value = `第 ${trip.days.length + 1} 天行程`;
      $('daySummaryInput').value = '';
      $('deleteDayBtn').style.display = 'none';
    } else {
      const d = trip.days[activeDay];
      if (!d) return;
      $('dayModalTitle').textContent = '编辑当天信息';
      $('dayDateInput').value = d.date;
      $('dayWeekInput').value = d.week;
      $('dayIsoInput').value = d.isoDate || '';
      $('dayShortInput').value = d.short;
      $('dayColorInput').value = d.color;
      $('dayTitleInput').value = d.title;
      $('daySummaryInput').value = d.summary;
      $('deleteDayBtn').style.display = trip.days.length > 1 ? '' : 'none';
    }
    openModal('dayModal');
  }

  /* ---------- Trip Modal ---------- */
  function openTripModal(mode) {
    tripModalMode = mode;
    const { trip, tripsIndex } = store.state;
    if (mode === 'new') {
      $('tripModalTitle').textContent = '新建旅行计划';
      $('tripTitleInput').value = '';
      $('tripSubtitleInput').value = '';
      $('tripKickerInput').value = 'NEW TRIP';
      $('tripCityInput').value = '';
      $('tripCurrencyInput').value = 'CNY';
      $('tripDaysCountInput').value = '4';
      $('tripLatInput').value = '35.6812';
      $('tripLngInput').value = '139.7671';
      $('tripUseSeoulRail').checked = false;
      $('tripDaysCountWrap').style.display = '';
      $('tripStartWrap').style.display = '';
      $('tripStartInput').value = '';
      $('deleteTripBtn').style.display = 'none';
    } else {
      $('tripModalTitle').textContent = '编辑旅程设置';
      $('tripTitleInput').value = trip.title;
      $('tripSubtitleInput').value = trip.subtitle;
      $('tripKickerInput').value = trip.kicker;
      $('tripCityInput').value = trip.city;
      $('tripCurrencyInput').value = trip.currency;
      $('tripLatInput').value = String(trip.center[0]);
      $('tripLngInput').value = String(trip.center[1]);
      $('tripUseSeoulRail').checked = Boolean(trip.useSeoulRail);
      $('tripDaysCountWrap').style.display = 'none';
      $('tripStartWrap').style.display = 'none';
      $('deleteTripBtn').style.display = tripsIndex.trips.length > 1 ? '' : 'none';
    }
    openModal('tripModal');
  }

  /* ---------- Data Modal ---------- */
  /* ---------- Cloud sync modal ---------- */
  function cloudFormConfig() {
    const raw = readRawCloudConfig() || {};
    return {
      repo: $('cloudRepo').value.trim(),
      token: $('cloudToken').value.trim() || raw.token || '',
      nickname: $('cloudNick').value.trim(),
      enabled: true,
    };
  }

  function renderCloudInfo() {
    const c = store.state.cloud;
    const el = $('cloudInfo');
    const on = c.enabled;
    $('cloudActions').hidden = !on;
    $('cloudDisableBtn').hidden = !on;
    if (!on) {
      el.innerHTML = '<b>云同步：未启用</b><br>填写下方信息并“保存并启用”后，手机和电脑会同步同一份行程。';
      return;
    }
    const label = {
      synced: '已同步',
      pending: '有修改待同步',
      syncing: '同步中',
      offline: '离线（联网后自动同步）',
      error: '同步失败',
      off: '未连接',
    }[c.status] || c.status;
    el.innerHTML =
      `<b>云同步：已启用 · ${esc(label)}</b><br>仓库：<code>${esc(c.cfg.repo)}</code> · 昵称：${esc(c.cfg.nickname || '未设置')}` +
      (store.state.saveMessage ? `<br>${esc(store.state.saveMessage)}` : '') +
      (c.emptyCloud ? '<br><b>云端还没有行程，请点“上传当前行程到云端”。</b>' : '') +
      (!c.active && !c.emptyCloud ? '<br>当前行程还没有在云端，可点“上传当前行程到云端”。' : '');
  }

  function openCloudModal() {
    const raw = readRawCloudConfig() || {};
    $('cloudRepo').value = raw.repo || DEFAULT_REPO;
    $('cloudToken').value = '';
    $('cloudToken').placeholder = raw.token ? '已保存（留空表示不修改）' : 'github_pat_…';
    $('cloudNick').value = raw.nickname || '';
    $('cloudMsg').textContent = '';
    $('cloudHistoryList').innerHTML = '';
    renderCloudInfo();
    openModal('cloudModal');
  }

  function bindCloudEvents() {
    const msg = (t) => {
      $('cloudMsg').textContent = t;
    };

    $('cloudTestBtn').onclick = async () => {
      const cfg = cloudFormConfig();
      if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) return msg('仓库名格式应为 用户名/仓库名');
      if (!cfg.token) return msg('请填写 Token');
      msg('正在测试连接…');
      try {
        const r = await cloudTest(cfg);
        msg(
          r.private
            ? `✅ 连接成功：${r.fullName}（私有仓库）`
            : `⚠ 连接成功，但 ${r.fullName} 是公开仓库！行程会被所有人看到，请在 GitHub 中改为 Private。`
        );
      } catch (err) {
        msg(`❌ ${err.message}`);
      }
    };

    $('cloudSaveBtn').onclick = async () => {
      const cfg = cloudFormConfig();
      if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) return msg('仓库名格式应为 用户名/仓库名');
      if (!cfg.token) return msg('请填写 Token');
      msg('正在连接并加载云端行程…');
      try {
        const r = await cloudTest(cfg);
        if (!r.private && !window.confirm('该仓库是公开的，行程会被所有人看到。仍要启用吗？')) {
          return msg('已取消');
        }
        await store.enableCloud(cfg);
        await preloadRoutingForTrip(store.state.trip);
        $('cloudToken').value = '';
        renderAll(true);
        renderCloudInfo();
        msg('✅ 已启用云同步');
      } catch (err) {
        msg(`❌ ${err.message}`);
      }
    };

    $('cloudSyncNowBtn').onclick = async () => {
      msg('正在同步…');
      await store.cloudSyncNow();
      renderCloudInfo();
      msg(store.state.saveMessage || '完成');
    };

    $('cloudUploadBtn').onclick = async () => {
      msg('正在上传…');
      try {
        await store.uploadTripToCloud(false);
      } catch (err) {
        if (err.kind === 'exists') {
          if (!window.confirm(`${err.message}。要用本机当前内容覆盖云端吗？（云端的旧版本仍可在历史版本中找回）`)) {
            return msg('已取消上传');
          }
          try {
            await store.uploadTripToCloud(true);
          } catch (e2) {
            return msg(`❌ ${e2.message}`);
          }
        } else {
          return msg(`❌ ${err.message}`);
        }
      }
      renderCloudInfo();
      msg('✅ 已上传到云端');
    };

    $('cloudHistoryBtn').onclick = async () => {
      const box = $('cloudHistoryList');
      box.innerHTML = '';
      msg('正在读取历史版本…');
      try {
        const list = await store.listCloudHistory();
        msg(list.length ? `最近 ${list.length} 个版本（点“恢复”会把行程换成该版本，且可撤销）` : '没有历史记录');
        list.forEach((h) => {
          const row = document.createElement('div');
          row.className = 'ref-row';
          const when = h.date ? new Date(h.date).toLocaleString() : '';
          row.innerHTML = `<span>${esc(when)} · ${esc(h.message.split('\n')[0])}</span><button type="button" class="btn-secondary">恢复</button>`;
          row.querySelector('button').onclick = async () => {
            if (!window.confirm('用这个历史版本替换当前行程吗？')) return;
            try {
              await store.restoreCloudVersion(h.sha);
              closeModal('cloudModal');
              showToast('已恢复到该历史版本（可点“撤销”回退）');
            } catch (err) {
              msg(`❌ ${err.message}`);
            }
          };
          box.append(row);
        });
      } catch (err) {
        msg(`❌ ${err.message}`);
      }
    };

    $('cloudDisableBtn').onclick = async () => {
      if (!window.confirm('关闭云同步？本机会回到普通模式（云端数据不会被删除，可随时重新启用）。')) return;
      await store.disableCloud();
      renderAll(true);
      renderCloudInfo();
      msg('已关闭云同步');
    };

    $('cloudOpenDataBtn').onclick = () => {
      closeModal('cloudModal');
      openDataModal();
    };
  }

  function openDataModal() {
    const { isLocalServer, hasLocalDraft, trip } = store.state;
    $('dataModeInfo').innerHTML = isLocalServer
      ? `<b>当前模式：本地编辑服务（自动写入磁盘）</b><br>您的每次修改都会自动保存到 <code>data/trips/${esc(trip.id)}.json</code>，推送代码即可同步到线上页面。`
      : `<b>当前模式：线上静态模式（浏览器存储）</b><br>所有改动已暂存到当前浏览器 <code>localStorage</code>。若要永久更新线上版本，请导出 JSON 替换项目中的 <code>data/trips/${esc(trip.id)}.json</code>。`;
    $('resetPublishedBtn').hidden = !(!isLocalServer && hasLocalDraft && store.state.publishedSnapshot);
    openModal('dataModal');
  }

  function openDriverModal(p) {
    const name = p.localName || p.name;
    const addr = p.address || `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
    $('driverName').textContent = name;
    $('driverAddr').textContent = addr;
    $('driverSub').textContent = p.localName && p.localName !== p.name ? p.name : '';
    driverText = [name, addr].filter(Boolean).join('\n');
    openModal('driverModal');
  }

  function locateMe() {
    if (!navigator.geolocation) {
      showToast('当前浏览器不支持定位');
      return;
    }
    if (!window.isSecureContext) {
      showToast('定位需要 HTTPS 或 localhost 访问（线上部署后即可用）', 4200);
      return;
    }
    showToast('正在获取位置…');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const loc = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
        map.setUserLocation(loc);
        if (isMobileView()) switchMobileTab('map');
        map.focusPlace(loc, 15);

        const { trip, activeDay } = store.state;
        const ids = new Set();
        const days = activeDay >= 0 ? [trip.days[activeDay]] : trip.days;
        days.forEach((d) => d && d.stops.forEach((s) => ids.add(s.placeId)));
        (trip.wishlist || []).forEach((id) => ids.add(id));
        const nearest = [...ids]
          .map((id) => trip.places[id])
          .filter(Boolean)
          .map((p) => ({ p, km: haversineKm([loc.lat, loc.lng], [p.lat, p.lng]) }))
          .sort((a, b) => a.km - b.km)[0];
        showToast(
          nearest ? `离你最近：${nearest.p.name}（${fmtDist(nearest.km)}）` : '已定位到你的位置',
          4200
        );
      },
      (err) => {
        showToast(err.code === 1 ? '定位被拒绝，请在浏览器设置中允许位置权限' : '暂时无法获取位置，请稍后重试', 4200);
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
    );
  }

  function focusToday() {
    const { trip } = store.state;
    if (!trip) return false;
    const t = todayIso();
    const idx = trip.days.findIndex((d) => d.isoDate === t);
    if (idx < 0) return false;
    selectDay(idx);
    if (isMobileView()) switchMobileTab('timeline');
    requestAnimationFrame(() => {
      const el = document.querySelector('.stop-row.next-stop');
      if (el) el.scrollIntoView({ block: 'center' });
    });
    return true;
  }

  function initTimelineDragSort() {
    const list = $('timelineList');
    let session = null;
    let suppressClick = false;
    let scrollRaf = 0;

    function clearDropMarks() {
      list.querySelectorAll('.drop-before,.drop-after').forEach((el) => {
        el.classList.remove('drop-before', 'drop-after');
      });
    }

    function stopAutoScroll() {
      if (scrollRaf) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = 0;
      }
    }

    function stepAutoScroll() {
      if (!session || !session.active) {
        scrollRaf = 0;
        return;
      }
      const rect = list.getBoundingClientRect();
      const y = session.lastY;
      let delta = 0;
      if (y < rect.top + 52) delta = -7;
      else if (y > rect.bottom - 52) delta = 7;
      if (delta !== 0) {
        list.scrollTop += delta;
        updateDropTarget(y);
      }
      scrollRaf = requestAnimationFrame(stepAutoScroll);
    }

    function updateDropTarget(clientY) {
      if (!session || !session.active) return;
      clearDropMarks();
      const rows = [...list.querySelectorAll('.stop-row')];
      let target = null;
      for (const r of rows) {
        if (r === session.row) continue;
        const b = r.getBoundingClientRect();
        const mid = b.top + b.height / 2;
        if (clientY < mid) {
          target = { row: r, pos: 'before' };
          break;
        }
        target = { row: r, pos: 'after' };
      }
      session.dropTarget = target;
      if (target) {
        target.row.classList.add(target.pos === 'before' ? 'drop-before' : 'drop-after');
      }
    }

    function cleanup() {
      if (!session) return;
      clearTimeout(session.timer);
      stopAutoScroll();
      clearDropMarks();
      list.classList.remove('is-sorting');
      session.row.classList.remove('is-dragging');
      if (session.ghost) session.ghost.remove();
      session = null;
    }

    function activateDrag() {
      if (!session || session.active) return;
      session.active = true;
      suppressClick = true;
      if (navigator.vibrate) navigator.vibrate(18);
      list.classList.add('is-sorting');
      session.row.classList.add('is-dragging');
      const rect = session.row.getBoundingClientRect();
      const title = (session.row.querySelector('strong') && session.row.querySelector('strong').textContent) || '调整顺序';
      const ghost = document.createElement('div');
      ghost.className = 'drag-ghost';
      ghost.textContent = '↕ ' + title;
      ghost.style.width = `${rect.width}px`;
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${session.lastY - 24}px`;
      if (document.body && document.body.append) document.body.append(ghost);
      session.ghost = ghost;
      updateDropTarget(session.lastY);
      scrollRaf = requestAnimationFrame(stepAutoScroll);
    }

    list.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      if (e.target.closest('[data-quick-edit]')) return;
      const row = e.target.closest('.stop-row');
      if (!row) return;
      const onHandle = Boolean(e.target.closest('.drag-handle'));
      cleanup();
      session = {
        pointerId: e.pointerId,
        row,
        startX: e.clientX,
        startY: e.clientY,
        lastY: e.clientY,
        active: false,
        ghost: null,
        dropTarget: null,
        timer: setTimeout(activateDrag, onHandle ? 90 : 320),
      };
    });

    window.addEventListener('pointermove', (e) => {
      if (!session || e.pointerId !== session.pointerId) return;
      session.lastY = e.clientY;
      if (!session.active) {
        if (Math.hypot(e.clientX - session.startX, e.clientY - session.startY) > 8) {
          cleanup();
        }
        return;
      }
      e.preventDefault();
      if (session.ghost) {
        session.ghost.style.top = `${e.clientY - 24}px`;
      }
      updateDropTarget(e.clientY);
    }, { passive: false });

    function finishDrag(e) {
      if (!session || e.pointerId !== session.pointerId) return;
      const cur = session;
      const wasActive = cur.active;
      const drop = cur.dropTarget;
      cleanup();
      if (wasActive) {
        setTimeout(() => {
          suppressClick = false;
        }, 60);
        if (drop && drop.row !== cur.row) {
          const fromDi = Number(cur.row.dataset.di);
          const fromIx = Number(cur.row.dataset.ix);
          const toDi = Number(drop.row.dataset.di);
          let toIx = Number(drop.row.dataset.ix) + (drop.pos === 'after' ? 1 : 0);
          if (fromDi === toDi && fromIx < toIx) toIx -= 1;
          if (fromDi !== toDi || fromIx !== toIx) {
            store.commit((t) => {
              const moved = t.days[fromDi] && t.days[fromDi].stops.splice(fromIx, 1)[0];
              if (!moved || !t.days[toDi]) return;
              const safeIx = Math.max(0, Math.min(t.days[toDi].stops.length, toIx));
              t.days[toDi].stops.splice(safeIx, 0, moved);
            }, 'reorder');
            showToast(fromDi === toDi ? '已调整顺序' : '已跨天移动站点');
          }
        }
      }
    }

    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);

    list.addEventListener(
      'click',
      (e) => {
        if (suppressClick) {
          e.stopPropagation();
          e.preventDefault();
        }
      },
      true
    );
  }

  function initPopupSwipeClose() {
    const popup = $('popup');
    let startY = null;
    popup.addEventListener('touchstart', (e) => {
      if (!popup.classList.contains('on') || e.touches.length !== 1) return;
      if (popup.scrollTop <= 2 || e.target.closest('.popup-handle')) {
        startY = e.touches[0].clientY;
      } else {
        startY = null;
      }
    }, { passive: true });
    popup.addEventListener('touchmove', (e) => {
      if (startY === null || e.touches.length !== 1) return;
      const dy = e.touches[0].clientY - startY;
      if (dy > 62) {
        startY = null;
        store.setSelected(null);
      }
    }, { passive: true });
    popup.addEventListener('touchend', () => {
      startY = null;
    });
  }

  function bindEvents() {
    if (document.body && document.body.dataset) {
      document.body.dataset.mobileTab = $('workspace').dataset.mobileTab || 'timeline';
    }
    initTimelineDragSort();
    initPopupSwipeClose();

    // Tabs
    document.querySelectorAll('.side-tab').forEach((btn) => {
      btn.onclick = () => switchSidebarTab(btn.dataset.tab);
    });
    document.querySelectorAll('.m-tab').forEach((btn) => {
      btn.onclick = () => switchMobileTab(btn.dataset.mtab);
    });
    $('mobileAddFab').onclick = () => {
      const tab = $('workspace').dataset.mobileTab || 'timeline';
      openAddModal({ mode: 'search', toWishlist: tab === 'wishlist' });
    };

    // Topbar
    $('tripSelect').onchange = async (e) => {
      await store.loadTrip(e.target.value);
      await preloadRoutingForTrip(store.state.trip);
      renderAll(true);
      focusToday();
    };
    $('conflictRestoreBtn').onclick = () => {
      if (store.restoreConflictDraft()) showToast('已恢复你的本机修改');
      else showToast('没有找到可恢复的草稿');
    };
    $('conflictDismissBtn').onclick = () => {
      store.dismissConflict();
      showToast('已放弃旧的本机修改');
    };
    $('tripCountdown').onclick = () => {
      if (!focusToday()) showToast('还没到出发日期');
    };
    $('dayIsoInput').onchange = () => {
      const v = $('dayIsoInput').value;
      if (v) {
        $('dayDateInput').value = isoToLabel(v);
        $('dayWeekInput').value = weekdayCN(v);
      }
    };
    $('locateBtn').onclick = locateMe;
    $('toggleSidebarBtn').onclick = () => {
      if (document.body && document.body.classList) {
        document.body.classList.toggle('sidebar-collapsed');
        requestAnimationFrame(() => map.render());
        setTimeout(() => map.render(), 230);
      }
    };
    $('driverCopyBtn').onclick = async () => {
      showToast((await copyText(driverText)) ? '已复制店名和地址' : '复制失败，请长按文字手动复制');
    };
    $('newTripBtn').onclick = () => openTripModal('new');
    $('editTripBtn').onclick = () => openTripModal('edit');
    $('undoBtn').onclick = () => {
      if (store.undo()) showToast('已撤销上一步');
    };
    $('redoBtn').onclick = () => {
      if (store.redo()) showToast('已重做');
    };
    $('syncBtn').onclick = () => (store.state.cloud.enabled ? openCloudModal() : openDataModal());
    $('openCloudBtn').onclick = () => {
      closeModal('dataModal');
      openCloudModal();
    };
    bindCloudEvents();

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (pickContext) cancelMapPick();
        document.querySelectorAll('.modal-backdrop.open').forEach((m) => closeModal(m.id));
      }
      if ((e.ctrlKey || e.metaKey) && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement && document.activeElement.tagName)) {
        if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
          e.preventDefault();
          if (store.undo()) showToast('已撤销');
        } else if (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey)) {
          e.preventDefault();
          if (store.redo()) showToast('已重做');
        }
      }
    });

    // Timeline toolbar
    $('addBtn').onclick = () => openAddModal({ mode: 'search' });
    $('reuseBtn').onclick = () => openAddModal({ mode: 'reuse' });
    $('editDayBtn').onclick = () => openDayModal('edit');

    // Wishlist toolbar & filters
    $('addWishBtn').onclick = () => openAddModal({ mode: 'search', toWishlist: true });
    $('batchWishBtn').onclick = () => openAddModal({ mode: 'import', toWishlist: true });
    $('wishSearch').oninput = renderWishlist;
    $('wishCategory').onchange = renderWishlist;

    // Checklist & References
    $('newCheckForm').onsubmit = (e) => {
      e.preventDefault();
      const text = $('newCheckInput').value.trim();
      if (!text) return;
      store.commit((t) => {
        t.checklist.push({ id: store.uid('c'), text, done: false });
      }, 'add-check');
      $('newCheckInput').value = '';
    };
    $('newRefForm').onsubmit = (e) => {
      e.preventDefault();
      const label = $('newRefLabel').value.trim();
      const url = $('newRefUrl').value.trim();
      if (!label || !url) return;
      store.commit((t) => {
        t.references.push({ label, url });
      }, 'add-ref');
      $('newRefLabel').value = '';
      $('newRefUrl').value = '';
    };

    // Map toolbar
    $('zoomInBtn').onclick = () => map.zoomBy(0.8);
    $('zoomOutBtn').onclick = () => map.zoomBy(-0.8);
    $('fitBtn').onclick = () => syncMap(true);
    $('toggleWishMapBtn').onclick = () => {
      showWishlistOnMap = !showWishlistOnMap;
      $('toggleWishMapBtn').classList.toggle('active', showWishlistOnMap);
      syncMap(false);
    };
    $('quickAddMapBtn').onclick = () => startMapPick('add');
    $('cancelPickBtn').onclick = cancelMapPick;

    const bmSel = $('basemapSelect');
    for (const bm of map.getBasemaps()) {
      const opt = document.createElement('option');
      opt.value = bm.id;
      opt.textContent = bm.label;
      bmSel.append(opt);
    }
    bmSel.value = map.getBasemap();
    bmSel.onchange = () => map.setBasemap(bmSel.value);

    // Modal close buttons & backdrop click
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.onclick = () => closeModal(btn.dataset.close);
    });
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) closeModal(bd.id);
      });
    });

    // Add modal interactions
    document.querySelectorAll('#addModeTabs .seg-btn').forEach((btn) => {
      btn.onclick = () => setAddMode(btn.dataset.mode);
    });
    $('addTargetDay').onchange = refreshAddAfter;
    $('reuseFilterInput').oninput = renderReuseList;
    $('mapPickBtn').onclick = () => startMapPick('add');
    $('editPickMapBtn').onclick = () => startMapPick('edit');

    $('searchNaverBtn').onclick = () => {
      const q = $('placeQuery').value.trim() || store.state.trip.city || '서울';
      window.open(`https://map.naver.com/p/search/${encodeURIComponent(q)}`, '_blank', 'noopener');
    };
    $('searchGoogleBtn').onclick = () => {
      const q = $('placeQuery').value.trim() || store.state.trip.city || '';
      window.open(`https://www.google.com/maps/search/${encodeURIComponent(q)}`, '_blank', 'noopener');
    };

    $('searchForm').onsubmit = async (e) => {
      e.preventDefault();
      const q = $('placeQuery').value.trim();
      if (!q) return;
      abortActiveSearch();
      const locals = searchLocalPlaces(store.state.trip.places, q);
      renderSearchList($('searchResults'), locals, (p) => {
        fillAddForm(p);
        $('searchMsg').textContent = '已选择已有地点，确认目标后点击保存。';
      });

      $('searchBtn').disabled = true;
      $('searchMsg').textContent = '正在搜索…';
      try {
        const online = await searchOnlinePlaces(q, {
          isLocalServer: store.state.isLocalServer,
          mapCenter: map.getCenter(),
          mapBounds: map.getBounds(),
          restrictToView: $('restrictViewCheck').checked,
        });
        const merged = [...locals, ...online];
        renderSearchList($('searchResults'), merged, (p) => {
          fillAddForm(p);
          $('searchMsg').textContent = '已选中地点，可补充时间备注后保存。';
        });
        $('searchMsg').textContent = online.length
          ? `找到 ${online.length} 个在线结果${locals.length ? `（及 ${locals.length} 个本地已有地点）` : ''}，点击一条即可自动填入。`
          : '未找到匹配结果。开源地图对部分韩国小店名未收录，可尝试只输入道路门牌（如 동교로27길 29）、点「Naver ↗」查到坐标/地址后粘贴回来，或直接地图选点。';
      } catch (err) {
        $('searchMsg').textContent = `在线搜索失败（${err.message}），可使用「智能粘贴」或「在地图选点」。`;
      } finally {
        $('searchBtn').disabled = false;
      }
    };

    $('parseSmartBtn').onclick = () => {
      const text = $('smartImportText').value;
      const items = parseSmartInput(text, $('addName').value.trim() || '导入地点');
      parsedImportList = items;
      if (!items.length) {
        $('importMsg').textContent = '未能识别坐标。支持 Google/Naver 链接、经纬度（37.55,126.92）、JSON 或多行「名称 | 纬度,经度 | 分类 | 备注」。';
        $('importPreview').innerHTML = '';
        $('batchAddBtn').hidden = true;
        return;
      }
      $('importMsg').textContent = `成功识别 ${items.length} 个地点！点击单条可单独填入下方表单，或点「一键全部导入」。`;
      $('batchAddBtn').hidden = items.length < 1;
      renderSearchList($('importPreview'), items, (p) => {
        fillAddForm(p);
        showToast('已填入下方表单');
      });
      if (items.length === 1) fillAddForm(items[0]);
    };

    $('batchAddBtn').onclick = () => {
      if (!parsedImportList.length) return;
      const targetVal = $('addTargetDay').value;
      const afterIdx = Number($('addAfterIdx').value);
      const count = parsedImportList.length;
      store.commit((t) => {
        let insertAt = afterIdx + 1;
        for (const item of parsedImportList) {
          const pid = store.uid('p');
          t.places[pid] = {
            id: pid,
            name: item.name,
            localName: '',
            lat: item.lat,
            lng: item.lng,
            address: item.address || '',
            category: item.category || '景点',
            note: item.note || '',
            approximate: false,
            url: '',
            hours: '',
            cost: 0,
          };
          if (targetVal === 'wishlist') {
            t.wishlist.push(pid);
          } else {
            const di = Number(targetVal);
            if (t.days[di]) t.days[di].stops.splice(insertAt++, 0, {
              uid: store.uid('s'),
              placeId: pid,
              time: '待安排',
              note: item.note || '',
              optional: $('addOptional').checked,
              booking: 'none',
              cost: 0,
              transit: null,
            });
          }
        }
      }, 'batch-import');
      closeModal('addModal');
      showToast(`已批量导入 ${count} 个地点`);
    };

    $('addPlaceForm').onsubmit = (e) => {
      e.preventDefault();
      const name = $('addName').value.trim();
      const lat = Number($('addLat').value);
      const lng = Number($('addLng').value);
      if (!name || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) >= 90 || Math.abs(lng) > 180) {
        showToast('请填写有效名称和经纬度');
        return;
      }

      const targetVal = $('addTargetDay').value;
      const afterIdx = Number($('addAfterIdx').value);
      const localName = $('addLocalName').value.trim();
      const category = $('addCategory').value;
      const address = $('addAddress').value.trim();
      const time = $('addTime').value.trim() || '待安排';
      const cost = Number($('addCost').value) || 0;
      const note = $('addNote').value.trim();
      const optional = $('addOptional').checked;

      let addedStopTarget = null;
      let addedWishId = null;

      store.commit((t) => {
        let pid = addDraftChoice && addDraftChoice.id;
        const existing = pid && t.places[pid];
        if (
          !existing ||
          existing.name !== name ||
          Math.abs(existing.lat - lat) > 0.00001 ||
          Math.abs(existing.lng - lng) > 0.00001
        ) {
          pid = store.uid('p');
          t.places[pid] = {
            id: pid,
            name,
            localName,
            lat,
            lng,
            address: address || name,
            category,
            note,
            approximate: Boolean(addDraftChoice && addDraftChoice.source === '地图选点'),
            url: '',
            hours: '',
            cost,
          };
        }

        if (targetVal === 'wishlist') {
          if (!t.wishlist.includes(pid)) t.wishlist.push(pid);
          addedWishId = pid;
        } else {
          const di = Number(targetVal);
          const ix = Math.max(0, Math.min(t.days[di].stops.length, afterIdx + 1));
          const stopObj = {
            uid: store.uid('s'),
            placeId: pid,
            time,
            note,
            optional,
            booking: 'none',
            cost,
            transit: null,
          };
          t.days[di].stops.splice(ix, 0, stopObj);
          addedStopTarget = { di, ix, uid: stopObj.uid, pid };
        }
      }, 'add-place');

      closeModal('addModal');
      if (addedWishId) {
        selectWishlistPlace(addedWishId, true);
        showToast('已收藏到候选池');
      } else if (addedStopTarget) {
        if (store.state.activeDay !== addedStopTarget.di && store.state.activeDay >= 0) {
          store.setActiveDay(addedStopTarget.di);
        }
        store.setSelected({
          type: 'stop',
          dayIndex: addedStopTarget.di,
          stopIndex: addedStopTarget.ix,
          uid: addedStopTarget.uid,
          placeId: addedStopTarget.pid,
        });
        map.focusPlace(store.state.trip.places[addedStopTarget.pid], 15);
        showToast('已加入行程');
      }
    };

    // Edit modal submit & delete
    $('editStopForm').onsubmit = (e) => {
      e.preventDefault();
      if (!editingTarget) return;
      const lat = Number($('editPlaceLat').value);
      const lng = Number($('editPlaceLng').value);
      const name = $('editPlaceName').value.trim();
      if (!name || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        showToast('请检查地点名称和坐标');
        return;
      }

      let nextSelection = null;
      store.commit((t) => {
        let placeId = editingTarget.placeId;
        if (editingTarget.type === 'stop') {
          const oldDi = editingTarget.dayIndex;
          const oldIx = editingTarget.stopIndex;
          const stop = t.days[oldDi] && t.days[oldDi].stops[oldIx];
          if (!stop) return;
          placeId = stop.placeId;
          stop.time = $('editTime').value.trim() || '待安排';
          stop.booking = $('editBooking').value;
          stop.cost = Number($('editStopCost').value) || 0;
          stop.note = $('editStopNote').value.trim();
          stop.optional = $('editOptional').checked;

          const newDi = Number($('editDayIdx').value);
          if (newDi !== oldDi && t.days[newDi]) {
            t.days[oldDi].stops.splice(oldIx, 1);
            stop.transit = null;
            t.days[newDi].stops.push(stop);
            nextSelection = {
              type: 'stop',
              dayIndex: newDi,
              stopIndex: t.days[newDi].stops.length - 1,
              uid: stop.uid,
              placeId,
            };
          } else {
            nextSelection = {
              type: 'stop',
              dayIndex: oldDi,
              stopIndex: oldIx,
              uid: stop.uid,
              placeId,
            };
          }
        }

        const place = t.places[placeId];
        if (place) {
          place.name = name;
          place.localName = $('editPlaceLocal').value.trim();
          place.category = $('editPlaceCategory').value;
          place.address = $('editPlaceAddress').value.trim();
          place.lat = lat;
          place.lng = lng;
          place.hours = $('editPlaceHours').value.trim();
          place.url = $('editPlaceUrl').value.trim();
          place.note = $('editPlaceNote').value.trim();
          place.approximate = false;
        }
      }, 'edit-stop-place');

      closeModal('editStopModal');
      if (nextSelection) {
        if (store.state.activeDay >= 0 && store.state.activeDay !== nextSelection.dayIndex) {
          store.setActiveDay(nextSelection.dayIndex);
        }
        store.setSelected(nextSelection);
      }
      showToast('修改已保存');
    };

    $('editDeleteBtn').onclick = () => {
      if (!editingTarget) return;
      const target = editingTarget;
      store.commit((t) => {
        if (target.type === 'stop') {
          if (t.days[target.dayIndex]) t.days[target.dayIndex].stops.splice(target.stopIndex, 1);
        } else {
          t.wishlist = (t.wishlist || []).filter((id) => id !== target.placeId);
        }
      }, 'delete-from-edit');
      closeModal('editStopModal');
      store.setSelected(null);
      showToast('已移除（可撤销）');
    };

    // Transit modal
    $('transitForm').onsubmit = (e) => {
      e.preventDefault();
      if (!transitTarget) return;
      const { dayIndex, stopIndex } = transitTarget;
      store.commit((t) => {
        const stop = t.days[dayIndex] && t.days[dayIndex].stops[stopIndex];
        if (stop) {
          stop.transit = {
            mode: $('transitMode').value.trim(),
            duration: $('transitDuration').value.trim(),
            detail: $('transitDetail').value.trim(),
          };
        }
      }, 'edit-transit');
      closeModal('transitModal');
      showToast('已更新该段交通');
    };

    $('resetTransitBtn').onclick = () => {
      if (!transitTarget) return;
      const { dayIndex, stopIndex } = transitTarget;
      store.commit((t) => {
        const stop = t.days[dayIndex] && t.days[dayIndex].stops[stopIndex];
        if (stop) stop.transit = null;
      }, 'reset-transit');
      closeModal('transitModal');
      showToast('已恢复自动估算');
    };

    // Day modal
    $('dayForm').onsubmit = (e) => {
      e.preventDefault();
      const date = $('dayDateInput').value.trim();
      const week = $('dayWeekInput').value.trim();
      const short = $('dayShortInput').value.trim();
      const color = $('dayColorInput').value;
      const title = $('dayTitleInput').value.trim();
      const summary = $('daySummaryInput').value.trim();
      const isoDate = $('dayIsoInput').value || '';
      if (!date || !short || !title) return;

      if (dayModalMode === 'new') {
        store.commit((t) => {
          t.days.push({
            id: store.uid('day'),
            date,
            week,
            isoDate,
            short,
            title,
            color,
            summary,
            stops: [],
          });
        }, 'add-day');
        closeModal('dayModal');
        selectDay(store.state.trip.days.length - 1);
        showToast('已添加新的一天');
      } else {
        const di = store.state.activeDay;
        store.commit((t) => {
          const d = t.days[di];
          if (!d) return;
          d.date = date;
          d.week = week;
          d.isoDate = isoDate;
          d.short = short;
          d.color = color;
          d.title = title;
          d.summary = summary;
        }, 'edit-day');
        closeModal('dayModal');
        showToast('已更新当天信息');
      }
    };

    $('deleteDayBtn').onclick = () => {
      const di = store.state.activeDay;
      if (di < 0 || store.state.trip.days.length <= 1) return;
      store.commit((t) => {
        t.days.splice(di, 1);
      }, 'delete-day');
      closeModal('dayModal');
      selectDay(-1);
      showToast('已删除该天（可撤销）');
    };

    // Trip modal
    $('tripForm').onsubmit = async (e) => {
      e.preventDefault();
      const title = $('tripTitleInput').value.trim();
      if (!title) return;
      const subtitle = $('tripSubtitleInput').value.trim();
      const kicker = $('tripKickerInput').value.trim();
      const city = $('tripCityInput').value.trim();
      const currency = $('tripCurrencyInput').value.trim() || 'CNY';
      const lat = Number($('tripLatInput').value) || 35.6812;
      const lng = Number($('tripLngInput').value) || 139.7671;
      const useSeoulRail = $('tripUseSeoulRail').checked;

      if (tripModalMode === 'new') {
        const daysCount = Number($('tripDaysCountInput').value) || 4;
        closeModal('tripModal');
        await store.createNewTrip({
          title,
          subtitle,
          city,
          currency,
          center: [lat, lng],
          daysCount,
          startDate: $('tripStartInput').value,
        });
        renderAll(true);
        showToast('已创建新旅行计划');
      } else {
        store.commit((t) => {
          t.title = title;
          t.subtitle = subtitle;
          t.kicker = kicker;
          t.city = city;
          t.currency = currency;
          t.center = [lat, lng];
          t.useSeoulRail = useSeoulRail;
        }, 'edit-trip');
        await preloadRoutingForTrip(store.state.trip);
        closeModal('tripModal');
        showToast('旅程设置已更新');
      }
    };

    $('deleteTripBtn').onclick = async () => {
      try {
        await store.deleteCurrentTrip();
        await preloadRoutingForTrip(store.state.trip);
        closeModal('tripModal');
        renderAll(true);
        showToast('已删除旅程');
      } catch (err) {
        showToast(err.message);
      }
    };

    // Data modal
    $('exportJsonBtn').onclick = () => {
      store.exportTripJson();
      showToast('已下载行程 JSON');
    };
    $('exportShareHtmlBtn').onclick = async () => {
      await store.exportPortableHtml();
      showToast('已导出轻量只读分享 HTML');
    };
    $('importJsonFile').onchange = async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        store.importTripJson(text);
        await preloadRoutingForTrip(store.state.trip);
        closeModal('dataModal');
        renderAll(true);
        showToast('JSON 行程导入成功');
      } catch (err) {
        showToast(`导入失败：${err.message}`);
      } finally {
        e.target.value = '';
      }
    };
    $('resetPublishedBtn').onclick = () => {
      if (store.resetToPublished()) {
        closeModal('dataModal');
        renderAll(true);
        showToast('已还原为发布版');
      }
    };
  }

  // Subscribe to store updates
  store.subscribe((_state, reason) => {
    if (reason === 'save-status') {
      renderTopbar();
      if ($('cloudModal').classList.contains('open')) renderCloudInfo();
      return;
    }
    if (reason === 'remote-merged') {
      const c = store.state.cloud;
      showToast(
        c.lastRemoteCount
          ? `已同步其他设备的 ${c.lastRemoteCount} 处改动${c.lastConflicts ? `（${c.lastConflicts} 处同一字段的冲突已以本机为准）` : ''}`
          : '已与云端合并',
        3800
      );
    }
    if (reason === 'selection-changed') {
      renderTimeline();
      renderPopup();
      syncMap(false);
      return;
    }
    if (reason === 'day-changed') {
      return;
    }
    renderAll(false);
  });

  bindEvents();

  return {
    renderAll,
    focusToday,
    selectStop,
    selectWishlistPlace,
    handleMapPickResult({ lat, lng }) {
      const ctx = pickContext;
      pickContext = null;
      $('pickBanner').hidden = true;
      if (ctx && ctx.target === 'edit') {
        $('editPlaceLat').value = lat.toFixed(6);
        $('editPlaceLng').value = lng.toFixed(6);
        openModal('editStopModal');
        showToast('已更新坐标');
      } else {
        openAddModal({
          mode: 'search',
          prefill: {
            name: $('addName').value.trim() || '自定义地点',
            lat,
            lng,
            address: '',
            source: '地图选点',
          },
        });
      }
    },
    handleQuickMapAdd({ lat, lng }) {
      openAddModal({
        mode: 'search',
        prefill: {
          name: '地图标记点',
          lat,
          lng,
          address: '',
          source: '地图选点',
        },
      });
      showToast('已拾取地图坐标');
    },
  };
}
