/* 三方合并：mergeTrips(base, local, remote)
 * base   = 上次与云端同步成功时的快照
 * local  = 本机当前内容
 * remote = 云端最新内容
 * 按稳定 ID（place.id / day.id / stop.uid / checklist.id / reference.url）合并，字段级冲突时取本机并计数。
 */

function stable(x) {
  if (Array.isArray(x)) return '[' + x.map(stable).join(',') + ']';
  if (x && typeof x === 'object') {
    return (
      '{' +
      Object.keys(x)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + stable(x[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(x === undefined ? null : x);
}

function eq(a, b) {
  return stable(a) === stable(b);
}

function has(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function cloneVal(o) {
  return o === undefined ? undefined : JSON.parse(JSON.stringify(o));
}

function merge3(b, l, r, ctx) {
  if (eq(l, r)) return l;
  if (eq(l, b)) return r;
  if (eq(r, b)) return l;
  ctx.conflicts++;
  return l;
}

function mergeFields(b, l, r, ctx, skip) {
  const bb = b || {};
  const keys = new Set([...Object.keys(bb), ...Object.keys(l), ...Object.keys(r)]);
  const out = {};
  keys.forEach((k) => {
    if (skip && skip.has(k)) return;
    const v = merge3(bb[k], l[k], r[k], ctx);
    if (v !== undefined) out[k] = v;
  });
  return out;
}

function mergeMap(b, l, r, mergeFn, ctx) {
  const bm = b || {};
  const lm = l || {};
  const rm = r || {};
  const keys = new Set([...Object.keys(bm), ...Object.keys(lm), ...Object.keys(rm)]);
  const out = {};
  keys.forEach((k) => {
    const hb = has(bm, k);
    const hl = has(lm, k);
    const hr = has(rm, k);
    if (hl && hr) {
      out[k] = mergeFn(hb ? bm[k] : undefined, lm[k], rm[k], ctx);
    } else if (hl && !hr) {
      if (!hb) out[k] = lm[k];
      else if (!eq(lm[k], bm[k])) {
        out[k] = lm[k]; // 云端删了、本机改过：保留
        ctx.resurrected++;
      }
    } else if (!hl && hr) {
      if (!hb) out[k] = rm[k];
      else if (!eq(rm[k], bm[k])) {
        out[k] = rm[k]; // 本机删了、云端改过：保留
        ctx.resurrected++;
      }
    }
  });
  return out;
}

function reordered(x, b) {
  const sx = new Set(x);
  const sb = new Set(b);
  const cb = b.filter((i) => sx.has(i));
  const cx = x.filter((i) => sb.has(i));
  return !eq(cb, cx);
}

function mergeOrder(b, l, r, keep) {
  const lr = reordered(l, b);
  const rr = reordered(r, b);
  const primary = !lr ? r : !rr ? l : r;
  const secondary = primary === r ? l : r;
  const list = primary.filter((i) => keep.has(i));
  const inList = new Set(list);
  secondary.forEach((id, idx) => {
    if (keep.has(id) && !inList.has(id)) {
      let pos = 0;
      for (let j = idx - 1; j >= 0; j--) {
        const p = list.indexOf(secondary[j]);
        if (p >= 0) {
          pos = p + 1;
          break;
        }
      }
      list.splice(pos, 0, id);
      inList.add(id);
    }
  });
  keep.forEach((id) => {
    if (!inList.has(id)) list.push(id);
  });
  return list;
}

function mergeIdList(b, l, r) {
  const bs = new Set(b || []);
  const ls = new Set(l || []);
  const rs = new Set(r || []);
  const keep = new Set();
  new Set([...bs, ...ls, ...rs]).forEach((id) => {
    const inB = bs.has(id);
    const inL = ls.has(id);
    const inR = rs.has(id);
    if (inB) {
      if (inL && inR) keep.add(id);
    } else if (inL || inR) {
      keep.add(id);
    }
  });
  return mergeOrder(b || [], l || [], r || [], keep);
}

function arrToMap(arr, key) {
  const m = {};
  (arr || []).forEach((x) => {
    if (x && x[key] !== undefined) m[x[key]] = x;
  });
  return m;
}

function mergeKeyedArray(b, l, r, key, mergeFn, ctx) {
  const map = mergeMap(arrToMap(b, key), arrToMap(l, key), arrToMap(r, key), mergeFn, ctx);
  const order = mergeOrder(
    (b || []).map((x) => x[key]),
    (l || []).map((x) => x[key]),
    (r || []).map((x) => x[key]),
    new Set(Object.keys(map))
  );
  return order.map((id) => map[id]);
}

function mergeDay(b, l, r, ctx) {
  const out = mergeFields(b, l, r, ctx, new Set(['stops']));
  out.stops = mergeKeyedArray(
    b ? b.stops : [],
    l.stops,
    r.stops,
    'uid',
    (bb, ll, rr, c) => mergeFields(bb, ll, rr, c),
    ctx
  );
  return out;
}

export function mergeTrips(base, local, remote) {
  const ctx = { conflicts: 0, resurrected: 0 };
  const b = base || {};
  const l = local;
  const r = remote;
  const skip = new Set(['places', 'wishlist', 'days', 'checklist', 'references', 'presetLegs']);
  const out = mergeFields(b, l, r, ctx, skip);

  out.places = mergeMap(b.places, l.places, r.places, (bb, ll, rr, c) => mergeFields(bb, ll, rr, c), ctx);
  out.presetLegs = mergeMap(b.presetLegs, l.presetLegs, r.presetLegs, (bb, ll, rr, c) => merge3(bb, ll, rr, c), ctx);
  out.days = mergeKeyedArray(b.days, l.days, r.days, 'id', mergeDay, ctx);
  out.checklist = mergeKeyedArray(
    b.checklist,
    l.checklist,
    r.checklist,
    'id',
    (bb, ll, rr, c) => mergeFields(bb, ll, rr, c),
    ctx
  );
  out.references = mergeKeyedArray(
    b.references,
    l.references,
    r.references,
    'url',
    (bb, ll, rr, c) => mergeFields(bb, ll, rr, c),
    ctx
  );
  out.wishlist = mergeIdList(b.wishlist, l.wishlist, r.wishlist);

  // 同一个站点出现在多天（一端挪到别的天，另一端同时改了它）：只保留一份，
  // 谁挪动了就跟随谁的位置，字段取三方合并结果
  const indexStops = (t) => {
    const m = {};
    (t.days || []).forEach((d) => (d.stops || []).forEach((s, i) => (m[s.uid] = { stop: s, day: d.id, i })));
    return m;
  };
  const bi = indexStops(b);
  const li = indexStops(l);
  const ri = indexStops(r);
  const counts = {};
  out.days.forEach((d) => d.stops.forEach((s) => (counts[s.uid] = (counts[s.uid] || 0) + 1)));
  Object.keys(counts).forEach((uid) => {
    if (counts[uid] < 2) return;
    const B = bi[uid];
    const L = li[uid];
    const R = ri[uid];
    let target = null;
    let at = 0;
    if (L && (!B || L.day !== B.day)) {
      target = L.day;
      at = L.i;
    } else if (R && B && R.day !== B.day) {
      target = R.day;
      at = R.i;
    } else if (L) {
      target = L.day;
      at = L.i;
    }
    const merged = mergeFields(B && B.stop, (L || R).stop, (R || L).stop, ctx);
    let placed = false;
    out.days.forEach((d) => {
      d.stops = d.stops.filter((s) => s.uid !== uid);
    });
    const td = out.days.find((d) => d.id === target) || out.days.find((d) => d.id === (L || R).day);
    if (td) {
      td.stops.splice(Math.min(at, td.stops.length), 0, merged);
      placed = true;
    }
    if (!placed && out.days.length) out.days[0].stops.push(merged);
  });

  // 保证被引用的地点都存在，候选池里不引用不存在的地点
  const pick = (id) => (l.places && l.places[id]) || (r.places && r.places[id]) || (b.places && b.places[id]);
  out.days.forEach((d) =>
    d.stops.forEach((s) => {
      if (!out.places[s.placeId]) {
        const p = pick(s.placeId);
        if (p) out.places[s.placeId] = cloneVal(p);
      }
    })
  );
  out.wishlist = out.wishlist.filter((id) => Boolean(out.places[id]));

  return { merged: out, stats: ctx };
}

function stopsIndex(trip) {
  const m = {};
  (trip.days || []).forEach((d) => (d.stops || []).forEach((s) => (m[s.uid] = Object.assign({ _day: d.id }, s))));
  return m;
}

/** 粗略统计 b → a 的条目级变化数（用于“已同步 N 处改动”提示） */
export function countChanges(before, after) {
  let n = 0;
  const diffMap = (x, y) => {
    const keys = new Set([...Object.keys(x || {}), ...Object.keys(y || {})]);
    keys.forEach((k) => {
      if (!eq((x || {})[k], (y || {})[k])) n++;
    });
  };
  diffMap(before.places, after.places);
  diffMap(stopsIndex(before), stopsIndex(after));
  const dayNoStops = (t) => {
    const m = {};
    (t.days || []).forEach((d) => {
      const c = Object.assign({}, d);
      delete c.stops;
      m[d.id] = c;
    });
    return m;
  };
  diffMap(dayNoStops(before), dayNoStops(after));
  diffMap(arrToMap(before.checklist, 'id'), arrToMap(after.checklist, 'id'));
  diffMap(arrToMap(before.references, 'url'), arrToMap(after.references, 'url'));
  if (!eq(before.wishlist, after.wishlist)) n++;
  ['title', 'subtitle', 'kicker', 'city', 'currency', 'center'].forEach((k) => {
    if (!eq(before[k], after[k])) n++;
  });
  return n;
}

