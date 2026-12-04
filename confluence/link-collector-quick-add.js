/*!
 * リンク集 for Confluence — 追加用ポップアップ v4.0.2
 *
 * ブックマークレットから開く「追加だけ」の軽い画面。設定した TARGETS のうち enabled のものすべてに同時追加する。
 * 使い方: このファイルを添付し、link-collector-quick-add.embed.html の内容を追加用ページの HTML マクロに貼る。
 * 本体(link-collector.js)と同じく、まず PC の IndexedDB に保存してから同期用ページへ送る。必ず本体と同じバージョンを使うこと。
 * 同期用ページは TARGETS の syncPageId → 本体ページの目印(本人が本体を開くと自動で作られる) → 本体ページ自身 の順に決まる。
 */
(function () {
  'use strict';

  var DEFAULT_TAGS = [
    'UI/モーション参考', 'Houdini/3D制作', 'タイポグラフィ/フォント',
    'デザインシステム・思考法', 'AIツール', 'ゲーム/アニメ', '個人メモ', '映画', '要確認'
  ];

  var VERSION = '4.0.2';
  // 設定は埋め込みHTML側の window.LINK_COLLECTOR_QUICKADD_CONFIG に書く
  var CONFIG = {
    TARGETS: [],                         // 追加先 [{ id: '本体ページID', label: '表示名', enabled: true, syncPageId: '(任意)同期用ページID' }]
    OWNER_USERNAME: '',                  // 本体と同じユーザー名
    PROPERTY_KEY: 'link-collector-data', // 本体と同じキー(変更しない)
    SHARD_COUNT: 32,                     // 本体と同じ分割数
    FULLSCREEN: true,                    // Confluence のヘッダー・サイドバーを隠して全面表示
    ROOT_ID: 'link-quickadd-root'
  };
  var USER_CONFIG = window.LINK_COLLECTOR_QUICKADD_CONFIG || {};
  Object.keys(CONFIG).forEach(function (k) { if (USER_CONFIG[k] !== undefined) CONFIG[k] = USER_CONFIG[k]; });
  window.LinkCollectorQuickAdd = { version: VERSION };

  // Confluence が /confluence などのパスの下にある環境でも REST を呼べるように
  var CTX = (function () {
    try { if (window.AJS && typeof AJS.contextPath === 'function') return AJS.contextPath() || ''; } catch (e) {}
    var m = document.querySelector('meta[name="ajs-context-path"]');
    return (m && m.getAttribute('content')) || '';
  })();
  // 本人判定: Server/DC の /rest/api/user/current は username / userKey を返す(name は無い版がある)
  function userIds(u) {
    return u ? [u.username, u.name, u.userKey, u.accountId].filter(Boolean).map(function (x) { return String(x).trim().toLowerCase(); }) : [];
  }
  function isOwnerUser(u) {
    var want = String(CONFIG.OWNER_USERNAME || '').trim().toLowerCase();
    return !!want && userIds(u).indexOf(want) >= 0;
  }
  function userLabel(u) {
    if (!u || u.type === 'anonymous') return '未ログイン';
    return (u.username || u.name || u.userKey || '?') + (u.displayName ? '（' + u.displayName + '）' : '');
  }

  // BEGIN LC SYNC (link-collector.js と link-collector-quick-add.js で同じ内容)
  // 表示は PC の IndexedDB から。Confluence(同期用ページの Content Property)とは差分だけやり取りする。
  //   同期用ページ  <KEY>        … 索引: 最終同期日時(updatedAt)・各領域の版番号・タグ・iPhone取込の進み具合
  //                <KEY>-00〜NN … リンク本体(既定32分割・1個30,000バイトまで)
  // 開いたときは索引だけを読み、updatedAt が PC の記録と同じなら通信はそれで終わり。
  // 違うときは版番号が上がった領域だけを読む。編集はまず PC に保存(未送信キュー)してから送る。
  var LCSync = (function () {
    var LIMIT = 30000, DEFAULT_SHARDS = 32, MAX_SHARDS = 100;
    var enc = new TextEncoder();
    function size(v) { return enc.encode(JSON.stringify(v)).length; }
    function pad(i) { i = +i; return (i < 10 ? '0' : '') + i; }
    function rid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function byCreated(a, b) { return String(a.createdAt || '').localeCompare(String(b.createdAt || '')); }
    // first の順を優先し、other にしかないタグを後ろに足す(他のPCで増えたタグを消さない)
    function mergeTags(first, other) {
      var out = Array.isArray(first) ? first.slice() : [];
      (Array.isArray(other) ? other : []).forEach(function (t) { if (out.indexOf(t) < 0) out.push(t); });
      return out;
    }
    async function pool(list, n, fn) {
      var out = new Array(list.length), next = 0;
      await Promise.all(Array.from({ length: Math.min(n, list.length) }, async function () {
        while (next < list.length) { var i = next++; out[i] = await fn(list[i]); }
      }));
      return out;
    }

    // ---- PC側の保存先 ----
    var memStores = {};
    function memCache(name) {
      var m = memStores[name || 'default'] = memStores[name || 'default'] || new Map();
      function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
      return {
        kind: 'memory',
        getMany: async function (keys) { var o = {}; keys.forEach(function (k) { o[k] = clone(m.get(k)); }); return o; },
        putMany: async function (obj) { Object.keys(obj).forEach(function (k) { if (obj[k] === undefined) m.delete(k); else m.set(k, clone(obj[k])); }); },
        update: async function (k, fn) { var v = fn(clone(m.get(k))); m.set(k, clone(v)); return clone(v); }
      };
    }
    function idbCache(name) {
      var dbp = null, fallback = null;
      function db() {
        if (!dbp) dbp = new Promise(function (res, rej) {
          var r = indexedDB.open(name || 'link-collector', 1);
          r.onupgradeneeded = function () { r.result.createObjectStore('kv'); };
          r.onsuccess = function () { r.result.onversionchange = function () { r.result.close(); dbp = null; }; res(r.result); };
          r.onerror = function () { rej(r.error); };
          r.onblocked = function () { rej(new Error('IndexedDB blocked')); };
        });
        return dbp;
      }
      function run(mode, fn) {
        return db().then(function (d) {
          return new Promise(function (res, rej) {
            var t = d.transaction('kv', mode), box = {};
            t.oncomplete = function () { res(box.v); };
            t.onerror = t.onabort = function () { rej(t.error || new Error('IndexedDB error')); };
            fn(t.objectStore('kv'), box);
          });
        });
      }
      // プライベートウィンドウ等で IndexedDB が使えないときは、そのタブの中だけで覚える(毎回 Confluence から読む)
      function guard(method, args, go) {
        if (fallback) return fallback[method].apply(null, args);
        return go().catch(function (e) {
          if (typeof console !== "undefined") console.warn('[link-collector] IndexedDB が使えないため一時保存に切り替えます', e);
          fallback = memCache('idb-fallback:' + (name || ''));
          return fallback[method].apply(null, args);
        });
      }
      return {
        kind: 'indexeddb',
        getMany: function (keys) {
          return guard('getMany', [keys], function () {
            return run('readonly', function (s, box) {
              box.v = {};
              keys.forEach(function (k) { s.get(k).onsuccess = function (e) { box.v[k] = e.target.result; }; });
            });
          });
        },
        putMany: function (obj) {
          return guard('putMany', [obj], function () {
            return run('readwrite', function (s) {
              Object.keys(obj).forEach(function (k) { if (obj[k] === undefined) s.delete(k); else s.put(obj[k], k); });
            });
          });
        },
        // 読んで書くまでを1トランザクションで(本体とポップアップが同時に未送信キューへ足しても消えない)
        update: function (k, fn) {
          return guard('update', [k, fn], function () {
            return run('readwrite', function (s, box) {
              s.get(k).onsuccess = function (e) { box.v = fn(e.target.result); s.put(box.v, k); };
            });
          });
        }
      };
    }

    // 同じPCの別タブ(本体とポップアップ)が同時に送らないように。Web Locks が無い環境ではこのタブの中だけで順番待ち。
    var localLocks = {};
    function withLock(name, fn) {
      if (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) return navigator.locks.request(name, fn);
      var prev = localLocks[name] || Promise.resolve();
      var p = prev.catch(function () {}).then(fn);
      localLocks[name] = p.catch(function () {});
      return p;
    }

    function create(opts) {
      var pageId = String(opts.pageId), metaKey = opts.metaKey || 'link-collector-data';
      var f = opts.fetch || window.fetch.bind(window);
      var cache = opts.cache || (typeof indexedDB !== 'undefined' ? idbCache() : memCache());
      var wantShards = Math.max(1, Math.min(MAX_SHARDS, +opts.shards || DEFAULT_SHARDS));
      var P = 'p' + pageId + ':' + metaKey + ':';
      var lockName = 'lc-sync:' + pageId + ':' + metaKey;
      var base = (opts.contextPath || '') + '/rest/api/content/' + encodeURIComponent(pageId) + '/property';
      var chan = null, listeners = [];
      if (opts.broadcast !== false && typeof BroadcastChannel !== 'undefined') {
        chan = new BroadcastChannel(lockName);
        chan.onmessage = function () { listeners.forEach(function (cb) { try { cb(); } catch (_) {} }); };
      }
      function freshState() { return { updatedAt: null, complete: false, versions: {}, bytes: {}, tags: null, shardCount: 0, meta: {}, remoteEmpty: null, lastCheckedAt: null }; }
      var st = { state: freshState(), shards: {}, outbox: [], where: new Map() };
      function key(i) { return metaKey + '-' + pad(i); }

      // ---- Confluence ----
      async function req(method, path, body) {
        var res;
        try {
          res = await f(base + path, {
            method: method, credentials: 'same-origin', cache: 'no-store',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined
          });
        } catch (e) { var ne = new Error('Confluence に接続できません'); ne.offline = true; throw ne; }
        if (res.status === 404 && method === 'GET') return null;
        if (!res.ok) {
          var t = ''; try { t = await res.text(); } catch (_) {}
          var e = new Error('Confluence HTTP ' + res.status + (t ? ': ' + t.slice(0, 160) : ''));
          e.status = res.status; throw e;
        }
        return res.json();
      }
      async function getOne(k) {
        var d = await req('GET', '/' + encodeURIComponent(k));
        return d ? { value: d.value, version: d.version && d.version.number } : { value: null, version: null };
      }
      async function put(k, value, version) {
        if (version == null) return (await req('POST', '', { key: k, value: value })).version.number;
        return (await req('PUT', '/' + encodeURIComponent(k), { key: k, value: value, version: { number: version + 1 } })).version.number;
      }
      // 最新を読み直してから書く。他のPCやタブと同時に保存して 409 になったら、読み直して再試行。
      async function mutate(k, fn) {
        for (var attempt = 0; attempt < 6; attempt++) {
          var g = await getOne(k);
          var v = g.value && typeof g.value === 'object' ? g.value : {};
          var r = fn(v) || {};
          if (r.changed === false) return { result: r, value: v, version: g.version };
          try { return { result: r, value: v, version: await put(k, v, g.version) }; }
          catch (e) {
            if (e.status === 409 || (g.version == null && e.status === 400)) { await sleep(80 * attempt + Math.random() * 120); continue; }
            throw e;
          }
        }
        throw new Error('別の保存と競合しました。少し待ってからもう一度お試しください。');
      }

      // ---- PC側 ----
      async function loadLocal() {
        var g = await cache.getMany([P + 'state', P + 'outbox']);
        st.state = Object.assign(freshState(), g[P + 'state'] || {});
        st.outbox = Array.isArray(g[P + 'outbox']) ? g[P + 'outbox'] : [];
        var ids = Object.keys(st.state.versions);
        var s = ids.length ? await cache.getMany(ids.map(function (i) { return P + 's' + pad(i); })) : {};
        st.shards = {};
        ids.forEach(function (i) {
          var v = s[P + 's' + pad(i)];
          if (v && Array.isArray(v.items)) st.shards[i] = v.items;
          else { delete st.state.versions[i]; st.state.complete = false; } // 欠けていたら次の確認で読み直す
        });
      }
      function announce() { if (chan) try { chan.postMessage('changed'); } catch (_) {} }
      async function saveLocal(ids) {
        var o = {}; o[P + 'state'] = st.state;
        (ids || []).forEach(function (i) { o[P + 's' + pad(i)] = { items: st.shards[i] || [] }; });
        await cache.putMany(o);
        announce();
      }

      function view() {
        var map = new Map(), where = new Map();
        Object.keys(st.shards).sort(function (a, b) { return a - b; }).forEach(function (i) {
          st.shards[i].forEach(function (x) { if (x && x.id && !map.has(x.id)) { map.set(x.id, x); where.set(x.id, +i); } });
        });
        var meta = st.state.meta || {};
        // 旧形式(索引に items を直接持っていた)のデータも表示する。書き込みは本人が開いたときに分割へ移す。
        var legacy = Array.isArray(meta.items) ? meta.items.filter(function (x) { return x && x.id && !map.has(x.id); }) : [];
        legacy.forEach(function (x) { map.set(x.id, x); });
        var tags = st.state.tags, pending = 0;
        st.outbox.forEach(function (o) {
          if (o.type === 'put') { map.set(o.item.id, o.item); pending++; }
          else if (o.type === 'del') { map.delete(o.id); pending++; }
          else if (o.type === 'tags') tags = mergeTags(o.tags, tags);
        });
        st.where = where;
        return {
          items: Array.from(map.values()).sort(byCreated),
          tags: tags && tags.length ? tags.slice() : null,
          pending: pending,
          hasData: map.size > 0 || !!st.state.updatedAt,
          updatedAt: st.state.updatedAt,
          lastCheckedAt: st.state.lastCheckedAt,
          remoteEmpty: st.state.remoteEmpty,
          legacyInline: legacy.length
        };
      }

      function remoteVersions(m) {
        if (m.shardVersions && typeof m.shardVersions === 'object') return m.shardVersions;
        // 旧形式(v3.1以前): 版番号の記録が無いので、16個すべてを確認する
        var o = {}, n = Math.min(MAX_SHARDS, +m.shards || 16);
        for (var i = 0; i < n; i++) o[i] = Infinity;
        return o;
      }
      async function fetchShards(ids) {
        if (!ids.length) return;
        var got = await pool(ids, 6, function (i) { return getOne(key(i)); });
        ids.forEach(function (i, n) {
          var r = got[n], v = r.value && typeof r.value === 'object' ? r.value : { items: [] };
          st.shards[i] = Array.isArray(v.items) ? v.items : [];
          st.state.versions[i] = r.version || 0;
          st.state.bytes[i] = r.value ? size(r.value) : 0;
        });
        await saveLocal(ids);
      }
      function shardCount() {
        var m = st.state.meta || {};
        return Math.min(MAX_SHARDS, Math.max(st.state.shardCount || 0, +m.shardCount || +m.shards || 0, wantShards));
      }

      async function pullInner(o) {
        o = o || {};
        var g = await getOne(metaKey);
        var m = g.value && typeof g.value === 'object' ? g.value : null;
        var cur = st.state;
        cur.lastCheckedAt = new Date().toISOString();
        if (!m) { cur.meta = {}; cur.remoteEmpty = true; await saveLocal([]); return { changed: false, empty: true, pulled: 0 }; }
        cur.remoteEmpty = false;
        var before = JSON.stringify([cur.tags, (cur.meta || {}).items ? cur.meta.items.length : 0]);
        cur.meta = m;
        if (!o.full && cur.complete && m.updatedAt && m.updatedAt === cur.updatedAt) { await saveLocal([]); return { changed: false, pulled: 0 }; }
        if (o.full) { st.shards = {}; cur.versions = {}; cur.bytes = {}; }
        var rv = remoteVersions(m);
        var need = Object.keys(rv).filter(function (i) { return !((cur.versions[i] || 0) >= rv[i]); });
        await fetchShards(need);
        cur.tags = Array.isArray(m.tags) && m.tags.length ? m.tags : (Array.isArray(m.categories) && m.categories.length ? m.categories : cur.tags);
        cur.shardCount = Math.max(cur.shardCount || 0, +m.shardCount || +m.shards || 0);
        cur.updatedAt = m.updatedAt || null; cur.complete = true;
        await saveLocal([]);
        var after = JSON.stringify([cur.tags, m.items ? m.items.length : 0]);
        return { changed: need.length > 0 || before !== after, pulled: need.length };
      }

      async function writeShard(i, fn) {
        var out = await mutate(key(i), function (v) { v.items = Array.isArray(v.items) ? v.items : []; return fn(v); });
        if (out.version != null) {
          st.shards[i] = out.value.items; st.state.versions[i] = out.version; st.state.bytes[i] = size(out.value);
          await saveLocal([i]); // 1領域ごとに記録しておく(途中で失敗しても二重登録にならない)
        }
        return out.result;
      }
      // 空きの多い領域から詰める。入りきらなければ次の領域へ。
      async function place(list) {
        var pending = list.slice(), tried = new Set(), count = shardCount();
        while (pending.length) {
          var pick = -1;
          for (var i = 0; i < count; i++) if (!tried.has(i) && (pick < 0 || (st.state.bytes[i] || 0) < (st.state.bytes[pick] || 0))) pick = i;
          if (pick < 0) throw new Error('保存領域(' + count + '個)がいっぱいです。' + pending.length + '件を保存できませんでした。不要なリンクを削除してください。');
          tried.add(pick);
          var batch = pending;
          var r = await writeShard(pick, function (v) {
            var rest = [], placed = 0, bytes = size(v);
            batch.forEach(function (x) {
              var k = v.items.findIndex(function (y) { return y && y.id === x.id; });
              if (k >= 0) { v.items[k] = x; placed++; bytes = size(v); return; } // 前回の送信が届いていた
              var add = size(x) + (v.items.length ? 1 : 0);
              if (bytes + add > LIMIT) { rest.push(x); return; }
              v.items.push(x); bytes += add; placed++;
            });
            return { changed: placed > 0, rest: rest };
          });
          pending = r.rest || [];
        }
      }

      async function pushInner() {
        if (!st.outbox.length) return { pushed: 0, changed: false };
        var pr = await pullInner(); // 他のPCの変更を先に取り込んでから、置き場所を決める
        view();
        var batch = st.outbox.slice(), done = new Set(batch.map(function (o) { return o.op; }));
        var plan = new Map(), fresh = new Map(), tagsOp = null;
        function at(i) { if (!plan.has(i)) plan.set(i, { put: new Map(), del: new Set() }); return plan.get(i); }
        batch.forEach(function (o) {
          if (o.type === 'tags') { tagsOp = mergeTags(o.tags, tagsOp); return; }
          var id = o.type === 'put' ? o.item.id : o.id, i = st.where.get(id);
          if (o.type === 'del') { fresh.delete(id); if (i != null) { at(i).put.delete(id); at(i).del.add(id); } return; }
          if (i != null) at(i).put.set(id, o.item);
          else if (!o.known) fresh.set(id, o.item);
          else fresh.delete(id); // 他のPCで削除済み
        });
        var spill = [];
        for (var e of plan) {
          var o = e[1];
          var r = await writeShard(e[0], function (v) {
            var over = [];
            // 他のPCで削除済みの項目への編集は捨てる(消したものを復活させない)
            v.items = v.items.filter(function (x) { return x && !o.del.has(x.id); })
              .map(function (x) { return o.put.has(x.id) ? o.put.get(x.id) : x; });
            // 編集で大きくなって入りきらない場合は、その項目だけ別の領域へ移す
            while (size(v) > LIMIT) {
              var idx = -1;
              for (var n = v.items.length - 1; n >= 0; n--) if (o.put.has(v.items[n].id)) { idx = n; break; }
              if (idx < 0) break;
              over.push(v.items.splice(idx, 1)[0]);
            }
            return { over: over };
          });
          spill = spill.concat(r.over || []);
        }
        var toPlace = Array.from(fresh.values()).concat(spill);
        if (toPlace.length) await place(toPlace);
        var count = shardCount(), now = new Date().toISOString();
        var mm = await mutate(metaKey, function (m) {
          m.schema = 3;
          m.shardCount = Math.max(+m.shardCount || +m.shards || 0, count);
          var sv = m.shardVersions = m.shardVersions && typeof m.shardVersions === 'object' ? m.shardVersions : {};
          var sb = m.shardBytes = m.shardBytes && typeof m.shardBytes === 'object' ? m.shardBytes : {};
          Object.keys(st.state.versions).forEach(function (i) {
            var lv = st.state.versions[i];
            if (lv && !(sv[i] >= lv)) { sv[i] = lv; sb[i] = st.state.bytes[i] || 0; }
          });
          if (tagsOp) m.tags = mergeTags(tagsOp, m.tags);
          m.updatedAt = now;
        });
        var m = mm.value;
        st.state.meta = m;
        if (Array.isArray(m.tags) && m.tags.length) st.state.tags = m.tags;
        st.state.shardCount = m.shardCount;
        // 送っている間に他のPCが書いた領域があれば読む
        var stale = Object.keys(m.shardVersions).filter(function (i) { return !((st.state.versions[i] || 0) >= m.shardVersions[i]); });
        await fetchShards(stale);
        st.state.updatedAt = m.updatedAt; st.state.complete = true;
        st.outbox = await cache.update(P + 'outbox', function (cur) { return (cur || []).filter(function (x) { return !done.has(x.op); }); });
        await saveLocal([]);
        return { pushed: batch.length, changed: pr.changed || stale.length > 0 };
      }

      return {
        // PC に保存してある分を読む(通信なし)
        open: async function () { await loadLocal(); return view(); },
        view: view,
        // 同期用ページの索引だけ読み、変わっていれば変わった領域だけ取り込む。full: すべて読み直す
        pull: function (o) { return withLock(lockName, async function () { await loadLocal(); var r = await pullInner(o); r.view = view(); return r; }); },
        // 編集を PC に保存して未送信キューに積む。ops: [{type:'put', item}] / [{type:'del', id}]
        apply: async function (ops, tags) {
          view();
          // known: 編集した時点で同期用ページに既にあった項目か(後で他のPCが消していたら、編集は捨てる)
          var add = (ops || []).map(function (o) {
            var x = Object.assign({ op: rid() }, o);
            if (x.type === 'put') x.known = st.where.has(x.item.id) || st.outbox.some(function (q) { return q.type === 'put' && q.known && q.item.id === x.item.id; });
            return x;
          });
          if (tags) add.push({ op: rid(), type: 'tags', tags: tags.slice() });
          if (!add.length) return view();
          st.outbox = await cache.update(P + 'outbox', function (cur) { return (Array.isArray(cur) ? cur : []).concat(add); });
          announce();
          return view();
        },
        // 未送信キューを同期用ページへ送る
        push: function () { return withLock(lockName, async function () { await loadLocal(); var r = await pushInner(); r.view = view(); return r; }); },
        // 索引の一部だけ書き換える(iPhone取込の進み具合など。最終同期日時は変えない)
        mutateMeta: function (fn) {
          return withLock(lockName, async function () {
            await loadLocal();
            var out = await mutate(metaKey, fn);
            st.state.meta = out.value; await saveLocal([]);
            return out.result;
          });
        },
        meta: function () { return st.state.meta || {}; },
        pending: function () { return view().pending; },
        usage: function () {
          var used = 0; Object.keys(st.state.bytes).forEach(function (i) { used += st.state.bytes[i] || 0; });
          return { used: used, total: shardCount() * LIMIT, shards: shardCount() };
        },
        onChange: function (cb) { listeners.push(cb); },
        cacheKind: function () { return cache.kind; },
        pageId: pageId
      };
    }
    return { create: create, memCache: memCache, mergeTags: mergeTags, LIMIT: LIMIT, DEFAULT_SHARDS: DEFAULT_SHARDS };
  })();
  // END LC SYNC

  // BIZ UDPゴシック(Google Fonts)。Shadow DOM内では@font-faceが効かないので<head>に読み込む。使えない環境ではWindows標準のBIZ UDPゴシック等で表示。
  if (!document.getElementById('lc-font-biz-udp')) {
    var fontLink = document.createElement('link');
    fontLink.id = 'lc-font-biz-udp'; fontLink.rel = 'stylesheet';
    fontLink.href = 'https://fonts.googleapis.com/css2?family=BIZ+UDPGothic:wght@400;700&display=swap';
    document.head.appendChild(fontLink);
  }

  var hostEl = document.getElementById(CONFIG.ROOT_ID);
  if (!hostEl) { if (window.console) console.warn('[link-collector] #' + CONFIG.ROOT_ID + ' が見つかりません'); return; }
  if (hostEl.shadowRoot) return;
  hostEl.setAttribute('data-bs-theme', 'light');
  // Confluence のヘッダーやサイドバーの上に全面で重ねて表示する(ポップアップ用)
  if (CONFIG.FULLSCREEN !== false) {
    hostEl.style.cssText = 'position:fixed;inset:0;z-index:2147483000;overflow:auto;background:#F5F6F8;margin:0;';
    document.documentElement.style.overflow = 'hidden';
    try { document.title = 'リンク集に追加'; } catch (e) {}
  }
  var root = hostEl.attachShadow({ mode: 'open' });
  // Shadow DOM の中の入力欄で打ったキーは、Confluence からはホスト要素で起きたように見えるため
  // 「入力中ではない」と判断されてショートカット(c, e, / など)が発動してしまう。入力中のキーは外へ伝えない。
  ['keydown', 'keypress', 'keyup'].forEach(function (type) {
    hostEl.addEventListener(type, function (e) {
      var t = e.composedPath ? e.composedPath()[0] : e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) e.stopPropagation();
    });
  });

  var styleEl = document.createElement('style');
  styleEl.textContent = CSS_TEXT();
  root.appendChild(styleEl);

  var wrapper = document.createElement('div');
  wrapper.className = 'qa-app';
  wrapper.innerHTML =
    '<div class="qa-header"><span class="qa-mark" aria-hidden="true"></span>リンク集に追加</div>' +
    '<div class="qa-status"></div>' +
    '<div class="qa-targets-note"></div>' +
    '<div class="qa-form" style="display:none">' +
      '<div class="qa-error" style="display:none"></div>' +
      '<label class="qa-field"><span>タイトル</span><input type="text" class="qa-title" /></label>' +
      '<label class="qa-field"><span>URL</span><input type="text" class="qa-url" /></label>' +
      '<div class="qa-field qa-thumb-field" style="display:none"><span>サムネイル(任意)</span><div class="qa-thumb-options"></div></div>' +
      '<label class="qa-field"><span>タグ(カンマ区切り、複数可)</span><input type="text" class="qa-tags" placeholder="例: Houdini, チュートリアル" />' +
        '<div class="qa-tag-suggestions"></div></label>' +
      '<label class="qa-field"><span>説明(任意)</span><textarea class="qa-desc" rows="3" placeholder="軽い説明"></textarea></label>' +
      '<div class="qa-actions">' +
        '<button class="qa-btn qa-cancel">閉じる</button>' +
        '<button class="qa-btn qa-btn-primary qa-save">追加</button>' +
      '</div>' +
    '</div>';
  root.appendChild(wrapper);

  var els = {
    status: root.querySelector('.qa-status'),
    targetsNote: root.querySelector('.qa-targets-note'),
    form: root.querySelector('.qa-form'),
    error: root.querySelector('.qa-error'),
    title: root.querySelector('.qa-title'),
    url: root.querySelector('.qa-url'),
    thumbField: root.querySelector('.qa-thumb-field'),
    thumbOptions: root.querySelector('.qa-thumb-options'),
    tags: root.querySelector('.qa-tags'),
    tagSuggestions: root.querySelector('.qa-tag-suggestions'),
    desc: root.querySelector('.qa-desc'),
    cancel: root.querySelector('.qa-cancel'),
    save: root.querySelector('.qa-save')
  };

  // ターゲットごとのデータ: { version, items, tags }
  var state = { targetsData: {}, tagSuggestionPool: [], selectedThumbnail: null };

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function uid() { return 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function setStatus(msg, isError) {
    els.status.textContent = msg || '';
    els.status.className = 'qa-status' + (isError ? ' qa-status-error' : '');
  }
  function showError(msg) {
    els.error.textContent = msg;
    els.error.style.display = msg ? 'block' : 'none';
  }

  function enabledTargets() {
    return (CONFIG.TARGETS || []).filter(function (t) { return t.id && t.id !== 'YOUR_MAIN_PAGE_ID_HERE' && t.enabled !== false; });
  }

  function apiGetCurrentUser() {
    return fetch(CTX + '/rest/api/user/current', { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (res) { if (!res.ok) throw new Error('user fetch failed'); return res.json(); });
  }

  // 設定ミス検知用: pageIdが実際に指すページのタイトル/スペースを取得する
  function apiGetPageInfo(pageId) {
    return fetch(CTX + '/rest/api/content/' + pageId + '?expand=space', {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    }).then(function (res) {
      if (!res.ok) return null;
      return res.json().then(function (data) {
        return { title: data.title, spaceKey: data.space && data.space.key, spaceName: data.space && data.space.name };
      });
    }).catch(function () { return null; });
  }

  function renderThumbOptions(images) {
    if (!images || !images.length) { els.thumbField.style.display = 'none'; return; }
    els.thumbField.style.display = '';
    state.selectedThumbnail = images[0];

    var html = '<button type="button" class="qa-thumb-opt qa-thumb-none" data-url="">なし</button>';
    images.forEach(function (url) {
      html += '<button type="button" class="qa-thumb-opt" data-url="' + escapeHtml(url) + '"><img src="' + escapeHtml(url) + '" loading="lazy" onerror="this.closest(\'.qa-thumb-opt\').style.display=\'none\'" /></button>';
    });
    els.thumbOptions.innerHTML = html;

    els.thumbOptions.querySelectorAll('.qa-thumb-opt').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.selectedThumbnail = btn.getAttribute('data-url') || null;
        els.thumbOptions.querySelectorAll('.qa-thumb-opt').forEach(function (b) { b.classList.remove('is-selected'); });
        btn.classList.add('is-selected');
      });
    });
    var firstOpt = els.thumbOptions.querySelector('.qa-thumb-opt:not(.qa-thumb-none)');
    if (firstOpt) firstOpt.classList.add('is-selected');
  }

  function renderTagSuggestions() {
    els.tagSuggestions.innerHTML = state.tagSuggestionPool.map(function (t) {
      return '<button type="button" class="qa-tag-suggest" data-tag="' + escapeHtml(t) + '">' + escapeHtml(t) + '</button>';
    }).join('');
    els.tagSuggestions.querySelectorAll('.qa-tag-suggest').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tag = btn.getAttribute('data-tag');
        var current = els.tags.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
        if (current.indexOf(tag) === -1) current.push(tag);
        els.tags.value = current.join(', ');
        els.tags.focus();
      });
    });
  }

  els.cancel.addEventListener('click', function () { window.close(); });

  els.save.addEventListener('click', function () {
    var title = els.title.value.trim();
    var url = els.url.value.trim();
    var description = els.desc.value.trim();
    var tags = els.tags.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    tags = tags.filter(function (t, i) { return tags.indexOf(t) === i; });

    if (!title || !url) { showError('タイトルとURLは必須です'); return; }

    var targets = state.validTargets || enabledTargets();
    els.save.disabled = true;
    setStatus('追加中...');

    var added = [], skipped = [], failed = [], queued = [];

    var chain = Promise.resolve();
    targets.forEach(function (target) {
      chain = chain.then(function () {
        var data = state.targetsData[target.id];
        if (!data) { failed.push(target.label); return; }

        if (data.items.some(function (i) { return i.url === url; })) {
          skipped.push(target.label);
          return;
        }

        var newItem = {
          id: uid(), title: title, url: url, tags: tags.slice(), description: description,
          thumbnailUrl: state.selectedThumbnail || undefined,
          createdAt: new Date().toISOString()
        };
        var mergedTags = data.tags.slice();
        tags.forEach(function (t) { if (mergedTags.indexOf(t) === -1) mergedTags.push(t); });

        // まず PC に保存(すぐ終わる) → 同期用ページの空きがある領域にだけ書き込む(他のリンクには触れない)
        return data.store.apply([{ type: 'put', item: newItem }], mergedTags)
          .then(function () {
            data.items.push(newItem);
            data.tags = mergedTags;
            return data.store.push().then(function () { added.push(target.label); }, function (err) {
              console.error(err);
              if (err && /いっぱい/.test(err.message)) failed.push(target.label + '(容量不足)');
              else queued.push(target.label);
            });
          })
          .catch(function (err) {
            console.error(err);
            failed.push(target.label + (err && /いっぱい/.test(err.message) ? '(容量不足)' : ''));
          });
      });
    });

    chain.then(function () {
      els.save.disabled = false;
      var parts = [];
      if (added.length) parts.push('追加: ' + added.join('、'));
      if (skipped.length) parts.push('重複でスキップ: ' + skipped.join('、'));
      if (queued.length) parts.push('PCに保存(本体ページを開くと送信): ' + queued.join('、'));
      if (failed.length) parts.push('失敗: ' + failed.join('、'));
      var isError = failed.length > 0 && added.length === 0 && queued.length === 0;
      setStatus(parts.join(' / ') || '対象の追加先がありませんでした', isError);

      if ((added.length || queued.length) && !failed.length) {
        setTimeout(function () { window.close(); }, 1400);
      }
    });
  });

  // 本体ページが同期用ページを別にしているときは、本体ページの目印(link-collector-sync)に書いてある
  function resolveSyncPage(t) {
    if (t.syncPageId) return Promise.resolve({ pageId: String(t.syncPageId), key: CONFIG.PROPERTY_KEY });
    return fetch(CTX + '/rest/api/content/' + encodeURIComponent(t.id) + '/property/link-collector-sync', { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' })
      .then(function (res) { return res.ok ? res.json() : null; })
      .catch(function () { return null; })
      .then(function (d) {
        var v = d && d.value;
        return v && v.syncPageId ? { pageId: String(v.syncPageId), key: v.key || CONFIG.PROPERTY_KEY } : { pageId: String(t.id), key: CONFIG.PROPERTY_KEY };
      });
  }

  function init() {
    var targets = enabledTargets();
    if (!targets.length) {
      setStatus('CONFIG.TARGETS に有効な追加先が設定されていません。マクロのソースを編集してください。', true);
      return;
    }

    var params = new URLSearchParams(location.search);
    els.title.value = params.get('lc_title') || '';
    els.url.value = params.get('lc_url') || '';
    var imagesParam = params.get('lc_images');
    var images = [];
    if (imagesParam) {
      try { images = JSON.parse(imagesParam); } catch (e) { images = []; }
    }

    els.targetsNote.textContent = '追加先を確認中...';

    setStatus('読み込み中...');

    apiGetCurrentUser().catch(function (e) { console.warn('[link-quickadd]', e); return null; }).then(function (user) {
      if (!user || user.type === 'anonymous') {
        setStatus('Confluence のログイン情報を取得できませんでした。ログインしてから開き直してください。', true);
        return;
      }
      if (!CONFIG.OWNER_USERNAME) {
        setStatus('埋め込みHTMLの OWNER_USERNAME が空です。自分のユーザー名（' + userLabel(user) + '）を書いてください。', true);
        return;
      }
      if (!isOwnerUser(user)) {
        setStatus('このページは本人のみ利用できます（ログイン中: ' + userLabel(user) + ' / 設定: ' + CONFIG.OWNER_USERNAME + '）。', true);
        return;
      }

      return Promise.all(targets.map(function (t) { return apiGetPageInfo(t.id); })).then(function (pageInfos) {
        // 設定したlabelと実際のページタイトルを突き合わせて表示。取得失敗(存在しないID等)は警告扱い。
        var noteHtml = targets.map(function (t, i) {
          var info = pageInfos[i];
          if (!info) {
            return '<div class="qa-target-item qa-target-warn">⚠ ' + escapeHtml(t.label || t.id) + ' (id: ' + escapeHtml(t.id) + ') — ページが見つかりません。IDを確認してください</div>';
          }
          var mismatch = t.label && info.title && t.label.indexOf(info.title) === -1 && info.title.indexOf(t.label) === -1;
          return '<div class="qa-target-item' + (mismatch ? ' qa-target-warn' : '') + '">' +
            (mismatch ? '⚠ ' : '✓ ') +
            escapeHtml(t.label || info.title) + ' → 「' + escapeHtml(info.title) + '」' +
            (info.spaceName ? ' (' + escapeHtml(info.spaceName) + ')' : '') +
            '</div>';
        }).join('');
        els.targetsNote.innerHTML = '<div class="qa-targets-label">追加先(実際のページを確認):</div>' + noteHtml;

        // ページが見つからなかったターゲットは追加処理から除外する
        var validTargets = targets.filter(function (t, i) { return !!pageInfos[i]; });
        if (!validTargets.length) {
          setStatus('有効な追加先が1つも見つかりませんでした。CONFIG.TARGETS のIDを確認してください。', true);
          return;
        }

        // 同期用ページを決めて PC の保存領域を開き、変わった分だけ確認する(重複チェック用)
        return Promise.all(validTargets.map(function (t) {
          return resolveSyncPage(t).then(function (sync) {
            var store = LCSync.create({ pageId: sync.pageId, metaKey: sync.key, shards: CONFIG.SHARD_COUNT, contextPath: CTX });
            return store.open().then(function () {
              return store.pull().then(function (r) { return r.view; }, function (e) { console.warn('[link-quickadd]', e); return store.view(); });
            }).then(function (view) { return { store: store, view: view }; });
          });
        })).then(function (results) {
        var tagPool = [];
        validTargets.forEach(function (t, i) {
          var data = results[i].view;
          var tags = data.tags || DEFAULT_TAGS.slice();
          state.targetsData[t.id] = { store: results[i].store, items: data.items, tags: tags };
          tags.forEach(function (tag) { if (tagPool.indexOf(tag) === -1) tagPool.push(tag); });
        });
        state.tagSuggestionPool = tagPool;
        state.validTargets = validTargets;

        renderTagSuggestions();
        renderThumbOptions(images);
        setStatus('');
        els.form.style.display = '';
        els.title.focus();
        });
      });
    }).catch(function (err) {
      setStatus('読み込みに失敗しました: ' + err.message, true);
    });
  }

  function CSS_TEXT() {
    return [
      ':host { --qa-font:"BIZ UDPGothic","BIZ UDPゴシック","Hiragino Sans","Hiragino Kaku Gothic ProN","Yu Gothic UI","Meiryo",sans-serif; --qa-canvas:#F5F6F8; --qa-line:#E4E6EB; --qa-line-strong:#CDD1D9; --qa-ink:#15171C; --qa-text:#2A2D34; --qa-muted:#6B7080; --qa-faint:#9AA0AE; --qa-accent:#5B5BD6; --qa-accent-ink:#4744C2; --qa-accent-soft:#EEEEFD; --qa-danger:#C2372B; all:initial; }',
      '.qa-app { margin:0 auto; display:block; font-family:var(--qa-font); font-feature-settings:"palt" 1; letter-spacing:.01em; -webkit-font-smoothing:antialiased; background:#fff; color:var(--qa-text); padding:22px 20px; max-width:440px; box-sizing:border-box; font-size:13px; line-height:1.6; }',
      '.qa-app * { box-sizing:border-box; font-family:inherit; }',
      '.qa-header { display:flex; align-items:center; gap:10px; font-size:17px; font-weight:700; color:var(--qa-ink); margin-bottom:14px; }',
      '.qa-mark { width:28px; height:28px; border-radius:9px; background:var(--qa-accent); position:relative; flex:none; }',
      '.qa-mark::before, .qa-mark::after { content:""; position:absolute; left:50%; top:50%; background:#fff; border-radius:1px; transform:translate(-50%,-50%); }',
      '.qa-mark::before { width:12px; height:2px; } .qa-mark::after { width:2px; height:12px; }',
      '.qa-targets-note { font-size:12px; color:var(--qa-muted); margin-bottom:14px; background:var(--qa-canvas); border-radius:12px; padding:10px 12px; display:grid; gap:2px; }',
      '.qa-targets-note:empty { display:none; }',
      '.qa-targets-label { font-weight:700; color:var(--qa-text); font-size:11.5px; margin-bottom:2px; }',
      '.qa-target-item { padding:1px 0; color:var(--qa-text); }',
      '.qa-target-warn { color:#A8501C; font-weight:700; }',
      '.qa-status { font-size:12.5px; color:var(--qa-muted); min-height:18px; margin-bottom:8px; }',
      '.qa-status:empty { display:none; }',
      '.qa-status-error { color:var(--qa-danger); }',
      '.qa-error { background:#FDEDEB; color:#A52A1F; border:1px solid #F6CBC5; border-radius:10px; padding:9px 12px; font-size:12.5px; margin-bottom:8px; }',
      '.qa-field { display:flex; flex-direction:column; gap:6px; font-size:12px; color:var(--qa-muted); margin-bottom:14px; }',
      '.qa-thumb-options { display:flex; gap:8px; flex-wrap:wrap; }',
      '.qa-thumb-opt { position:relative; padding:0; border:1px solid var(--qa-line); border-radius:10px; overflow:hidden; width:76px; height:52px; cursor:pointer; background:var(--qa-canvas); flex-shrink:0; transition:border-color .15s, box-shadow .15s; }',
      '.qa-thumb-opt img { width:100%; height:100%; object-fit:cover; display:block; }',
      '.qa-thumb-opt:hover { border-color:var(--qa-line-strong); }',
      '.qa-thumb-opt.is-selected { border-color:var(--qa-accent); box-shadow:0 0 0 2px var(--qa-accent); }',
      '.qa-thumb-none { display:flex; align-items:center; justify-content:center; font-size:11.5px; color:var(--qa-muted); }',
      '.qa-thumb-none.is-selected { color:var(--qa-accent-ink); background:var(--qa-accent-soft); }',
      '.qa-tag-suggestions { display:flex; flex-wrap:wrap; gap:5px; margin-top:2px; }',
      '.qa-tag-suggest { border:1px solid var(--qa-line); background:#fff; color:var(--qa-text); font-size:11.5px; padding:4px 10px; border-radius:999px; cursor:pointer; }',
      '.qa-tag-suggest:hover { border-color:var(--qa-accent); color:var(--qa-accent-ink); }',
      '.qa-field input, .qa-field select, .qa-field textarea { font-size:13px; padding:9px 11px; border:1px solid var(--qa-line); border-radius:10px; color:var(--qa-ink); background:#fff; resize:vertical; transition:border-color .15s, box-shadow .15s; }',
      '.qa-field input:focus, .qa-field select:focus, .qa-field textarea:focus { outline:none; border-color:var(--qa-accent); box-shadow:0 0 0 3px rgba(91,91,214,.16); }',
      '.qa-actions { display:flex; justify-content:flex-end; gap:8px; margin-top:18px; }',
      '.qa-btn { height:38px; padding:0 18px; border-radius:10px; border:1px solid var(--qa-line); background:#fff; font-size:13px; cursor:pointer; color:var(--qa-text); }',
      '.qa-btn:hover { border-color:var(--qa-line-strong); color:var(--qa-ink); }',
      '.qa-btn:focus-visible, .qa-thumb-opt:focus-visible, .qa-tag-suggest:focus-visible { outline:2px solid var(--qa-accent); outline-offset:2px; }',
      '.qa-btn-primary { background:var(--qa-accent); color:#fff; border-color:var(--qa-accent); font-weight:700; }',
      '.qa-btn-primary:hover { background:var(--qa-accent-ink); border-color:var(--qa-accent-ink); color:#fff; }',
      '.qa-btn-primary:disabled { opacity:.6; cursor:default; }'
    ].join('\n');
  }

  init();
})();
