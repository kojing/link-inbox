// 同期処理(LCSync)のテスト: PCの保存領域から表示 → 索引だけで変更確認 → 変わった領域だけ読む/書く
const fs = require('fs'), path = require('path'), assert = require('assert');
const { makeConfluence } = require('./fakecf');
const block = (file) => { const s = fs.readFileSync(path.join(__dirname, '..', file), 'utf8'); const a = s.indexOf('// BEGIN LC SYNC'), b = s.indexOf('// END LC SYNC'); assert(a > 0 && b > a, 'LC SYNC block not found in ' + file); return s.slice(a, b); };
const main = block('link-collector.js'), qa = block('link-collector-quick-add.js');
assert.strictEqual(main, qa, '本体とポップアップの LCSync が食い違っています');
const LCSync = new Function(main + '; return LCSync;')();
const LCSyncOtherPC = new Function(main + '; return LCSync;')(); // 別のPC(タブ間のロックを共有しない)

let n = 0;
const mk = (i, extra) => Object.assign({ id: 'l' + (n++).toString(36) + 'x' + Math.random().toString(36).slice(2, 6), title: 'サンプルのリンク ' + i + '（日本語タイトル）', url: 'https://example.com/' + i + '/' + n, tags: ['UI/モーション参考'], description: '説明文のテキスト', createdAt: new Date(1.7e12 + n * 1000).toISOString() }, extra || {});
const SYNC = '900';
const pc = (cf, name, extra) => LCSync.create(Object.assign({ pageId: SYNC, metaKey: 'link-collector-data', fetch: cf.fetch, cache: LCSync.memCache(name), broadcast: false }, extra || {}));
const count = (cf, fn) => { const before = cf.stats.log.length; return fn().then((r) => ({ r, reqs: cf.stats.log.slice(before) })); };

