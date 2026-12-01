const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../server/src/main/resources/static/app.js'), 'utf8');
function install(context, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first);
  vm.runInContext(source.slice(first, last), context);
}

test('주차는 서버에서 먼저 제한하고 윤년의 마지막 날을 포함한다', async () => {
  const requests = [];
  const context = vm.createContext({
    URLSearchParams, AbortController, state: {}, formatWeek: s => s,
    $: () => ({ classList: { remove() {} } }), cancelSelection() {}, renderDayViewer() {},
    api: async url => {
      const args = new URL(url, 'http://test').searchParams;
      requests.push([args.get('startDate'), args.get('endDate'), args.get('yearMonth')]);
      return { json: async () => ({ items: [{id: 1, takenAt: args.get('startDate')}], nextCursor: null }) };
    },
  });
  install(context, 'let dayMap = null;', 'const DAY_ROUTE_COLORS');
  await vm.runInContext("openDayViewer('2024-02-W1')", context);
  await vm.runInContext("openDayViewer('2024-02-W5')", context);
  assert.deepEqual(requests, [['2024-02-01','2024-02-07',null], ['2024-02-29','2024-02-29',null]]);
  assert.equal(context.state.items[0].id, 1);
});

test('여정 응답 역전·닫기 뒤에도 원래 목록과 커서를 복원한다', async () => {
  const pending = [];
  const state = {items: [{id: 99}], cursor: 'original', reachedEnd: false};
  const context = vm.createContext({
    URLSearchParams, AbortController, state, formatWeek: s => s,
    $: () => ({classList: {remove() {}, add() {}}}), cancelSelection() {}, renderDayViewer() {},
    api: () => new Promise(resolve => pending.push(id => resolve({json: async () => ({items: [{id}]})}))),
  });
  install(context, 'let dayMap = null;', 'const DAY_ROUTE_COLORS');
  const open = n => vm.runInContext(`openDayViewer('2026-12-W${n}')`, context);
  const first = open(1);
  await open(1);
  assert.equal(pending.length, 1);
  const second = open(2);
  pending[1](2); await second;
  pending[0](1); await first;
  assert.equal(state.items[0].id, 2);
  const next = open(3); pending[2](3); await next;
  const late = open(4);
  vm.runInContext('closeDayViewer()', context);
  pending[3](4); await late;
  assert.deepEqual(state, {items: [{id: 99}], cursor: 'original', reachedEnd: false});
});

test('지도 핀 전환과 닫기는 이전 사진 조회를 취소하고 늦은 응답을 버린다', async () => {
  const requests = [], rendered = [];
  const state = {view: 'map', mapBounds: null, loadGen: 0};
  const context = vm.createContext({
    URLSearchParams, AbortController, state, dayViewerOpen: false, checkTopSentinel() {},
    $: () => ({classList: {add() {}, remove() {}}}),
    renderMapPanelItems: items => rendered.push(...items.map(item => item.id)),
    api: (url, {signal}) => new Promise(resolve => requests.push({url, signal,
      finish: id => resolve({json: async () => ({items: [{id}], nextCursor: null})})})),
  });
  install(context, 'let galleryRequests =', '/** 최신 방향');
  install(context, 'function openMapPanel', '/** renderItems');
  const open = lat => context.openMapPanel({minLat: lat, maxLat: lat+1, minLon: 0, maxLon: 1, count: 1});
  const settle = () => new Promise(resolve => setImmediate(resolve));
  open(10); open(50);
  assert.deepEqual(requests.map(r => new URL(r.url, 'http://test').searchParams.get('minLat')), ['10','50']);
  assert.equal(requests[0].signal.aborted, true);
  requests[0].finish(10); await settle();
  assert.equal(state.loading, true);
  requests[1].finish(50); await settle();
  open(90); context.closeMapPanel();
  assert.equal(requests[2].signal.aborted, true);
  requests[2].finish(90); await settle();
  assert.deepEqual(rendered, [50]);
  assert.equal(state.items.length, 0);
});

