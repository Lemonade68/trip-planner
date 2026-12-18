import { createMapController } from './map.js';
import { preloadRoutingForTrip } from './routing.js';
import { createStore } from './store.js';
import { createUI } from './ui.js';

async function bootstrap() {
  const store = createStore();
  let ui = null;

  const map = createMapController(
    {
      mapEl: document.getElementById('map'),
      tilesEl: document.getElementById('tiles'),
      canvasEl: document.getElementById('route'),
      markersEl: document.getElementById('markers'),
      scaleEl: document.getElementById('scale'),
      attribEl: document.getElementById('attrib'),
      statusEl: document.getElementById('mapStatus'),
      hintEl: document.getElementById('mapHint'),
    },
    {
      onSelectStop: (di, ix) => ui && ui.selectStop(di, ix, false),
      onSelectWishlist: (pid) => ui && ui.selectWishlistPlace(pid, false),
      onPickLocation: (coords) => ui && ui.handleMapPickResult(coords),
      onQuickAdd: (coords) => ui && ui.handleQuickMapAdd(coords),
    }
  );

  ui = createUI(store, map);

  try {
    await store.loadIndex();
    await store.loadTrip();
    await preloadRoutingForTrip(store.state.trip);
    ui.renderAll(true);
    ui.focusToday();
  } catch (err) {
    document.getElementById('tripTitle').textContent = '数据加载失败';
    document.getElementById('tripSubtitle').textContent = err.message;
    console.error(err);
  }
}

bootstrap();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // 注册失败不影响正常使用（仅失去离线能力）
    });
  });
}