(async () => {
  const cf = makeConfluence({ perPage: true });

  // 1) PC-A: 何も無い状態から300件追加 → 同期用ページへ送る
  const A = pc(cf, 'A');
  let v = await A.open();
  assert.equal(v.items.length, 0); assert(!v.hasData);
  let p = await A.pull(); assert(p.empty);
  const first = Array.from({ length: 300 }, (_, i) => mk(i));
  v = await A.apply(first.map((item) => ({ type: 'put', item })), ['UI/モーション参考', 'AIツール']);
  assert.equal(v.items.length, 300); assert.equal(v.pending, 300, 'PCには即保存・未送信');
  await A.push();
  assert.equal(A.view().pending, 0);
  const meta = cf.page(SYNC).get('link-collector-data').value;
  assert(meta.updatedAt && meta.schema === 3 && Object.keys(meta.shardVersions).length > 1);
  assert(cf.stats.maxBytes <= 30000, 'shard under 30,000 bytes');
  console.log('1 A pushed 300: shards', Object.keys(meta.shardVersions).length, 'usage', A.usage());

  // 2) PC-B (初回): 索引 + 中身のある領域だけ読む
  const B = pc(cf, 'B');
  v = await B.open(); assert.equal(v.items.length, 0);
  let c = await count(cf, () => B.pull());
  assert.equal(c.r.view.items.length, 300);
  assert.equal(c.reqs.length, 1 + Object.keys(meta.shardVersions).length);
  console.log('2 B first pull: requests', c.reqs.length);

  // 3) PC-B 2回目: 保存領域から表示し、確認は索引1回だけ
  const B2 = pc(cf, 'B');
  v = await B2.open(); assert.equal(v.items.length, 300, 'IndexedDB 相当から即表示');
  c = await count(cf, () => B2.pull());
  assert.deepEqual(c.reqs, ['GET ' + SYNC + ' link-collector-data']); assert(!c.r.changed);
  console.log('3 B reopen: requests', c.reqs.length, '(索引のみ)');

  // 4) PC-A で編集1件・削除1件 → 書くのはその領域と索引だけ。PC-B は変わった領域だけ読む
  const target = first[10], gone = first[200];
  c = await count(cf, async () => { await A.apply([{ type: 'put', item: Object.assign({}, target, { title: '編集したタイトル' }) }, { type: 'del', id: gone.id }]); return A.push(); });
  const writes = c.reqs.filter((x) => /^(PUT|POST)/.test(x));
  assert(writes.length <= 3, 'edit+delete wrote ' + writes.length);
  c = await count(cf, () => B2.pull());
  const shardGets = c.reqs.filter((x) => /-\d\d$/.test(x)).length;
  assert(c.r.changed && shardGets <= 2, 'B pulled ' + shardGets + ' shards');
  assert.equal(c.r.view.items.length, 299);
  assert.equal(c.r.view.items.find((x) => x.id === target.id).title, '編集したタイトル');
  console.log('4 edit/delete: A writes', writes.length, '/ B pulls shards', shardGets);

  // 5) 2台が同時に追加・タグ追加 → どちらも残る(409 で読み直し)
  await A.apply([{ type: 'put', item: mk('A同時') }], ['UI/モーション参考', 'AIツール', 'Aタグ']);
  const Bx = LCSyncOtherPC.create({ pageId: SYNC, fetch: cf.fetch, cache: LCSyncOtherPC.memCache('B'), broadcast: false });
  await Bx.open(); await Bx.pull();
  await Bx.apply([{ type: 'put', item: mk('B同時') }], ['UI/モーション参考', 'AIツール', 'Bタグ']);
  const c0 = cf.stats.conflict;
  await Promise.all([A.push(), Bx.push()]);
  assert(cf.stats.conflict > c0, 'expected a real write conflict');
  await A.pull(); await B2.pull(); await Bx.pull();
  for (const X of [A, B2, Bx]) {
    const w = X.view();
    assert.equal(w.items.length, 301); assert(w.tags.includes('Aタグ') && w.tags.includes('Bタグ'));
  }
  console.log('5 concurrent ok, conflicts', cf.stats.conflict);

  // 6) オフライン: PC には残り、つながったら送る。二重登録しない
  let offline = true;
  const cfOff = { fetch: (u, i) => offline ? Promise.reject(new TypeError('Failed to fetch')) : cf.fetch(u, i) };
  const O = LCSync.create({ pageId: SYNC, fetch: cfOff.fetch, cache: LCSync.memCache('B'), broadcast: false });
  await O.open();
  const offItem = mk('オフライン');
  await O.apply([{ type: 'put', item: offItem }]);
  await assert.rejects(O.push(), /接続できません/);
  const O2 = LCSync.create({ pageId: SYNC, fetch: cfOff.fetch, cache: LCSync.memCache('B'), broadcast: false });
  v = await O2.open(); assert(v.items.some((x) => x.id === offItem.id) && v.pending === 1, '再読み込み後も未送信として残る');
  offline = false; await O2.push(); assert.equal(O2.view().pending, 0);
  await A.pull(); assert.equal(A.view().items.filter((x) => x.id === offItem.id).length, 1);
  console.log('6 offline queue ok');

  // 7) 領域は書けたが索引の更新で失敗 → 再送しても二重にならず、索引の版番号も追いつく
  let failMeta = 1;
  const cf7 = { fetch: (u, i) => (failMeta && i && i.method === 'PUT' && /link-collector-data$/.test(u)) ? (failMeta--, Promise.resolve({ ok: false, status: 500, text: async () => 'boom', json: async () => ({}) })) : cf.fetch(u, i) };
  const F = LCSync.create({ pageId: SYNC, fetch: cf7.fetch, cache: LCSync.memCache('A'), broadcast: false });
  await F.open();
  const half = mk('途中失敗');
  await F.apply([{ type: 'put', item: half }]);
  await assert.rejects(F.push(), /500/);
  await F.push();
  const B3 = pc(cf, 'B'); await B3.open(); await B3.pull();
  let all = []; cf.page(SYNC).forEach((p, k) => { if (/-\d\d$/.test(k)) all = all.concat(p.value.items); });
  assert.equal(all.filter((x) => x.id === half.id).length, 1, 'no duplicate on server');
  assert(B3.view().items.some((x) => x.id === half.id), 'other PC sees it');
  console.log('7 retry after partial failure ok');

  // 8) 他のPCで削除済みの項目を編集しても復活しない
  const victim = A.view().items[3];
  const Bs = pc(cf, 'B-stale'); await Bs.open(); await Bs.pull(); // 削除をまだ知らない PC
  await A.apply([{ type: 'del', id: victim.id }]); await A.push();
  await Bs.apply([{ type: 'put', item: Object.assign({}, victim, { title: '古いPCで編集' }) }]);
  await Bs.push();
  await A.pull(); assert(!A.view().items.some((x) => x.id === victim.id), 'deleted stays deleted');
  assert(!Bs.view().items.some((x) => x.id === victim.id), 'stale PC drops it too');
  console.log('8 no resurrection ok');

  // 9) 編集で大きくなった項目は別の領域へ移る
  const grow = A.view().items[5];
  await A.apply([{ type: 'put', item: Object.assign({}, grow, { description: 'あ'.repeat(4000) }) }]); await A.push();
  await B2.pull();
  assert.equal(B2.view().items.find((x) => x.id === grow.id).description.length, 4000);
  assert(cf.stats.maxBytes <= 30000);
  console.log('9 grow/move ok, max bytes', cf.stats.maxBytes);

  // 10) 旧形式(v3.1: 同じページに16分割・版番号の記録なし)をそのまま読み、最初の送信で新形式になる
  const cf10 = makeConfluence({ perPage: true });
  const old = Array.from({ length: 40 }, (_, i) => mk('old' + i));
  cf10.page('100').set('link-collector-data', { value: { schema: 2, shards: 16, tags: ['旧タグ'], relay: { source: 'kojing/link-inbox/main', cursor: 'abc' } }, version: 3 });
  cf10.page('100').set('link-collector-data-00', { value: { items: old.slice(0, 20) }, version: 5 });
  cf10.page('100').set('link-collector-data-07', { value: { items: old.slice(20) }, version: 2 });
  const L = LCSync.create({ pageId: '100', fetch: cf10.fetch, cache: LCSync.memCache('L'), broadcast: false });
  await L.open(); p = await L.pull();
  assert.equal(p.view.items.length, 40); assert.deepEqual(p.view.tags, ['旧タグ']);
  await L.apply([{ type: 'put', item: mk('new') }]); await L.push();
  const m10 = cf10.page('100').get('link-collector-data').value;
  assert.equal(m10.shardVersions['0'], 5); assert.equal(m10.relay.cursor, 'abc'); assert(m10.shardCount >= 16);
  const L2 = LCSync.create({ pageId: '100', fetch: cf10.fetch, cache: LCSync.memCache('L'), broadcast: false });
  await L2.open(); c = await count(cf10, () => L2.pull()); assert.equal(c.reqs.length, 1);
  console.log('10 legacy v3.1 layout ok');

  // 11) 旧形式 v1(索引に items を直接)も表示される
  const cf11 = makeConfluence({ perPage: true });
  cf11.page('100').set('link-collector-data', { value: { items: old.slice(0, 5), tags: [] }, version: 1 });
  const V1 = LCSync.create({ pageId: '100', fetch: cf11.fetch, cache: LCSync.memCache('V1'), broadcast: false });
  await V1.open(); p = await V1.pull(); assert.equal(p.view.items.length, 5); assert.equal(p.view.legacyInline, 5);
  console.log('11 v1 inline shown');

  // 12) 容量いっぱい → エラーで知らせ、PC には残る
  const cf12 = makeConfluence({ perPage: true });
  const S = LCSync.create({ pageId: '1', fetch: cf12.fetch, cache: LCSync.memCache('S'), broadcast: false, shards: 2 });
  await S.open();
  const lots = Array.from({ length: 400 }, (_, i) => mk('fill' + i));
  await S.apply(lots.map((item) => ({ type: 'put', item })));
  await assert.rejects(S.push(), /いっぱい/);
  assert.equal(S.view().items.length, 400);
  console.log('12 capacity error ok, usage', S.usage());

  // 13) 同じPCの2つのタブ(本体+ポップアップ)が同時に送っても二重にならない
  const T1 = pc(cf, 'T'), T2 = pc(cf, 'T');
  await T1.open(); await T1.pull(); await T2.open();
  const t1 = mk('tab1'), t2 = mk('tab2');
  await T1.apply([{ type: 'put', item: t1 }]); await T2.apply([{ type: 'put', item: t2 }]);
  await Promise.all([T1.push(), T2.push()]);
  all = []; cf.page(SYNC).forEach((p, k) => { if (/-\d\d$/.test(k)) all = all.concat(p.value.items); });
  assert.equal(all.filter((x) => x.id === t1.id).length, 1); assert.equal(all.filter((x) => x.id === t2.id).length, 1);
  assert.equal(T1.view().pending + T2.view().pending, 0);
  console.log('13 two tabs ok');

  console.log('ALL PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
