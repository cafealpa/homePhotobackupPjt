const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup() {
  const source = fs.readFileSync('server/src/main/resources/static/app.js', 'utf8');
  const controls = {
    limit: { value: '1' }, message: {}, close: {}, apply: { disabled: true },
  };
  const dialog = {
    querySelector: id => controls[id.replace('#bulk-release-', '')],
    showModal() { this.open = true; },
    close() { this.open = false; this.onclose(); },
    remove() {},
  };
  const toggle = { addEventListener(event, listener) { this.click = listener; } };
  const template = { content: { firstElementChild: { cloneNode: () => dialog } } };
  const elements = { 'bulk-release-dialog': dialog, 'bulk-release-template': template, 'bulk-release-people-btn': toggle };
  const posts = [];
  const env = {
    $: id => elements[id], document: { body: { append() {} } }, state: { view: 'people' },
    cancelMerge() {}, loadPeople: async () => {},
    api: async (url, opts) => {
      if (opts.method === 'POST') posts.push(JSON.parse(opts.body));
      return { json: async () => opts.method === 'POST' ? { releasedClusters: 2 } : [{ faceCount: 1 }, { faceCount: 1 }, { faceCount: 3 }] };
    },
  };
  const ctx = vm.createContext(env);
  vm.runInContext(source.slice(source.indexOf('async function bulkReleasePeople('), source.indexOf('// 인물 상세 오른쪽')), ctx);
  return { toggle, dialog, ...controls, posts, ctx };
}

test('버튼 클릭 시 화면에 대상을 표시하고 취소하면 해제하지 않는다', async () => {
  const t = setup();
  await t.toggle.click();
  assert.equal(t.dialog.open, true);
  assert.match(t.message.textContent, /2명/);
  t.close.onclick();
  assert.equal(t.dialog.open, false);
  assert.deepEqual(t.posts, []);
});

test('잘못된 장수와 빈 대상은 실행할 수 없다', async () => {
  const t = setup();
  await t.toggle.click();
  for (const value of ['', '0', '-1', '1.5', 'abc', '2147483648']) {
    t.limit.value = value;
    t.limit.oninput();
    assert.equal(t.apply.disabled, true);
    await t.apply.onclick();
  }
  t.limit.value = '3';
  t.limit.oninput();
  assert.match(t.message.textContent, /3명/);
  assert.equal(t.apply.disabled, false);
  assert.deepEqual(t.posts, []);
  const empty = setup();
  empty.ctx.api = async () => ({ json: async () => [] });
  await empty.toggle.click();
  assert.match(empty.message.textContent, /없습니다/);
  assert.equal(empty.apply.disabled, true);
});

test('사용자가 실행한 뒤 한 번만 요청하고 목록과 결과를 갱신한다', async () => {
  const t = setup();
  let refreshes = 0;
  t.ctx.loadPeople = async () => { refreshes++; };
  await t.toggle.click();
  await Promise.all([t.apply.onclick(), t.apply.onclick()]);
  assert.deepEqual(t.posts, [{ maxPhotoCount: 1 }]);
  assert.equal(refreshes, 1);
  assert.match(t.message.textContent, /2명을 해제/);
  assert.equal(t.apply.hidden, true);
});

test('조회와 저장 실패를 창 안에 표시하고 저장을 재시도할 수 있다', async () => {
  const t = setup();
  await t.toggle.click();
  const original = t.ctx.api;
  t.ctx.api = async () => { throw Error('연결 실패'); };
  await t.apply.onclick();
  assert.match(t.message.textContent, /일괄 해제 실패.*연결 실패/);
  assert.equal(t.apply.disabled, false);
  t.ctx.api = original;
  await t.apply.onclick();
  assert.match(t.message.textContent, /2명을 해제/);
  const unavailable = setup();
  unavailable.ctx.api = async () => { throw Error('연결 실패'); };
  await unavailable.toggle.click();
  assert.match(unavailable.message.textContent, /대상 조회 실패.*연결 실패/);
  assert.equal(unavailable.apply.disabled, true);
});