test('기기 이름 변경은 PUT 응답 하나로 캐시와 표시 이름을 갱신한다', async () => {
  const calls = [];
  const context = vm.createContext({
    state: {devices: {}}, device: {id:'phone', name:'old'}, label: {}, prompt: () => 'new',
    api: async (url, options) => {
      calls.push([options.method, url]);
      return {json: async () => ({id:'phone',name:'new',assetCount:4})};
    },
  });
  install(context, 'async function renameDevice', 'async function loadDevicesGrid');
  await vm.runInContext('renameDevice(device,label)', context);
  assert.deepEqual(calls, [['PUT','/api/v1/devices/phone']]);
  assert.equal(context.state.devices.phone, 'new');
  assert.equal(context.label.textContent, 'new');
});

test('진행 중인 연도 목록 요청은 공유하고 완료 후에는 다시 조회할 수 있다', async () => {
  let calls = 0, release;
  const context = vm.createContext({
    $: () => ({}), state: {}, api: async () => {
      calls++;
      await new Promise(resolve => { release = resolve; });
      return { json: async () => [] };
    },
  });
  install(context, 'let scrubberRequest', 'function jumpToYear');
  const first = vm.runInContext('Promise.all([buildScrubber(),buildScrubber()])', context);
  assert.equal(calls, 1);
  release(); await first;
  const next = vm.runInContext('buildScrubber()', context);
  assert.equal(calls, 2);
  release(); await next;
});

test('동영상 즐겨찾기는 현재 버튼만 바꾸고 추가 요청을 보내지 않는다', async () => {
  const calls = [], lookedUp = [];
  const button = {classList: {toggle() {}}};
  const context = vm.createContext({
    state: {lightboxIndex: 0, items: [{id: 7, mediaType: 'VIDEO', favorite: false}]},
    $: id => { lookedUp.push(id); return button; }, matIcon: name => name,
    api: async (url, options) => {
      calls.push([options.method, url]);
      return {json: async () => ({favorite: true})};
    },
  });
  install(context, 'function renderFavorite', '$("lb-close").addEventListener');
  await vm.runInContext('toggleFavorite()', context);
  assert.deepEqual(calls, [['POST','/api/v1/assets/7/favorite']]);
  assert.deepEqual(lookedUp, ['lb-fav']);
  assert.equal(button.innerHTML, 'star');
});

test('설정 화면이 보이지 않으면 상태 폴링이 요청을 시작하지 않는다', async () => {
  const calls = [];
  const context = vm.createContext({
    state: {view: 'settings'}, document: {hidden: true}, clearTimeout() {},
    api: async url => { calls.push(url); throw Error('unexpected request'); },
    $: () => ({}),
  });
  install(context, 'function settingsVisible()', 'document.addEventListener("visibilitychange"');
  install(context, 'let faceStatusTimer', '// ── 앨범 뷰');
  install(context, 'let importStatusBusy', 'function startImportPolling');
  const buffer = source.indexOf('let bufferStatusTimer');
  assert.ok(buffer >= 0);
  vm.runInContext(source.slice(buffer), context);
  const poll = () => vm.runInContext('Promise.all([loadFaceStatus(),loadBufferStatus(),pollImportStatus()])', context);
  await poll();
  context.document.hidden = false;
  context.state.view = 'timeline';
  await poll();
  assert.deepEqual(calls, []);
});

test('문서 목록은 같은 상태를 재조회해도 유지하고 변경 번호가 오르면 갱신한다', async () => {
  const docs = fs.readFileSync(path.join(__dirname, '../server/src/main/resources/static/documents.js'), 'utf8');
  let revision = 1;
  const calls = [];
  const context = vm.createContext({
    document: {hidden: false}, $: () => ({}), clearTimeout() {}, setTimeout() {},
    render() {}, api: async url => {
      calls.push(url);
      if (!url.endsWith('/status')) return {items: []};
      return {revision, worker: {}, index: {state: 'ready', chunks: 2},
        counts: {unknown: 0, documents: 1, pending: 0, running: 0, failed: 0, review: 0, indexPending: 0, indexed: 1}};
    },
  });
  vm.runInContext(docs.slice(docs.indexOf('let page='), docs.indexOf('const types=')), context);
  vm.runInContext(docs.slice(docs.indexOf('async function refresh()'), docs.indexOf('async function showDetail')), context);
  const poll = () => vm.runInContext('refresh()', context);
  await poll(); await poll();
  revision++;
  await poll();
  assert.deepEqual(calls.map(url => url.split('?')[0]), ['admin/documents/status','admin/documents',
    'admin/documents/status','admin/documents/status','admin/documents']);
});
