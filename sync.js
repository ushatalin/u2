/* ==========================================================================
   USHATALUS — общая синхронизация состояния между браузерами.
   --------------------------------------------------------------------------
   Статическая сборка для GitHub Pages не имеет своего сервера, поэтому
   состояние хранится во внешнем key-value хранилище. По умолчанию это
   textdb.online (без регистрации и ключей). Комнату можно выбрать параметром
   ?room=... или через window.USHA_SYNC_CONFIG до загрузки этого скрипта.

   Документы (каждый пишется отдельно, чтобы изменения разных стримеров
   и разделов не затирали друг друга):
     s0..s5  — стример + его инвентарь/прокачка/дуэли
     fire    — журнал операций Храма Огня
     wheel   — состояние колеса фортуны (варианты, история, звук)
     flappy  — рекорд и история попыток Flappy Bird
     meta    — поколение сброса (epoch), чтобы очистка Храма Огня
               гарантированно разошлась по всем браузерам.

   Формат хранения: манифест документа (JSON) + пронумерованные чанки
   (base64url, при возможности gzip). Манифест пишется последним, поэтому
   читатель никогда не увидит наполовину записанный документ.
   ========================================================================== */
(function () {
  'use strict';

  var VERSION = 2;
  var DOC_IDS = ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 'fire', 'wheel', 'flappy'];
  var STREAMER_DOC = /^s[0-6]$/;
  // Статическая сборка для GitHub Pages: общее хранилище textdb.online.
  var DEFAULT_BASE = 'https://textdb.online';
  // Пользовательская остановка синхронизации запоминается в этом браузере.
  var STOP_KEY = 'ushatalus.event2.sync.stopped';
  var userStopped = false;
  try { userStopped = localStorage.getItem(STOP_KEY) === '1'; } catch (e) {}
  var explicitSyncOn = false;

  var config = {
    enabled: true,
    backend: 'textdb',           // 'textdb' | 'custom'
    baseUrl: DEFAULT_BASE,
    room: '',                    // пусто = автоматически по адресу страницы
    pollMs: 2500,                // частота опроса чужих изменений
    pushDelayMs: 650,            // задержка перед отправкой локальной правки
    detectMs: 400,               // как часто искать локальные изменения
    chunkSize: 18000,            // символов base64url в одном чанке (лимит URL ~32 КБ)
    headers: null                // дополнительные заголовки для custom backend
  };

  var params = null;
  try { params = new URLSearchParams(window.location.search || ''); } catch (e) { params = null; }
  if (params) {
    var syncParam = params.get('sync');
    if (syncParam === '0' || syncParam === 'off' || syncParam === 'false') config.enabled = false;
    if (params.get('sync') === '1' || params.get('sync') === 'on') { config.enabled = true; explicitSyncOn = true; }
    if (params.get('room')) config.room = params.get('room');
    var intervalParam = Number(params.get('syncInterval'));
    if (Number.isFinite(intervalParam) && intervalParam >= 500) config.pollMs = intervalParam;
  }

  config.baseUrl = String(config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(config.baseUrl)) config.baseUrl = DEFAULT_BASE;
  config.backend = String(config.backend || 'textdb').toLowerCase() === 'custom' ? 'custom' : 'textdb';
  config.chunkSize = Math.max(2000, Math.min(24000, Number(config.chunkSize) || 18000));
  config.pollMs = Math.max(800, Number(config.pollMs) || 2500);
  config.pushDelayMs = Math.max(50, Number(config.pushDelayMs) || 650);
  config.detectMs = Math.max(150, Number(config.detectMs) || 400);
  config.enabled = config.enabled !== false;
  if (userStopped) {
    // Явный ?sync=1 снимает пользовательскую остановку, иначе браузер остаётся офлайн.
    if (explicitSyncOn) {
      userStopped = false;
      try { localStorage.removeItem(STOP_KEY); } catch (e) {}
    } else {
      config.enabled = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Ключи комнаты и хранилища                                           */
  /* ------------------------------------------------------------------ */
  function normalizePathname(pathname) {
    var path = String(pathname || '/');
    path = path.replace(/\/index\.html?$/i, '/');
    if (path.charAt(path.length - 1) !== '/') path += '/';
    return path;
  }
  function hashToken(text) {
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b9;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x85ebca6b);
      h2 ^= h2 >>> 13;
    }
    return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
  }
  var autoRoom = 'auto:' + window.location.host + normalizePathname(window.location.pathname);
  var roomName = config.room ? String(config.room) : autoRoom;
  var roomToken = hashToken(roomName);
  var keyPrefix = 'ush2_' + roomToken;
  var metaKey = keyPrefix + '_meta';
  var metaStoreKey = 'ushatalus.event2.sync.v1.' + roomToken;
  var stopBaseStoreKey = 'ushatalus.event2.sync.stopped.v1.' + roomToken;

  function docKey(id) { return keyPrefix + '_' + id + '_m'; }
  function chunkKey(id, rev, index) { return keyPrefix + '_' + id + '_' + rev + '_' + index; }

  /* ------------------------------------------------------------------ */
  /* Вспомогательные функции                                             */
  /* ------------------------------------------------------------------ */
  function cloneJson(value) {
    if (value === undefined) return null;
    return JSON.parse(JSON.stringify(value));
  }
  function stableStringify(value) {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value === undefined ? null : value);
    }
    if (Array.isArray(value)) {
      var arr = [];
      for (var i = 0; i < value.length; i++) arr.push(stableStringify(value[i]));
      return '[' + arr.join(',') + ']';
    }
    var keys = Object.keys(value).sort();
    var parts = [];
    for (var k = 0; k < keys.length; k++) {
      var key = keys[k];
      if (value[key] === undefined) continue;
      parts.push(JSON.stringify(key) + ':' + stableStringify(value[key]));
    }
    return '{' + parts.join(',') + '}';
  }
  function isUnsafeKey(key) {
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
  }
  function plainText(value, limit) {
    return String(value == null ? '' : value).replace(/[<>]/g, '').slice(0, limit || 500);
  }
  function replaceObject(target, source) {
    Object.keys(target).forEach(function (key) {
      if (isUnsafeKey(key) || !(key in source)) delete target[key];
    });
    Object.keys(source).forEach(function (key) {
      if (!isUnsafeKey(key)) target[key] = source[key];
    });
  }
  function signatureOfEnvelope(env) {
    if (!env) return null;
    var copy = {};
    Object.keys(env).forEach(function (key) { copy[key] = env[key]; });
    copy.updatedAt = 0;
    return stableStringify(copy);
  }
  function fnv1a(text) {
    var hash = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16);
  }

  /* ------------------------------------------------------------------ */
  /* Кодирование/декодирование и чанки                                   */
  /* ------------------------------------------------------------------ */
  function bytesToB64url(bytes) {
    var binary = '';
    var step = 0x8000;
    for (var i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlToBytes(text) {
    var value = String(text).replace(/-/g, '+').replace(/_/g, '/');
    while (value.length % 4) value += '=';
    var binary = window.atob(value);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  async function gzipBytes(bytes) {
    if (typeof window.CompressionStream === 'undefined') return null;
    try {
      var stream = new Blob([bytes]).stream().pipeThrough(new window.CompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e) { return null; }
  }
  async function gunzipBytes(bytes) {
    if (typeof window.DecompressionStream === 'undefined') throw new Error('Браузер не поддерживает gzip');
    var stream = new Blob([bytes]).stream().pipeThrough(new window.DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function encodeEnvelope(env) {
    var text = JSON.stringify(env);
    var raw = new TextEncoder().encode(text);
    var gz = await gzipBytes(raw);
    var codec = 'j';
    var packed = raw;
    if (gz && gz.length + 16 < raw.length) { codec = 'g'; packed = gz; }
    var data = bytesToB64url(packed);
    var chunks = [];
    for (var offset = 0; offset < data.length; offset += config.chunkSize) {
      chunks.push(data.slice(offset, offset + config.chunkSize));
    }
    if (!chunks.length) chunks.push('');
    return { text: text, codec: codec, chunks: chunks, sum: fnv1a(text) };
  }
  async function decodeEnvelope(manifest, data) {
    var bytes = b64urlToBytes(data);
    if (manifest.c === 'g') bytes = await gunzipBytes(bytes);
    else if (manifest.c !== 'j') throw new Error('Неизвестный формат данных');
    var text = new TextDecoder().decode(bytes);
    if (manifest.sum && fnv1a(text) !== manifest.sum) throw new Error('Проверка целостности не пройдена');
    return JSON.parse(text);
  }

  /* ------------------------------------------------------------------ */
  /* Backend: textdb.online (по умолчанию) или простой custom KV         */
  /* custom: GET <base>/<key> -> текст значения (404 = нет ключа),       */
  /*         PUT <base>/<key> с телом-значением -> сохранить.            */
  /* ------------------------------------------------------------------ */
  var cacheBustCounter = 0;
  function cacheBuster() {
    cacheBustCounter = (cacheBustCounter + 1) % 1000000;
    return Date.now().toString(36) + '_' + cacheBustCounter;
  }
  var backend = {
    read: async function (key) {
      var url = config.baseUrl + '/' + encodeURIComponent(key) + '?_=' + cacheBuster();
      var options = { method: 'GET', cache: 'no-store' };
      if (config.headers) options.headers = config.headers;
      var response = await fetch(url, options);
      if (response.status === 404) return '';
      if (!response.ok) throw new Error('Чтение ' + key + ': HTTP ' + response.status);
      return await response.text();
    },
    write: async function (key, value, expectedRev) {
      var response;
      if (config.backend === 'custom') {
        var headers = { 'Content-Type': 'text/plain;charset=UTF-8' };
        if (config.headers) Object.keys(config.headers).forEach(function (name) { headers[name] = config.headers[name]; });
        if (expectedRev !== undefined) headers['X-U2-Expected'] = expectedRev || 'none';
        response = await fetch(config.baseUrl + '/' + encodeURIComponent(key), {
          method: 'PUT', headers: headers, body: String(value)
        });
      } else {
        var url = config.baseUrl + '/update/?key=' + encodeURIComponent(key) + '&value=' + encodeURIComponent(String(value));
        var options = { method: 'POST' };
        if (config.headers) options.headers = config.headers;
        response = await fetch(url, options);
      }
      if (!response.ok) throw new Error('Запись ' + key + ': HTTP ' + response.status);
      return true;
    }
  };

  /* ------------------------------------------------------------------ */
  /* Состояние синхронизации                                             */
  /* ------------------------------------------------------------------ */
  var ready = false;
  var syncing = false;
  var queuedSync = false;
  var localEpoch = 0;
  var remoteEpoch = 0;
  var updatedAt = {};
  var lastSig = {};
  var baselineSig = {};
  var dirty = {};
  var remoteCache = {};
  var lastSeenRev = {};
  var lastStamp = 0;
  var errorFailures = 0;
  var retryAt = 0;
  var retryTimer = null;
  var pushTimer = null;
  var pollTimer = null;
  var detectTimer = null;
  var lastSyncAt = 0;
  var applyingRemote = false;
  var pendingUiRefresh = false;
  var hadWheelStoreAtInit = false;
  var fireResetBound = false;
  var waiters = [];
  var statusState = 'init';
  var statusDetail = '';

  function nextStamp() {
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    return lastStamp;
  }
  function noteRemoteStamp(stamp) {
    var value = Number(stamp) || 0;
    if (value > lastStamp) lastStamp = value;
  }

  /* ------------------------------------------------------------------ */
  /* Локальные снимки документов                                         */
  /* ------------------------------------------------------------------ */
  function freshInventory() {
    return {
      effects: [],
      history: [],
      vulgarityLimit: 0,
      maxVulgarity: 3,
      pokeballs: 0,
      skillPts: 0,
      skillEarned: 0,
      spentPts: 0,
      pokemonStats: {},
      pokemonBuilds: {},
      pendingWheels: { P: 0, N: 0, Ng: 0, G: 0 },
      cycleDrops: []
    };
  }
  function newEffectUid() {
    return 'e' + Math.random().toString(36).slice(2, 10);
  }
  function effectDefinitions() {
    var map = {};
    try {
      if (typeof EFFECTS_DB !== 'undefined' && EFFECTS_DB) {
        ['positive', 'neutral', 'negative', 'vulgarity'].forEach(function (category) {
          (EFFECTS_DB[category] || []).forEach(function (def) {
            if (def && typeof def.id === 'string') map[def.id] = { name: def.name, desc: def.desc || '', category: category };
          });
        });
      }
    } catch (e) {}
    return map;
  }
  // Данные из публичного внешнего хранилища нельзя считать доверенными:
  // названия/описания известных молитв берём из локальной базы, а служебные
  // строки, попадающие в innerHTML/атрибуты, очищаем.
  function sanitizeInventoryEffects(inv) {
    if (!Array.isArray(inv.effects)) { inv.effects = []; return; }
    var defs = effectDefinitions();
    inv.effects = inv.effects.filter(function (item) { return item && typeof item === 'object' && !Array.isArray(item); })
      .map(function (item) {
        var id = String(item.id == null ? '' : item.id);
        var def = defs[id];
        var next = item;
        if (def) {
          next.id = id;
          next.name = def.name;
          next.desc = def.desc;
          next.category = def.category;
        } else {
          if (!/^[A-Za-z0-9_-]{1,60}$/.test(id)) return null;
          next.id = id;
          next.name = plainText(item.name, 120);
          next.desc = plainText(item.desc, 1200);
          next.category = /^[a-z]{1,20}$/.test(String(item.category || '')) ? String(item.category) : 'neutral';
        }
        next.addedAt = plainText(item.addedAt, 40);
        if (typeof next.__uid !== 'string' || !/^[A-Za-z0-9_-]{1,48}$/.test(next.__uid)) next.__uid = newEffectUid();
        return next;
      });
  }
  function normalizeInventory(source) {
    var inv = (source && typeof source === 'object' && !Array.isArray(source)) ? cloneJson(source) : {};
    if (inv.pokemonStats && typeof inv.pokemonStats === 'object' && !Array.isArray(inv.pokemonStats)) {
      Object.keys(inv.pokemonStats).forEach(function (key) { if (isUnsafeKey(key)) delete inv.pokemonStats[key]; });
    }
    if (!Array.isArray(inv.effects)) inv.effects = [];
    if (!Array.isArray(inv.history)) inv.history = [];
    if (!Number.isFinite(Number(inv.vulgarityLimit)) || Number(inv.vulgarityLimit) < 0) inv.vulgarityLimit = 0;
    else inv.vulgarityLimit = Number(inv.vulgarityLimit);
    if (!Number.isFinite(Number(inv.maxVulgarity)) || Number(inv.maxVulgarity) < 1) inv.maxVulgarity = 3;
    else inv.maxVulgarity = Number(inv.maxVulgarity);
    if (!Number.isFinite(Number(inv.pokeballs))) inv.pokeballs = 0;
    else inv.pokeballs = Number(inv.pokeballs);
    if (!Number.isFinite(Number(inv.skillPts))) inv.skillPts = 0;
    else inv.skillPts = Number(inv.skillPts);
    if (!Number.isFinite(Number(inv.skillEarned))) inv.skillEarned = inv.skillPts;
    else inv.skillEarned = Number(inv.skillEarned);
    if (!Number.isFinite(Number(inv.spentPts))) inv.spentPts = 0;
    else inv.spentPts = Number(inv.spentPts);
    if (!inv.pokemonStats || typeof inv.pokemonStats !== 'object' || Array.isArray(inv.pokemonStats)) inv.pokemonStats = {};
    if (!inv.pokemonBuilds || typeof inv.pokemonBuilds !== 'object' || Array.isArray(inv.pokemonBuilds)) inv.pokemonBuilds = {};
    Object.keys(inv.pokemonBuilds).forEach(function (id) {
      if (isUnsafeKey(id) || !/^[A-G]$/.test(id)) { delete inv.pokemonBuilds[id]; return; }
      var build = inv.pokemonBuilds[id];
      if (!build || typeof build !== 'object' || Array.isArray(build)) inv.pokemonBuilds[id] = { talents: [] };
      else {
        if (!Array.isArray(build.talents)) build.talents = [];
        else build.talents = build.talents.filter(function (talentId) { return typeof talentId === 'string' && /^[a-z0-9-]{1,60}$/.test(talentId); }).slice(0, 40);
        if (typeof build.classId !== 'string' || !/^[a-z0-9-]{1,40}$/.test(build.classId)) build.classId = 'paladin';
        if (typeof build.specializationId !== 'string' || !/^[a-z0-9-]{1,40}$/.test(build.specializationId)) build.specializationId = '';
        build.specializationLocked = !!build.specializationLocked;
      }
    });
    if (!inv.pendingWheels || typeof inv.pendingWheels !== 'object' || Array.isArray(inv.pendingWheels)) {
      inv.pendingWheels = { P: 0, N: 0, Ng: 0, G: 0 };
    } else {
      ['P', 'N', 'Ng', 'G'].forEach(function (key) {
        inv.pendingWheels[key] = Number(inv.pendingWheels[key]) || 0;
      });
    }
    if (!Array.isArray(inv.cycleDrops)) inv.cycleDrops = [];
    else inv.cycleDrops = inv.cycleDrops.filter(function (d) { return d && typeof d === 'object' && typeof d.id === 'string'; })
      .map(function (d) { return { id: plainText(d.id, 60), category: /^[a-z]{1,20}$/.test(String(d.category || '')) ? d.category : '' }; });
    sanitizeInventoryEffects(inv);
    return inv;
  }
  function localDoc(id) {
    if (STREAMER_DOC.test(id)) {
      var idx = Number(id.slice(1));
      var streamers = window.__STREAMERS;
      var db = window.__INVENTORY_DB;
      var streamer = streamers && streamers[idx];
      var inventory = db && db[idx];
      if (!streamer || !inventory) return null;
      return {
        v: VERSION,
        epoch: localEpoch,
        updatedAt: Number(updatedAt[id]) || 0,
        streamer: cloneJson(streamer),
        inventory: cloneJson(inventory)
      };
    }
    if (id === 'fire') {
      var history = window.__FIRE_SYNC && typeof window.__FIRE_SYNC.get === 'function'
        ? window.__FIRE_SYNC.get() : [];
      return {
        v: VERSION,
        epoch: localEpoch,
        updatedAt: Number(updatedAt[id]) || 0,
        history: cloneJson(history)
      };
    }
    if (id === 'wheel') {
      var wheelState = window.__WHEEL_SYNC && typeof window.__WHEEL_SYNC.get === 'function'
        ? window.__WHEEL_SYNC.get() : { options: [], history: [], sound: false };
      return {
        v: VERSION,
        updatedAt: Number(updatedAt[id]) || 0,
        state: cloneJson(wheelState)
      };
    }
    if (id === 'flappy') {
      var flappyState = window.__FLAPPY_SYNC && typeof window.__FLAPPY_SYNC.get === 'function'
        ? window.__FLAPPY_SYNC.get() : { best: 0, attempts: [] };
      return {
        v: VERSION,
        updatedAt: Number(updatedAt[id]) || 0,
        best: Number(flappyState.best) || 0,
        attempts: cloneJson(flappyState.attempts || [])
      };
    }
    return null;
  }
  function signatureOf(id) {
    return signatureOfEnvelope(localDoc(id));
  }
  function isStatsDoc(id) {
    return STREAMER_DOC.test(id) || id === 'fire';
  }
  function hasDirty() {
    for (var i = 0; i < DOC_IDS.length; i++) if (dirty[DOC_IDS[i]]) return true;
    return false;
  }

  function isMeaningfulLocal(id) {
    if (STREAMER_DOC.test(id)) {
      var idx = Number(id.slice(1));
      var s = window.__STREAMERS && window.__STREAMERS[idx];
      var inv = window.__INVENTORY_DB && window.__INVENTORY_DB[idx];
      if (!s) return false;
      if (s.state && s.state !== 'idle') return true;
      if (s.game || s.timerStart != null || Number(s.accumulatedMs) > 0 || s.paused) return true;
      if (Array.isArray(s.records) && s.records.length) return true;
      if (Array.isArray(s.duels) && s.duels.length) return true;
      if (Number(s.effectPoints)) return true;
      if (s.appearance) return true;
      if (!inv) return false;
      if (Array.isArray(inv.effects) && inv.effects.length) return true;
      if (Array.isArray(inv.history) && inv.history.length) return true;
      if (Array.isArray(inv.cycleDrops) && inv.cycleDrops.length) return true;
      if (Number(inv.pokeballs) || Number(inv.skillPts) || Number(inv.skillEarned) || Number(inv.spentPts) || Number(inv.vulgarityLimit)) return true;
      if (inv.pendingWheels && ['P', 'N', 'Ng', 'G'].some(function (k) { return Number(inv.pendingWheels[k]) > 0; })) return true;
      if (inv.pokemonStats && Object.keys(inv.pokemonStats).length) return true;
      if (inv.pokemonBuilds && Object.keys(inv.pokemonBuilds).length) return true;
      return false;
    }
    if (id === 'fire') {
      var fire = window.__FIRE_SYNC && typeof window.__FIRE_SYNC.get === 'function' ? window.__FIRE_SYNC.get() : [];
      return Array.isArray(fire) && fire.length > 0;
    }
    if (id === 'wheel') return hadWheelStoreAtInit;
    if (id === 'flappy') {
      var fl = window.__FLAPPY_SYNC && typeof window.__FLAPPY_SYNC.get === 'function' ? window.__FLAPPY_SYNC.get() : null;
      return !!(fl && (Number(fl.best) > 0 || (Array.isArray(fl.attempts) && fl.attempts.length > 0)));
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* Обнаружение локальных правок                                       */
  /* ------------------------------------------------------------------ */
  function detectLocalChanges() {
    var changed = false;
    for (var i = 0; i < DOC_IDS.length; i++) {
      var id = DOC_IDS[i];
      var sig = signatureOf(id);
      if (sig == null) continue;
      if (sig !== lastSig[id]) {
        lastSig[id] = sig;
        if (sig === baselineSig[id]) {
          dirty[id] = false;
        } else {
          updatedAt[id] = nextStamp();
          dirty[id] = true;
          changed = true;
        }
      }
    }
    return changed;
  }

  /* ------------------------------------------------------------------ */
  /* Применение удалённых данных к живым объектам страницы               */
  /* ------------------------------------------------------------------ */
  function applyRemoteEnvelope(id, env) {
    if (STREAMER_DOC.test(id)) {
      var idx = Number(id.slice(1));
      var streamers = window.__STREAMERS;
      var db = window.__INVENTORY_DB;
      var s = streamers && streamers[idx];
      if (!s || !db) return false;
      var srcS = (env.streamer && typeof env.streamer === 'object' && !Array.isArray(env.streamer)) ? env.streamer : {};
      var keepName = s.name;
      var keepPokemonId = s.pokemonId;
      Object.keys(s).forEach(function (key) { if (isUnsafeKey(key) || !(key in srcS)) delete s[key]; });
      Object.keys(srcS).forEach(function (key) {
        if (isUnsafeKey(key) || key === 'name' || key === 'pokemonId') return;
        s[key] = cloneJson(srcS[key]);
      });
      if (typeof keepName === 'string') s.name = keepName;
      if (typeof keepPokemonId === 'string') s.pokemonId = keepPokemonId;
      if (typeof s.game === 'string') s.game = plainText(s.game, 240);
      if (typeof s.gameCover === 'string' && !/^https?:\/\//i.test(s.gameCover)) s.gameCover = '';
      if (typeof s.hltbUrl === 'string' && !/^https?:\/\//i.test(s.hltbUrl)) s.hltbUrl = '';
      if (typeof s.hltbGameId === 'string') s.hltbGameId = plainText(s.hltbGameId, 80);
      if (!Array.isArray(s.records)) s.records = [];
      s.records.forEach(function (record) {
        if (!record || typeof record !== 'object') return;
        if (typeof record.cover === 'string' && !/^https?:\/\//i.test(record.cover)) record.cover = '';
        if (typeof record.hltbUrl === 'string' && !/^https?:\/\//i.test(record.hltbUrl)) record.hltbUrl = '';
        if (typeof record.game === 'string') record.game = plainText(record.game, 240);
        if (record.finishedAt && !(record.finishedAt instanceof Date)) {
          var date = new Date(record.finishedAt);
          if (!isNaN(date.getTime())) record.finishedAt = date;
          else record.finishedAt = new Date();
        }
      });
      if (!Array.isArray(s.duels)) s.duels = [];
      if (s.state === undefined) s.state = 'idle';
      if (s.game === undefined) s.game = '';
      if (s.hltbH === undefined) s.hltbH = null;
      if (s.timerStart === undefined) s.timerStart = null;
      if (!Number.isFinite(Number(s.accumulatedMs))) s.accumulatedMs = 0;
      if (s.paused === undefined) s.paused = false;
      if (s.effectPoints === undefined) s.effectPoints = 0;
      if (typeof s.appearance === 'string') s.appearance = plainText(s.appearance, 40);
      else delete s.appearance;
      var targetInventory = db[idx];
      if (!targetInventory || typeof targetInventory !== 'object' || Array.isArray(targetInventory)) {
        db[idx] = freshInventory();
        targetInventory = db[idx];
      }
      replaceObject(targetInventory, normalizeInventory(env.inventory));
      return true;
    }
    if (id === 'fire') {
      if (!window.__FIRE_SYNC || typeof window.__FIRE_SYNC.set !== 'function') return false;
      window.__FIRE_SYNC.set(Array.isArray(env.history) ? env.history : []);
      return true;
    }
    if (id === 'wheel') {
      if (!window.__WHEEL_SYNC || typeof window.__WHEEL_SYNC.apply !== 'function') return false;
      return window.__WHEEL_SYNC.apply(cloneJson(env.state)) === true;
    }
    if (id === 'flappy') {
      if (!window.__FLAPPY_SYNC || typeof window.__FLAPPY_SYNC.apply !== 'function') return false;
      return window.__FLAPPY_SYNC.apply(cloneJson({ best: env.best, attempts: env.attempts })) === true;
    }
    return false;
  }

  function resetStatBaselines() {
    for (var i = 0; i < DOC_IDS.length; i++) {
      var id = DOC_IDS[i];
      if (!isStatsDoc(id)) continue;
      updatedAt[id] = 0;
      var env = localDoc(id);
      var sig = signatureOfEnvelope(env);
      lastSig[id] = sig;
      baselineSig[id] = sig;
      dirty[id] = false;
      lastSeenRev[id] = null;
      delete remoteCache[id];
    }
  }
  function clearStatsLocally() {
    var streamers = window.__STREAMERS || [];
    streamers.forEach(function (s) {
      if (!s) return;
      s.state = 'idle';
      s.game = '';
      s.hltbH = null;
      s.gameCover = '';
      s.hltbUrl = '';
      s.hltbGameId = '';
      s.timerStart = null;
      s.accumulatedMs = 0;
      s.paused = false;
      s.viewing = false;
      s.socksRun = false;
      s.ticketUid = null;
      s.isFilm = false;
      s.records = [];
      s.duels = [];
      s.effectPoints = 0;
    });
    var db = window.__INVENTORY_DB;
    if (db) {
      Object.keys(db).forEach(function (key) { if (!/^[0-6]$/.test(key)) delete db[key]; });
      for (var idx = 0; idx < 7; idx++) {
        if (!db[idx] || typeof db[idx] !== 'object') db[idx] = {};
        replaceObject(db[idx], freshInventory());
      }
    }
    if (window.__FIRE_SYNC && typeof window.__FIRE_SYNC.set === 'function') window.__FIRE_SYNC.set([]);
  }
  function applyRemoteResetEpoch(newEpoch) {
    if (!(newEpoch > localEpoch)) return;
    localEpoch = newEpoch;
    saveLocalMeta();
    applyingRemote = true;
    try {
      window.__GAME_RESET_VERSION = (Number(window.__GAME_RESET_VERSION) || 0) + 1;
      try { document.dispatchEvent(new Event('fire-stats-reset')); } catch (e) {}
      clearStatsLocally();
      resetStatBaselines();
    } finally {
      applyingRemote = false;
    }
    pendingUiRefresh = true;
  }

  /* ------------------------------------------------------------------ */
  /* Чтение и запись документов                                          */
  /* ------------------------------------------------------------------ */
  function makeRev() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
  async function readMeta() {
    var raw = await backend.read(metaKey);
    if (!raw) return { epoch: 0, ts: 0 };
    try {
      var parsed = JSON.parse(raw);
      return {
        epoch: Math.max(0, Math.floor(Number(parsed && parsed.epoch) || 0)),
        ts: Number(parsed && parsed.ts) || 0
      };
    } catch (e) {
      return { epoch: 0, ts: 0 };
    }
  }
  async function writeMeta(epoch) {
    await backend.write(metaKey, JSON.stringify({ v: VERSION, epoch: Number(epoch) || 0, ts: Date.now() }));
  }
  async function readManifest(id) {
    var raw = await backend.read(docKey(id));
    if (!raw) return null;
    var manifest;
    try { manifest = JSON.parse(raw); } catch (e) { throw new Error('Повреждённый манифест документа ' + id); }
    if (!manifest || typeof manifest !== 'object') throw new Error('Пустой манифест документа ' + id);
    if (typeof manifest.rev !== 'string' || !/^[0-9a-zA-Z_-]{1,40}$/.test(manifest.rev)) {
      throw new Error('Некорректная ревизия документа ' + id);
    }
    if (!validEnvelope(id, manifest.env)) throw new Error('Некорректное содержимое документа ' + id);
    return {
      rev: manifest.rev,
      env: manifest.env,
      ts: Number(manifest.ts) || 0
    };
  }
  function validEnvelope(id, env) {
    if (!env || typeof env !== 'object' || Array.isArray(env)) return false;
    if (STREAMER_DOC.test(id)) {
      return !!(env.streamer && typeof env.streamer === 'object' && !Array.isArray(env.streamer)
        && env.inventory && typeof env.inventory === 'object' && !Array.isArray(env.inventory));
    }
    if (id === 'fire') return Array.isArray(env.history);
    if (id === 'wheel') {
      return !!(env.state && typeof env.state === 'object'
        && Array.isArray(env.state.options) && Array.isArray(env.state.history));
    }
    if (id === 'flappy') return Array.isArray(env.attempts);
    return false;
  }
  async function loadEnvelope(id, manifest) {
    var env = manifest.env;
    if (!validEnvelope(id, env)) throw new Error('Некорректное содержимое документа ' + id);
    if (isStatsDoc(id)) env.epoch = Math.max(0, Math.floor(Number(env.epoch) || 0));
    remoteCache[id] = { rev: manifest.rev, ts: manifest.ts, env: env };
    return env;
  }
  async function writeDocument(id, env) {
    var rev = makeRev();
    var manifest = {
      v: VERSION,
      rev: rev,
      env: env,
      ts: Date.now()
    };
    await backend.write(docKey(id), JSON.stringify(manifest), lastSeenRev[id] || 'none');
    return { rev: rev, ts: manifest.ts, manifest: manifest };
  }

  /* ------------------------------------------------------------------ */
  /* Применение и отправка с фиксацией базовых подписей                  */
  /* ------------------------------------------------------------------ */
  function noteApplied(id) {
    if (STREAMER_DOC.test(id) || id === 'fire') pendingUiRefresh = true;
  }
  async function applyAndCommit(id, manifest, env) {
    var applied = applyRemoteEnvelope(id, env);
    if (!applied) return { applied: false, deferred: true };
    updatedAt[id] = Number(env.updatedAt) || 0;
    noteRemoteStamp(updatedAt[id]);
    var sig = signatureOf(id);
    baselineSig[id] = sig;
    lastSig[id] = sig;
    dirty[id] = false;
    lastSeenRev[id] = manifest.rev;
    remoteCache[id] = { rev: manifest.rev, ts: manifest.ts, env: env };
    noteApplied(id);
    return { applied: true };
  }
  async function pushAndCommit(id, env) {
    if (!env) return { pushed: false };
    var written = await writeDocument(id, env);
    lastSeenRev[id] = written.rev;
    remoteCache[id] = { rev: written.rev, ts: written.ts, env: env };
    noteRemoteStamp(env.updatedAt);
    var pushedSig = signatureOfEnvelope(env);
    var currentSig = signatureOf(id);
    baselineSig[id] = pushedSig;
    if (currentSig === pushedSig) {
      updatedAt[id] = Number(env.updatedAt) || 0;
      lastSig[id] = currentSig;
      dirty[id] = false;
    } else {
      // Пока шла запись, пользователь успел что-то изменить: отправим ещё раз.
      if (!dirty[id] || (Number(updatedAt[id]) || 0) <= (Number(env.updatedAt) || 0)) {
        updatedAt[id] = nextStamp();
      }
      lastSig[id] = currentSig;
      dirty[id] = true;
    }
    return { pushed: true };
  }
  async function processDoc(id, manifest) {
    var wasDirty = !!dirty[id];
    if (!manifest) {
      if (wasDirty || isMeaningfulLocal(id)) {
        if (!dirty[id]) {
          updatedAt[id] = nextStamp();
          dirty[id] = true;
          lastSig[id] = signatureOf(id);
        }
        var envToPush = localDoc(id);
        if (!envToPush) { dirty[id] = false; return {}; }
        return await pushAndCommit(id, envToPush);
      }
      lastSeenRev[id] = null;
      delete remoteCache[id];
      return {};
    }

    // Ревизия уже обработана и локальных правок нет — читать чанки не нужно.
    if (!wasDirty && lastSeenRev[id] === manifest.rev) return {};

    var env = await loadEnvelope(id, manifest);

    // Пока читали документ, локальное состояние (или таймер обнаружения) могло измениться.
    detectLocalChanges();
    wasDirty = !!dirty[id];

    if (isStatsDoc(id)) {
      var remoteDocEpoch = Math.max(0, Math.floor(Number(env.epoch) || 0));
      if (remoteDocEpoch < localEpoch) {
        // Документ из старого поколения (до сброса) — перезаписываем актуальным пустым/локальным.
        if (!dirty[id]) {
          updatedAt[id] = nextStamp();
          dirty[id] = true;
          lastSig[id] = signatureOf(id);
        }
        lastSeenRev[id] = manifest.rev;
        return await pushAndCommit(id, localDoc(id));
      }
      if (remoteDocEpoch > localEpoch) {
        applyRemoteResetEpoch(remoteDocEpoch);
        wasDirty = !!dirty[id];
      }
    }

    if (wasDirty) {
      // Если удалённая ревизия не менялась с прошлой синхронизации — просто отправляем локальное.
      if (lastSeenRev[id] === manifest.rev) {
        return await pushAndCommit(id, localDoc(id));
      }
      // Обе стороны изменили один документ: побеждает более свежая правка.
      var localStamp = Number(updatedAt[id]) || 0;
      var remoteStamp = Number(env.updatedAt) || 0;
      if (localStamp > remoteStamp) {
        lastSeenRev[id] = manifest.rev;
        return await pushAndCommit(id, localDoc(id));
      }
      return await applyAndCommit(id, manifest, env);
    }
    return await applyAndCommit(id, manifest, env);
  }

  /* ------------------------------------------------------------------ */
  /* Один цикл: метаданные поколения -> манифесты -> документы           */
  /* ------------------------------------------------------------------ */
  async function syncCycle() {
    pendingUiRefresh = false;

    var meta = await readMeta();
    remoteEpoch = meta.epoch;
    if (meta.epoch > localEpoch) {
      applyRemoteResetEpoch(meta.epoch);
    } else if (localEpoch > meta.epoch) {
      await writeMeta(localEpoch);
      remoteEpoch = localEpoch;
    }

    detectLocalChanges();
    var manifests = await Promise.all(DOC_IDS.map(function (id) { return readManifest(id); }));
    detectLocalChanges();

    for (var i = 0; i < DOC_IDS.length; i++) {
      await processDoc(DOC_IDS[i], manifests[i]);
    }

    if (localEpoch > remoteEpoch) {
      await writeMeta(localEpoch);
      remoteEpoch = localEpoch;
    }

    if (pendingUiRefresh) {
      pendingUiRefresh = false;
      document.dispatchEvent(new Event('inventory-change'));
    }
    detectLocalChanges();
    if (hasDirty()) queuedSync = true;
  }

  /* ------------------------------------------------------------------ */
  /* Статус в интерфейсе                                                 */
  /* ------------------------------------------------------------------ */
  function setStatus(state, detail) {
    statusState = state;
    statusDetail = detail ? String(detail.message || detail) : '';
    var el = document.getElementById('sync-status');
    if (!el) return;
    el.setAttribute('data-state', state);
    var labels = {
      init: 'Подключение…',
      syncing: 'Синхронизация…',
      ok: 'Синхр. ✓',
      error: 'Синхр.: ошибка',
      offline: 'Офлайн',
      local: 'Только этот браузер',
      stopped: 'Синхр. выкл.'
    };
    el.textContent = labels[state] || state;
    var title = [];
    if (config.enabled) {
      title.push('Комната: ' + (config.room ? String(config.room) : 'авто (' + window.location.host + ')'));
      title.push('Ключ: ' + roomToken);
      if (lastSyncAt) title.push('Последняя синхронизация: ' + new Date(lastSyncAt).toLocaleTimeString('ru-RU'));
      if (statusDetail) title.push('Статус: ' + statusDetail);
      title.push('Нажмите, чтобы синхронизироваться сейчас.');
    } else {
      title.push(userStopped
        ? 'Синхронизация остановлена: данные хранятся только в этом браузере.'
        : 'Синхронизация отключена: данные хранятся только в этом браузере.');
      title.push('Включить: кнопка ▶ рядом или параметр ?sync=1.');
    }
    el.title = title.join('\n');
  }
  function disabledState() {
    return userStopped ? 'stopped' : 'local';
  }

  /* ------------------------------------------------------------------ */
  /* Очередь и таймеры                                                   */
  /* ------------------------------------------------------------------ */
  function flushWaiters() {
    if (!waiters.length) return;
    var list = waiters;
    waiters = [];
    var info = publicState();
    list.forEach(function (resolve) { try { resolve(info); } catch (e) {} });
  }
  function requestSync(immediate) {
    if (!ready || !config.enabled) return;
    if (syncing) { queuedSync = true; return; }
    clearTimeout(pushTimer);
    pushTimer = null;
    if (immediate) {
      runSync();
      return;
    }
    var delay = config.pushDelayMs;
    if (retryAt > Date.now()) delay = Math.max(delay, retryAt - Date.now());
    pushTimer = setTimeout(function () { pushTimer = null; runSync(); }, delay);
  }
  function retryTimerFire() {
    retryTimer = null;
    if (syncing) { queuedSync = true; return; }
    if (navigator.onLine === false) { setStatus('offline'); return; }
    runSync();
  }
  async function runSync() {
    if (!ready || !config.enabled || syncing) {
      if (syncing) queuedSync = true;
      return;
    }
    if (navigator.onLine === false) {
      setStatus('offline');
      flushWaiters();
      return;
    }
    syncing = true;
    // Фоновый опрос без локальных правок не переключает индикатор, чтобы он не мигал.
    if (statusState !== 'ok' || hasDirty()) setStatus('syncing');
    try {
      detectLocalChanges();
      await syncCycle();
      errorFailures = 0;
      retryAt = 0;
      clearTimeout(retryTimer);
      retryTimer = null;
      lastSyncAt = Date.now();
      if (config.enabled) setStatus('ok');
    } catch (err) {
      if (!config.enabled) {
        // Синхронизацию остановили, пока запрос был в пути: повтор не планируем.
        setStatus(disabledState());
      } else {
        errorFailures++;
        var wait = Math.min(30000, errorFailures * 1500);
        retryAt = Date.now() + wait;
        setStatus('error', err && err.message ? err.message : err);
        console.warn('[USHA sync] Ошибка синхронизации:', err);
        clearTimeout(retryTimer);
        retryTimer = setTimeout(retryTimerFire, wait);
      }
    } finally {
      syncing = false;
      if (queuedSync && !retryAt && config.enabled) {
        queuedSync = false;
        clearTimeout(pushTimer);
        pushTimer = setTimeout(function () { pushTimer = null; runSync(); }, 0);
      } else {
        queuedSync = false;
        flushWaiters();
      }
    }
  }
  function detectTick() {
    if (!ready) return;
    if (detectLocalChanges()) {
      if (config.enabled) requestSync(false);
    }
  }
  function pollTick() {
    if (!ready || !config.enabled) return;
    if (document.hidden) return;
    if (Date.now() < retryAt) return;
    requestSync(true);
  }

  /* ------------------------------------------------------------------ */
  /* Локальный сброс статистики из Храма Огня                            */
  /* ------------------------------------------------------------------ */
  function onFireStatsReset() {
    if (!ready || applyingRemote) return;
    // Новое поколение: старые документы, оставшиеся у других браузеров,
    // будут проигнорированы и перезаписаны пустыми в этом поколении.
    localEpoch = Math.max(Date.now(), localEpoch + 1, lastStamp + 1);
    lastStamp = localEpoch;
    saveLocalMeta();
    detectLocalChanges();
    if (config.enabled) requestSync(false);
  }

  function saveLocalMeta() {
    try {
      localStorage.setItem(metaStoreKey, JSON.stringify({
        v: VERSION,
        epoch: localEpoch,
        room: roomName,
        savedAt: Date.now()
      }));
    } catch (e) {}
  }
  function loadLocalMeta() {
    try {
      var raw = localStorage.getItem(metaStoreKey);
      if (!raw) return;
      var saved = JSON.parse(raw);
      localEpoch = Math.max(0, Math.floor(Number(saved && saved.epoch) || 0));
    } catch (e) { localEpoch = 0; }
  }

  function publicState() {
    return {
      ready: ready,
      enabled: config.enabled,
      backend: config.backend,
      baseUrl: config.baseUrl,
      room: roomName,
      roomToken: roomToken,
      status: statusState,
      detail: statusDetail,
      dirty: DOC_IDS.filter(function (id) { return !!dirty[id]; }),
      localEpoch: localEpoch,
      remoteEpoch: remoteEpoch,
      lastSyncAt: lastSyncAt,
      syncing: syncing,
      stoppedByUser: userStopped
    };
  }
  function syncNow() {
    return new Promise(function (resolve) {
      if (!ready) {
        waiters.push(resolve);
        return;
      }
      if (!config.enabled) { resolve(publicState()); return; }
      waiters.push(resolve);
      retryAt = 0;
      errorFailures = 0;
      clearTimeout(retryTimer);
      retryTimer = null;
      clearTimeout(pushTimer);
      pushTimer = null;
      requestSync(true);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Инициализация                                                       */
  /* ------------------------------------------------------------------ */
  function bindUi() {
    var el = document.getElementById('sync-status');
    if (el) {
      el.addEventListener('click', function () {
        if (!config.enabled) return;
        syncNow();
      });
    }
    var toggle = document.getElementById('sync-toggle');
    if (toggle) {
      toggle.addEventListener('click', function () {
        if (config.enabled) stopSyncByUser();
        else startSyncByUser();
      });
    }
    updateSyncToggle();
    window.addEventListener('online', function () {
      retryAt = 0;
      errorFailures = 0;
      clearTimeout(retryTimer);
      retryTimer = null;
      requestSync(true);
    });
    window.addEventListener('offline', function () {
      if (config.enabled) setStatus('offline');
    });
    document.addEventListener('visibilitychange', function () {
      if (!config.enabled) return;
      if (document.hidden) {
        if (hasDirty()) requestSync(true);
      } else {
        retryAt = 0;
        requestSync(true);
      }
    });
  }

  function updateSyncToggle() {
    var btn = document.getElementById('sync-toggle');
    if (!btn) return;
    var active = !!config.enabled;
    btn.textContent = active ? '⏸' : '▶';
    btn.setAttribute('data-state', active ? 'on' : 'off');
    btn.setAttribute('aria-pressed', String(!active));
    btn.setAttribute('aria-label', active ? 'Остановить синхронизацию' : 'Включить синхронизацию');
    btn.title = active
      ? 'Остановить синхронизацию: новые изменения останутся только в этом браузере'
      : 'Включить синхронизацию';
  }
  function startSyncTimers() {
    if (!fireResetBound) {
      fireResetBound = true;
      document.addEventListener('fire-stats-reset', onFireStatsReset);
    }
    if (detectTimer === null) detectTimer = setInterval(detectTick, config.detectMs);
    if (pollTimer === null) pollTimer = setInterval(pollTick, config.pollMs);
  }
  function stopSyncTimers() {
    if (detectTimer !== null) { clearInterval(detectTimer); detectTimer = null; }
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
    if (pushTimer !== null) { clearTimeout(pushTimer); pushTimer = null; }
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    queuedSync = false;
    retryAt = 0;
    errorFailures = 0;
  }
  function saveStoppedSnapshot() {
    // Снимок нужен, чтобы после перезагрузки в режиме остановки отличить
    // локальные правки, сделанные во время остановки, от уже синхронизированных.
    try {
      localStorage.setItem(stopBaseStoreKey, JSON.stringify({
        v: 1,
        roomToken: roomToken,
        savedAt: Date.now(),
        lastSig: lastSig,
        baselineSig: baselineSig,
        dirty: dirty
      }));
    } catch (e) {}
  }
  function clearStoppedSnapshot() {
    try { localStorage.removeItem(stopBaseStoreKey); } catch (e) {}
  }
  function loadStoppedSnapshot() {
    try {
      var raw = localStorage.getItem(stopBaseStoreKey);
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (!data || data.roomToken !== roomToken) return null;
      return data;
    } catch (e) { return null; }
  }
  function stopSyncByUser() {
    if (!config.enabled) return;
    detectLocalChanges();
    saveStoppedSnapshot();
    userStopped = true;
    try { localStorage.setItem(STOP_KEY, '1'); } catch (e) {}
    config.enabled = false;
    stopSyncTimers();
    setStatus('stopped');
    updateSyncToggle();
  }
  function startSyncByUser() {
    if (config.enabled) return;
    userStopped = false;
    try { localStorage.removeItem(STOP_KEY); } catch (e) {}
    config.enabled = true;
    // Пока синхронизация была остановлена, правки не отслеживались: считаем их свежими.
    detectLocalChanges();
    for (var i = 0; i < DOC_IDS.length; i++) {
      if (dirty[DOC_IDS[i]]) updatedAt[DOC_IDS[i]] = nextStamp();
    }
    clearStoppedSnapshot();
    setStatus('syncing');
    updateSyncToggle();
    startSyncTimers();
    requestSync(true);
  }

  function startSync() {
    if (ready) return;
    ready = true;
    bindUi();
    if (!config.enabled) {
      setStatus(disabledState());
      flushWaiters();
      return;
    }
    if (explicitSyncOn) clearStoppedSnapshot();
    startSyncTimers();
    setStatus('syncing');
    requestSync(true);
  }

  function init() {
    // Ждём, пока все модули страницы (трекер, инвентарь, Храм, колесо, Flappy)
    // создадут свои объекты и подписки DOMContentLoaded.
    if (!window.__STREAMERS || !window.__INVENTORY_DB) {
      setTimeout(init, 50);
      return;
    }
    hadWheelStoreAtInit = false;
    try { hadWheelStoreAtInit = localStorage.getItem('event2.wheel-of-choice.v1') !== null; } catch (e) {}
    loadLocalMeta();
    var stopSnap = userStopped ? loadStoppedSnapshot() : null;
    for (var i = 0; i < DOC_IDS.length; i++) {
      var id = DOC_IDS[i];
      updatedAt[id] = 0;
      var sig = signatureOf(id);
      if (stopSnap && stopSnap.lastSig && typeof stopSnap.lastSig[id] === 'string') {
        lastSig[id] = stopSnap.lastSig[id];
        baselineSig[id] = (stopSnap.baselineSig && typeof stopSnap.baselineSig[id] === 'string') ? stopSnap.baselineSig[id] : sig;
        dirty[id] = !!(stopSnap.dirty && stopSnap.dirty[id]);
      } else {
        lastSig[id] = sig;
        baselineSig[id] = sig;
        dirty[id] = false;
      }
    }
    // В режиме остановки тоже отмечаем правки, сделанные после перезагрузки,
    // чтобы при возобновлении они ушли как свежие (сеть при этом не трогаем).
    if (stopSnap) detectLocalChanges();
    startSync();
  }

  window.USHA_SYNC = {
    version: VERSION,
    get ready() { return ready; },
    get room() { return roomName; },
    get roomToken() { return roomToken; },
    get config() { return config; },
    get state() { return publicState(); },
    syncNow: syncNow,
    // Ручная проверка/отладка из консоли.
    docs: DOC_IDS.slice()
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(init, 0); }, { once: true });
  } else {
    setTimeout(init, 0);
  }
})();
