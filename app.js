/**
 * app.js — 公務車預約平台 前端（純 JavaScript，無需建置）
 *
 * 呼叫後端：POST text/plain JSON 到 Apps Script Web App（避免 CORS 預檢）
 * 時區：一律以台灣時間 (UTC+8) 送出與顯示，不受手機時區設定影響
 */
(function () {
  'use strict';

  var CFG = window.APP_CONFIG || {};
  var TOKEN_KEY = 'cbp_token';
  var USER_KEY = 'cbp_user';
  var TZ_OFFSET_MS = 8 * 3600 * 1000;

  // 前端版本號：顯示在頁尾，志工回報問題時可對照是否載到新版
  // 每次改版時與 index.html 的 ?v= 一起更新（格式：階段.子項.?v 號）
  var APP_VERSION = '3.3.20';
  var DEFAULT_CONTACT = '如有問題請找 SE'; // 後端未提供「聯絡窗口」時的預設文字

  var state = {
    token: null,
    user: null,
    config: null,
    tab: 'book',
    search: null, // 最近一次查詢的起訖時間 { start, end }
    lineIdToken: null, // 在 LINE 內開啟時，LIFF 取得的 ID token（由後端向 LINE 驗證）
    bindMode: false,   // true＝登入表單用於「LINE 第一次綁定」
    calMode: 'week',   // 行事曆模式：week＝7 天、month＝月曆
    calFrom: null,     // 7 天模式起始日（台灣時間當天 00:00 的毫秒值）
    calMonth: null,    // 月曆模式的年月 { y, m（0～11） }
    calKey: null,      // 最近一次查詢的範圍（避免慢回應覆蓋新畫面）
    calShown: null,    // 目前畫面上資料的範圍 { from, days }
    calData: null,     // 行事曆最近一次查詢結果
    extendLink: null,  // 12/22 業主需求 4：從逾時推播「延長借車時間」開啟 { bid }
    deepLink: null,    // 第三階段 3-3：從 LINE 需求推播按鈕開啟 { rid, act: 'accept'|'decline'|'' }
    joinCode: null     // 12/20 業主需求 6：自助加入連結的邀請碼（?join=…）
  };

  var userNavigated = false; // 使用者是否已自己點過分頁／首頁（啟動時的身分確認不覆蓋使用者的選擇）
  var startingUp = false;    // 開啟階段：讀取類請求不蓋全畫面轉圈（3.3.18）
  /** 開啟階段不顯示轉圈的動作；送出、查詢空車等使用者自己按的操作仍照常轉圈 */
  var STARTUP_QUIET = ['config', 'me', 'lineLogin', 'calendar', 'myBookings', 'requests', 'adminBookings', 'adminVehicles'];
  var CAL_DAYS = 7;
  var DAY_MS = 24 * 3600 * 1000;
  var VALID_TABS = ['book', 'calendar', 'request', 'mine', 'admin'];

  /* ============================================================
   * 小工具
   * ============================================================ */

  function $(sel) { return document.querySelector(sel); }

  /** HTML 跳脫：所有來自後端／試算表的文字都必須經過此函式 */
  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, val) {
    try {
      if (val === null) localStorage.removeItem(key); else localStorage.setItem(key, val);
    } catch (e) { /* 無痕模式等情況下忽略 */ }
  }

  /** Date → datetime-local 輸入框格式（台灣時間），例：2026-12-08T09:00 */
  function toLocalInput(date) {
    return new Date(date.getTime() + TZ_OFFSET_MS).toISOString().slice(0, 16);
  }

  /** datetime-local 值 → 帶 +08:00 的 ISO 字串 */
  function fromLocalInput(v) {
    return v ? v + ':00+08:00' : '';
  }

  var fmtDT = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false
  });
  var fmtTime = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false
  });
  var fmtDay = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'
  });

  /** 顯示時段：同一天只顯示一次日期 */
  function fmtRange(startIso, endIso) {
    var s = new Date(startIso), e = new Date(endIso);
    if (fmtDay.format(s) === fmtDay.format(e)) return fmtDT.format(s) + ' – ' + fmtTime.format(e);
    return fmtDT.format(s) + ' – ' + fmtDT.format(e);
  }

  /** 「已預約、尚未取車」（舊資料「已核准」視同；與後端 isBookedStatus_ 相同） */
  function isBooked(status) { return status === '已預約' || status === '已核准'; }

  var STATUS_CLASS = {
    // 顏色與行事曆時間軸一致：已預約＝藍、已取車（使用中）＝綠
    '已預約': 'primary', '待核准': 'warn', '已核准': 'primary', '已取車': 'ok',
    '已還車': '', '已取消': '', '已駁回': 'danger',
    '可用': 'ok', '停用': 'danger', '保養中': 'warn',
    '待接單': 'warn', '已接單': 'ok', '已過期': '' // 第三階段 3-3：用車需求
  };
  function badge(status, overdue) {
    if (overdue) return '<span class="badge danger">逾時未還</span>';
    return '<span class="badge ' + (STATUS_CLASS[status] || '') + '">' + esc(status) + '</span>';
  }

  var toastTimer = null;
  function toast(msg, isError) {
    var el = $('#toast');
    el.textContent = msg;
    el.className = 'toast' + (isError ? ' error' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, isError ? 5000 : 2500);
  }

  var loadingCount = 0;
  function setLoading(on) {
    loadingCount += on ? 1 : -1;
    if (loadingCount < 0) loadingCount = 0;
    $('#loading').hidden = loadingCount === 0;
  }

  /* ============================================================
   * API
   * ============================================================ */

  var LOGIN_ACTIONS = ['login', 'lineLogin', 'lineBind', 'join'];
  /** 會寫入資料的動作（逾時時提示先確認，避免重複送出） */
  var WRITE_ACTIONS = ['createBooking', 'cancelBooking', 'extendBooking', 'pickup', 'pickupMeter', 'returnVehicle',
    'setVehicleStatus', 'lineBind', 'join',
    'createRequest', 'acceptRequest', 'declineRequest', 'cancelRequest', 'setRequestNotify'];
  var API_TIMEOUT_MS = 20000;

  /**
   * @param {Object} [opts] { timeout: 毫秒（預設 20 秒）, silent: true＝不顯示全畫面轉圈（照片背景上傳用） }
   */
  function api(action, params, opts) {
    opts = opts || {};
    if (!CFG.API_URL) {
      return Promise.reject(new Error('尚未設定 API_URL，請編輯 config.js'));
    }
    var body = Object.assign({ action: action, token: state.token }, params || {});
    var silent = !!opts.silent || (startingUp && STARTUP_QUIET.indexOf(action) >= 0);
    if (!silent) setLoading(true);

    // 逾時：Apps Script 偶爾在「取回結果」那一段卡住，避免畫面一直轉圈
    // 注意：逾時時後端可能已經執行完畢（例如預約已寫入），所以提示使用者先確認再重試
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, opts.timeout || API_TIMEOUT_MS) : null;

    return fetch(CFG.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      signal: ctrl ? ctrl.signal : undefined
    })
      .then(function (res) {
        if (!res.ok) throw new Error('連線錯誤（HTTP ' + res.status + '）');
        return res.json();
      }, function (err) {
        if (err && err.name === 'AbortError') {
          throw new Error(WRITE_ACTIONS.indexOf(action) >= 0
            ? '連線逾時。資料可能已經送出，請先到「我的預約」按重新整理確認，再決定是否重試'
            : '連線逾時，請再試一次');
        }
        throw new Error('無法連線，請檢查網路');
      })
      .then(function (json) {
        if (!json.ok) {
          var err = new Error(json.error || '發生錯誤');
          err.code = json.code;
          throw err;
        }
        return json.data;
      })
      .catch(function (err) {
        // 登入類 API 的 UNAUTHORIZED 是「帳密錯誤」，不是「登入失效」，不需要強制登出
        if (err.code === 'UNAUTHORIZED' && LOGIN_ACTIONS.indexOf(action) < 0) logout(true);
        throw err;
      })
      .finally(function () { clearTimeout(timer); if (!silent) setLoading(false); });
  }

  function handleError(err) {
    toast(err && err.message ? err.message : String(err), true);
  }

  /* ---------- 3.3.19：先顯示上次資料（存在本機，新資料到了再換掉） ---------- */

  var CACHE_KEY = 'cbp_cache';
  var CACHE_MAX_MS = 24 * 3600 * 1000; // 超過 24 小時不顯示

  /** 讀取上次資料 { at, key, data }；不是同一位志工、太舊或格式壞掉回傳 null */
  function readCache(name) {
    try {
      var box = JSON.parse(storageGet(CACHE_KEY) || 'null');
      if (!box || !state.user || box.code !== state.user.code) return null;
      var hit = box[name];
      return hit && Date.now() - hit.at < CACHE_MAX_MS ? hit : null;
    } catch (e) { return null; }
  }

  /** 存下這次讀到的資料（附志工代碼與時間）；聯絡電話請呼叫端先拿掉 */
  function writeCache(name, data, key) {
    if (!state.user) return;
    try {
      var box = JSON.parse(storageGet(CACHE_KEY) || 'null');
      if (!box || box.code !== state.user.code) box = { code: state.user.code };
      box[name] = { at: Date.now(), key: key || '', data: data };
      storageSet(CACHE_KEY, JSON.stringify(box));
    } catch (e) { /* 存不進去就算了，只是下次要等 */ }
  }

  /** 清單是空的且有上次資料：先畫出來，並記下資料時間（畫完仍是空的就不標示） */
  function showCached(sel, hit, draw) {
    var el = $(sel);
    if (!hit || el.innerHTML.trim()) return;
    try { draw(hit.data); } catch (e) { el.innerHTML = ''; storageSet(CACHE_KEY, null); return; }
    if (el.innerHTML.trim()) el.setAttribute('data-stale', hit.at);
  }

  /** 清單上方的提示列（text 空字串＝移除） */
  function setStaleNote(el, text, loading) {
    var note = el.previousElementSibling;
    if (!note || !note.classList.contains('stale-note')) note = null;
    if (!text) { if (note) note.remove(); return; }
    if (!note) {
      note = document.createElement('div');
      el.parentNode.insertBefore(note, el);
    }
    note.className = 'empty-hint stale-note' + (loading ? ' is-loading' : '');
    note.textContent = text;
  }

  /** 上次資料的時間：今天只顯示時間，其他日期加月日 */
  function staleTime(el) {
    var d = new Date(Number(el.getAttribute('data-stale')));
    return (fmtDay.format(d) === fmtDay.format(new Date()) ? '' : fmtMD.format(d) + ' ') + fmtTime.format(d);
  }

  /** 開始讀取：畫面上是上次資料 → 停用按鈕並標「更新中」；否則空清單顯示「載入中…」 */
  function markUpdating(selectors) {
    selectors.forEach(function (sel) {
      var el = $(sel);
      if (!el.getAttribute('data-stale')) { showListLoading([sel]); return; }
      // 上次資料上的按鈕（取車、還車、取消、接單…）要等新資料到才能按
      el.querySelectorAll('[data-act], [data-req-act]').forEach(function (b) { b.disabled = true; });
      setStaleNote(el, '更新中…（目前顯示 ' + staleTime(el) + ' 的資料）', true);
    });
  }

  /** 讀取失敗：保留上次資料並註明；沒有上次資料 → 顯示載入失敗 */
  function markFailed(selectors) {
    selectors.forEach(function (sel) {
      var el = $(sel);
      if (el.getAttribute('data-stale')) setStaleNote(el, '更新失敗，目前是 ' + staleTime(el) + ' 的資料，請按「重新整理」');
      else showListFailed([sel]);
    });
  }

  /** 新資料到了（或清除畫面）：拿掉提示與標記 */
  function markFresh(selectors) {
    selectors.forEach(function (sel) {
      var el = $(sel);
      el.removeAttribute('data-stale');
      setStaleNote(el, '');
    });
  }

  /** 清單還沒有資料時先放「載入中…」（否則空清單會顯示「目前沒有資料」）；已有內容不覆蓋 */
  function showListLoading(selectors) {
    selectors.forEach(function (sel) {
      var el = $(sel);
      if (!el.innerHTML.trim()) el.innerHTML = '<div class="empty-hint is-loading">載入中…</div>';
    });
  }

  /** 讀取失敗：把「載入中…」換成失敗說明 */
  function showListFailed(selectors) {
    selectors.forEach(function (sel) {
      var hint = $(sel).querySelector('.is-loading');
      if (!hint) return;
      hint.classList.remove('is-loading');
      hint.textContent = '載入失敗，請按「重新整理」再試一次';
    });
  }

  /* ============================================================
   * 對話框（回傳 Promise：確定時 resolve 表單資料，取消時 resolve null）
   * ============================================================ */

  function openDialog(title, bodyHtml, okText, okClass) {
    var dlg = $('#dialog');
    $('#dialogTitle').textContent = title;
    $('#dialogBody').innerHTML = bodyHtml;
    var ok = $('#dialogOk');
    ok.textContent = okText || '確定';
    ok.className = 'btn ' + (okClass || 'primary');

    return new Promise(function (resolve) {
      var form = $('#dialogForm');
      function cleanup(result) {
        form.removeEventListener('submit', onSubmit);
        $('#dialogCancel').removeEventListener('click', onCancel);
        dlg.removeEventListener('cancel', onCancel);
        if (dlg.open) dlg.close();
        resolve(result);
      }
      function onSubmit(e) {
        e.preventDefault();
        if (!form.reportValidity()) return;
        var data = {};
        new FormData(form).forEach(function (v, k) { data[k] = v; });
        cleanup(data);
      }
      function onCancel(e) { if (e) e.preventDefault(); cleanup(null); }
      form.addEventListener('submit', onSubmit);
      $('#dialogCancel').addEventListener('click', onCancel);
      dlg.addEventListener('cancel', onCancel);
      dlg.showModal();
      var first = form.querySelector('#dialogBody input, #dialogBody select, #dialogBody textarea');
      if (first) first.focus();
    });
  }

  function fuelSelect(name) {
    var opts = (state.config && state.config.fuelOptions) || ['滿', '3/4', '1/2', '1/4', '低於1/4'];
    return '<select name="' + name + '" required><option value="">請選擇</option>' +
      opts.map(function (o) { return '<option>' + esc(o) + '</option>'; }).join('') + '</select>';
  }

  /* ============================================================
   * 登入 / 登出
   * ============================================================ */

  function setSession(token, user) {
    state.token = token;
    state.user = user;
    storageSet(TOKEN_KEY, token);
    storageSet(USER_KEY, user ? JSON.stringify(user) : null);
    if (!token) storageSet(CACHE_KEY, null); // 登出／登入失效：上次資料一起清（共用手機）
  }

  function logout(expired) {
    setSession(null, null);
    clearUserData();
    renderShell();
    if (expired) {
      toast('登入已失效，請重新登入', true);
      // 在 LINE 內：直接用 LINE 身分重新登入（例如資安 S2 上線後，管理者的舊登入要重新驗證）
      if (state.lineIdToken) lineAutoLogin();
    }
  }

  /**
   * 清除畫面上屬於上一位使用者的資料（共用裝置時，避免下一個人看到）
   * 自己登出、帳號停用、登入過期被強制登出，都會執行
   */
  function clearUserData() {
    // 對話框開著的話，用「取消」關閉，讓對話框的 Promise 正常結束，不會殘留事件
    if ($('#dialog').open) $('#dialogCancel').click();
    leaveTrip(); // 第三階段 3-2：取還車頁面（含照片縮圖）

    resetSearchForm();

    var my = $('#myList');
    my._bookings = [];
    my.innerHTML = '';
    markFresh(['#myList', '#reqOpen', '#reqMine', '#calBody']); // 3.3.19：拿掉「上次資料」提示

    $('#view-admin')._bookings = [];
    state.reqList = [];
    $('#reqNotify').checked = false; // 3.3.20：下一位使用者讀到自己的設定前不能勾
    $('#reqNotify').disabled = true;
    ['#adminInUse', '#adminRecent', '#adminVehicles', '#calBody', '#reqOpen', '#reqMine', '#reqAll'].forEach(function (sel) {
      $(sel).innerHTML = '';
    });
    state.deepLink = null;
    state.extendLink = null;
    state.calMode = 'week';
    state.calFrom = null;
    state.calMonth = null;
    state.calKey = null;
    state.calShown = null;
    state.calData = null;

    state.tab = null; // 下次登入時依身分決定預設分頁（defaultTab）
  }

  /**
   * 判斷非同步回應是否還屬於目前登入的人
   * 避免「請求送出後就登出」時，舊資料在回應回來後又被畫到畫面上
   */
  function isSameSession(token) {
    return !!token && token === state.token;
  }

  function onLogin(e) {
    e.preventDefault();
    var f = e.target;
    var params = { code: f.code.value.trim(), phone4: f.phone4.value.trim() };
    var binding = state.bindMode && !!state.lineIdToken;
    if (binding) params.idToken = state.lineIdToken;
    var action = binding ? 'lineBind' : 'login';

    api(action, params)
      .then(function (data) {
        // 資安 S2：管理者要再輸入 PIN，帶 pin 重送一次（取消＝不登入）
        if (!data.needPin) return data;
        return askAdminPin().then(function (pin) {
          if (!pin) return null;
          return api(action, Object.assign({ pin: pin }, params));
        });
      })
      .then(function (data) {
        if (!data) return;
        setSession(data.token, data.user);
        f.reset();
        setBindMode(false);
        renderShell();
        toast(binding ? '綁定完成，之後從 LINE 開啟會自動登入' : '歡迎，' + data.user.name);
      })
      .catch(function (err) {
        // LINE 登入資訊失效：改回一般登入，至少還能用代碼登入
        if (err.code === 'LINE_AUTH') setBindMode(false);
        handleError(err);
      });
  }

  /** 資安 S2：詢問管理者 PIN；回傳 6 位數字字串，取消時回傳 null */
  function askAdminPin() {
    return openDialog('管理者驗證',
      '<p class="hint">管理者帳號需要再輸入一組 6 位數 PIN。</p>' +
      '<label>管理者 PIN<input name="pin" type="password" inputmode="numeric" pattern="\\d{6}" maxlength="6" ' +
      'minlength="6" required autocomplete="one-time-code" placeholder="6 位數字" title="請輸入 6 位數字"></label>' +
      '<p class="hint">PIN 由系統負責人私訊提供；忘記時請洽系統負責人重設。</p>',
      '登入').then(function (data) { return data ? data.pin : null; });
  }

  /* ============================================================
   * 志工自助加入（12/20 業主需求 6）
   *   連結：…?join=邀請碼 → 輸入姓名、手機號碼 → 直接登入（在 LINE 內開啟時同時綁定 LINE）
   * ============================================================ */

  var OA_ADD_FRIEND_URL = 'https://line.me/R/ti/p/@185guowv'; // 官方帳號加好友（收通知用）

  /** 讀取網址的 ?join=；格式不對回傳 null */
  function readJoinParam() {
    try {
      var c = new URLSearchParams(location.search).get('join');
      return c && /^[A-Za-z0-9]{4,32}$/.test(c) ? c : null;
    } catch (e) { return null; }
  }

  /** 網址拿掉 join 參數（加入完成後重新整理不會再顯示加入表單） */
  function clearJoinParam() {
    state.joinCode = null;
    try {
      var u = new URL(location.href);
      u.searchParams['delete']('join'); // 用中括號：delete 是保留字，舊瀏覽器直接寫 .delete 會語法錯誤
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    } catch (e) { /* 舊瀏覽器忽略 */ }
  }

  function onJoin(e) {
    e.preventDefault();
    var f = e.target;
    api('join', {
      invite: state.joinCode,
      name: f.name.value.trim(),
      phone: f.phone.value.trim(),
      idToken: state.lineIdToken || ''
    }).then(function (data) {
      setSession(data.token, data.user);
      f.reset();
      clearJoinParam();
      setBindMode(false);
      renderShell();
      var inLine = !!state.lineIdToken;
      openDialog(data.isNew ? '歡迎加入！' : '歡迎回來',
        '<div class="join-done">' +
        '<p>' + esc(data.user.name) + '，' + (data.isNew ? '已經完成加入。' : '您已經是成員了，已幫您登入。') + '</p>' +
        '<p><b>下次登入</b>：姓名＋電話末四碼' + (inLine ? '；從 LINE 開啟會自動登入' : '') + '。</p>' +
        '<p>要收到預約、接單等通知，請加官方帳號好友：<br><a href="' + OA_ADD_FRIEND_URL + '" target="_blank" rel="noopener">👉 加入「天德公車預約管理系統」</a></p>' +
        (data.user.isDriver ? '' : '<p class="hint">目前是一般成員；需要開車請洽管理者開通駕駛權限。</p>') +
        '</div>', '開始使用').then(function () { /* 關閉即可 */ });
    }).catch(function (err) {
      if (err.code === 'LINE_AUTH') state.lineIdToken = null; // LINE 驗證失敗：改用一般加入（不綁 LINE）
      handleError(err);
    });
  }

  /* ============================================================
   * LINE 自動登入（第二階段 2-1）
   * ============================================================ */

  /** 登入表單切換為「LINE 第一次綁定」模式 */
  function setBindMode(on) {
    state.bindMode = on;
    $('#lineBindHint').hidden = !on;
    $('#btnLogin').textContent = on ? '綁定 LINE 並登入' : '登入';
  }

  /**
   * 是否在 LINE App 內開啟
   * 先用 User-Agent 粗判，避免在電腦瀏覽器初始化 LIFF；確定在 LINE 內才呼叫 liff.init
   */
  function maybeInLine() {
    return !!CFG.LIFF_ID && /\bLine\//i.test(navigator.userAgent);
  }

  var LIFF_SDK_URL = 'https://static.line-scdn.net/liff/edge/2/sdk.js';

  /** 動態載入 LIFF SDK（約 130 KB，只在 LINE 內才下載） */
  function loadLiffSdk() {
    if (window.liff) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = LIFF_SDK_URL;
      s.charset = 'utf-8';
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('LIFF SDK 載入失敗')); };
      document.head.appendChild(s);
    });
  }

  /**
   * 初始化 LIFF 並取得 ID token；不在 LINE 內或失敗時不影響一般登入
   * @return {Promise<void>}
   */
  function initLine() {
    if (!maybeInLine()) return Promise.resolve();
    return loadLiffSdk()
      .then(function () { return window.liff.init({ liffId: CFG.LIFF_ID }); })
      .then(function () {
        if (!window.liff.isInClient()) return;
        state.lineIdToken = window.liff.getIDToken() || null;
      })
      .catch(function (err) {
        console.warn('LIFF 初始化失敗', err);
      });
  }

  /** LIFF 第一次轉進來的暫時網址（?liff.state=…）：liff.init() 之後會自動換到真正的網址 */
  function isLiffRedirecting() {
    try { return new URLSearchParams(location.search).has('liff.state'); } catch (e) { return false; }
  }

  var LIFF_REDIRECT_WAIT_MS = 1500;

  /** 等 LIFF 轉址；轉址成功時這一頁會被換掉，沒轉走（例如初始化失敗）才繼續往下 */
  function waitLiffRedirect() {
    if (!isLiffRedirecting()) return Promise.resolve();
    return new Promise(function (resolve) { setTimeout(resolve, LIFF_REDIRECT_WAIT_MS); });
  }

  /** LINE 尚未準備好時，登入／加入按鈕先停用（否則可能登入了卻沒綁定 LINE） */
  function setLineWaiting(on) {
    var login = $('#btnLogin'), join = $('#btnJoin');
    login.disabled = on;
    join.disabled = on;
    login.classList.toggle('is-loading', on); // 按鈕前的小轉圈
    join.classList.toggle('is-loading', on);
    login.textContent = on ? 'LINE 登入中…' : (state.bindMode ? '綁定 LINE 並登入' : '登入');
    join.textContent = on ? 'LINE 連線中…' : '加入並登入';
  }

  /** 用 LINE 身分自動登入；尚未綁定時切換為綁定表單 */
  function lineAutoLogin() {
    return api('lineLogin', { idToken: state.lineIdToken })
      .then(function (data) {
        if (data.needBind) {
          setBindMode(true);
          renderShell();
          return;
        }
        setSession(data.token, data.user);
        renderShell();
        toast('歡迎，' + data.user.name);
      })
      .catch(function (err) {
        setBindMode(false);
        handleError(err);
      });
  }

  /* ============================================================
   * 版面切換
   * ============================================================ */

  function showView(name) {
    ['boot', 'login', 'join', 'book', 'calendar', 'request', 'mine', 'admin', 'trip'].forEach(function (v) {
      $('#view-' + v).hidden = v !== name;
    });
  }

  /** 是否可直接預約（授權駕駛或管理者；舊版登入資料沒有 canBook 時，等 me 回來再判斷） */
  function canBook() { return !!(state.user && state.user.canBook); }

  /** 預設分頁：可預約的人進「預約用車」，一般成員進「行事曆」 */
  function defaultTab() { return canBook() ? 'book' : 'calendar'; }

  /** 檢查分頁是否可用；不可用時改為預設分頁 */
  function allowedTab(tab) {
    if (VALID_TABS.indexOf(tab) < 0) return defaultTab();
    if (tab === 'admin' && !(state.user && state.user.isAdmin)) return defaultTab();
    // 「用車需求」只有授權駕駛有；12/22 圖文選單「徵求駕駛」連 ?tab=request → 一般成員改到「徵求駕駛」表單
    if (tab === 'request' && !(state.user && state.user.isDriver)) return canBook() ? 'mine' : 'book';
    // 一般成員的「預約用車」分頁顯示為「徵求駕駛」（不選車）
    return tab;
  }

  /**
   * 回首頁（🏠 按鈕或點標題）：回到預設分頁的初始畫面
   * 授權駕駛／管理者 → 預約用車（查詢條件重設）；一般成員 → 行事曆（今天）
   */
  function goHome() {
    if (!state.token) return;
    userNavigated = true;
    if ($('#dialog').open) $('#dialogCancel').click();
    var home = defaultTab();
    if (home === 'calendar') { state.calMode = 'week'; state.calFrom = null; } // 回到 7 天模式的今天
    switchTab(home);
    if (home === 'book') resetSearchForm();
    window.scrollTo(0, 0);
  }

  function renderShell() {
    var loggedIn = !!state.token;
    $('#btnHome').hidden = !loggedIn;
    $('#btnFeedback').hidden = !loggedIn; // 意見回饋需登入（後端記錄是誰送的）
    $('#userBox').hidden = !loggedIn;
    $('#tabbar').hidden = !loggedIn;
    // 12/20 業主需求 6：從加入連結進來、還沒登入 → 顯示加入表單
    if (!loggedIn) { showView(state.joinCode ? 'join' : 'login'); return; }
    var role = state.user.isAdmin ? '（管理者）' : (state.user.isDriver ? '（駕駛）' : '');
    $('#userName').textContent = state.user.name + role;
    $('#tabAdmin').hidden = !state.user.isAdmin;
    $('#tabRequest').hidden = !state.user.isDriver; // 第三階段 3-3：只有授權駕駛回覆用車需求
    // 12/22 業主需求 3、9：一般成員的「預約用車」改成「徵求駕駛」（不選車，只填用車資料）
    var member = !canBook();
    $('#bookMemberHint').hidden = !member;
    $('#tabBook').textContent = member ? '徵求駕駛' : '預約用車';
    $('#bookTitle').textContent = member ? '徵求駕駛' : '預約用車';
    $('#reqFields').hidden = !member;
    $('#reqFields').disabled = !member;
    $('#btnSearch').textContent = member ? '送出徵求' : '查詢可用車輛';
    $('#vehicleList').hidden = member;
    $('#legendOverdue').hidden = !state.user.isAdmin; // 12/22 業主需求 4：逾時未還只有管理者看得到
    $('#myList').hidden = !canBook(); // 一般成員不能直接預約，「我的預約」只顯示用車需求
    renderRuleHint();
    switchTab(allowedTab(state.tab));
  }

  function switchTab(tab) {
    leaveTrip();
    state.tab = tab;
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tab);
    });
    showView(tab);
    if (tab === 'calendar') loadCalendar();
    // 12/22 業主需求 8：回到「預約用車」時，畫面上若有上次查詢結果就重新查一次（例如有人提前還車，車已空出）
    if (tab === 'book' && state.search && canBook()) refreshSearch();
    // 第三階段 3-3：「用車需求」＝駕駛回覆；「我的預約」含自己提出的需求；「管理頁」含全部需求
    if (tab === 'request') loadRequests();
    if (tab === 'mine') { loadMine(); loadRequests(); }
    if (tab === 'admin') { loadAdmin(); loadRequests(); }
  }

  /* ============================================================
   * 預約用車
   * ============================================================ */

  var HINT_SEARCH = '請選擇時段後，按「查詢可用車輛」';
  var HINT_NO_VEHICLE = '目前沒有可預約的車輛，請洽管理者';

  /** 車輛清單顯示提示文字，並清除上一次的查詢結果 */
  function resetVehicleList(msg) {
    var box = $('#vehicleList');
    box._vehicles = [];
    box.innerHTML = '<div class="empty-hint">' + esc(msg || HINT_SEARCH) + '</div>';
  }

  /** 查詢表單恢復預設值：下一個整點起 2 小時（可重複呼叫，不綁定事件） */
  function resetSearchForm() {
    var now = new Date();
    var start = new Date(Math.ceil(now.getTime() / 3600000) * 3600000);
    var end = new Date(start.getTime() + 2 * 3600000);
    var f = $('#formSearch');
    f.start.value = toLocalInput(start);
    f.end.value = toLocalInput(end);
    // 最早可選時間「往前取整到 15 分鐘」：
    // 瀏覽器的 step 是從 min 開始算，若 min = 13:10，就只能選 :10/:25/:40/:55，選不到整點
    var quarter = 15 * 60 * 1000;
    f.start.min = toLocalInput(new Date(Math.floor(now.getTime() / quarter) * quarter));
    state.search = null;
    resetVehicleList();
  }

  /** 綁定查詢表單事件（只在啟動時呼叫一次） */
  function initSearchForm() {
    var f = $('#formSearch');
    resetSearchForm();
    // 起始時間變動時，若結束時間早於起始，自動調為起始 +2 小時
    f.start.addEventListener('change', function () {
      if (f.start.value && (!f.end.value || f.end.value <= f.start.value)) {
        var s = new Date(fromLocalInput(f.start.value));
        f.end.value = toLocalInput(new Date(s.getTime() + 2 * 3600000));
      }
    });
    // 時段一變動就清空查詢結果，避免用「舊時段」的查詢結果送出預約
    ['start', 'end'].forEach(function (name) {
      f[name].addEventListener('change', function () {
        if (state.search) {
          state.search = null;
          resetVehicleList();
        }
      });
    });
  }

  function renderRuleHint() {
    var c = state.config;
    if (!c) return;
    // maxHours 為 0＝不限時數，就不顯示「單次最長」
    var days = c.maxDaysAhead >= 365 && c.maxDaysAhead % 365 === 0 ? (c.maxDaysAhead / 365) + ' 年' : c.maxDaysAhead + ' 天';
    $('#ruleHint').textContent = '可預約 ' + days + '內' +
      (c.maxHours > 0 ? '、單次最長 ' + c.maxHours + ' 小時' : '') +
      (state.user && !canBook() ? '；送出後會通知駕駛，車輛由駕駛選擇' : '；送出即完成預約');
  }

  /**
   * 預約規則檢查（與後端 Booking.gs 的 validateRange_ 相同規則與訊息）
   * 回傳錯誤訊息；符合規則時回傳 null
   * 規則值來自後端 config（即試算表「設定」工作表）；尚未載入時只檢查基本項目
   */
  function checkRules(start, end) {
    var now = Date.now();
    if (end <= start) return '結束時間必須晚於起始時間';
    if (start.getTime() < now - 5 * 60 * 1000) return '不能預約已經過去的時段';

    var c = state.config;
    if (!c) return null;
    if (start.getTime() > now + c.maxDaysAhead * 24 * 3600 * 1000) {
      return '只能預約 ' + c.maxDaysAhead + ' 天內的時段';
    }
    if (c.maxHours > 0 && end.getTime() - start.getTime() > c.maxHours * 3600 * 1000) {
      return '單次預約最長 ' + c.maxHours + ' 小時';
    }
    return null;
  }

  function onSearch(e) {
    e.preventDefault();
    var f = e.target;
    var start = fromLocalInput(f.start.value);
    var end = fromLocalInput(f.end.value);

    // 查詢前先依「設定」規則檢查，不符合就直接提示（送出預約時後端仍會再檢查一次）
    var ruleError = checkRules(new Date(start), new Date(end));
    if (ruleError) {
      resetVehicleList();
      state.search = null;
      toast(ruleError, true);
      return;
    }

    // 12/22 業主需求 3：一般成員「徵求駕駛」→ 直接建立用車需求（不選車，車輛由接單的駕駛選）
    if (!canBook()) {
      submitRequest(f, start, end);
      return;
    }

    state.search = { start: start, end: end };
    refreshSearch();
  }

  /** 用目前的查詢時段（state.search）重新查空車 */
  function refreshSearch() {
    var q = state.search, tk = state.token;
    api('availability', { start: q.start, end: q.end })
      .then(function (list) { if (isSameSession(tk) && state.search === q) renderVehicles(list); })
      .catch(handleError);
  }

  /**
   * 一般成員「徵求駕駛」：送出用車需求（不指定車輛）
   * 後端只檢查該時段至少有一台座位足夠的空車；車輛由接單的駕駛選擇
   */
  function submitRequest(f, start, end) {
    var btn = $('#btnSearch');
    btn.disabled = true;
    api('createRequest', {
      start: start,
      end: end,
      destination: f.destination.value.trim(),
      purpose: f.purpose.value.trim(),
      passengers: Number(f.passengers.value),
      contact: f.contact.value.trim()
    }).then(function (res) {
      toast(res.pushed > 0 ? '已送出，LINE 通知了 ' + res.pushed + ' 位駕駛' : '已送出；目前沒有駕駛收到 LINE 通知，管理者會協助找駕駛');
      // 清空用車資料，避免下次重複送出同樣內容
      f.destination.value = '';
      f.purpose.value = '';
      f.passengers.value = '1';
      f.contact.value = '';
      userNavigated = true;
      switchTab('mine');
    }).catch(handleError).then(function () { btn.disabled = false; });
  }

  function renderVehicles(list) {
    var box = $('#vehicleList');
    if (!list.length) { resetVehicleList(HINT_NO_VEHICLE); return; }
    // 排序：可預約 → 已被預約 → 保養中（12/22 業主需求 7：保養中的車也列出，但不能選）
    function rank(v) { return v.available ? 0 : v.maintenance ? 2 : 1; }
    list.sort(function (a, b) { return rank(a) - rank(b); });
    box.innerHTML = list.map(function (v) {
      var busy = v.maintenance ? '' : v.busy.map(function (b) { return fmtRange(b.start, b.end) + '（' + esc(b.status) + '）'; }).join('<br>');
      var tag = v.available ? '<span class="badge ok">可預約</span>'
        : v.maintenance ? '<span class="badge warn">🔧 保養中</span>'
        : '<span class="badge danger">已被預約</span>';
      return '<div class="item ' + (v.available ? 'selectable' : 'disabled') + '" data-vehicle="' + esc(v.id) + '">' +
        '<div class="item-head"><span class="item-title">' + esc(v.plate) + '</span>' + tag + '</div>' +
        '<div class="item-sub">' + esc(v.model) + (v.seats ? '・' + v.seats + ' 人座' : '') +
        (v.note ? '・' + esc(v.note) : '') + '</div>' +
        (v.maintenance ? '<div class="busy">保養中，暫停預約</div>' : '') +
        (busy ? '<div class="busy">占用：' + busy + '</div>' : '') +
        '</div>';
    }).join('');
    box._vehicles = list;
  }

  function onVehicleClick(e) {
    var el = e.target.closest('[data-vehicle]');
    if (!el || !el.classList.contains('selectable')) return;
    var v = ($('#vehicleList')._vehicles || []).filter(function (x) { return x.id === el.getAttribute('data-vehicle'); })[0];
    if (!v || !state.search || !canBook()) return;

    var body =
      '<div class="summary"><b>' + esc(v.plate) + '</b> ' + esc(v.model) + '<br>' +
      fmtRange(state.search.start, state.search.end) + '</div>' +
      '<label>事由<input name="purpose" required maxlength="200" placeholder="例：送物資至○○據點"></label>' +
      '<label>目的地<input name="destination" required maxlength="200"></label>' +
      '<label>乘車人數<input name="passengers" type="number" required min="1" max="' + (v.seats || 60) + '" value="1" inputmode="numeric"></label>';

    openDialog('確認預約', body, '送出預約').then(function (data) {
      if (!data) return;
      api('createBooking', {
        vehicleId: v.id,
        start: state.search.start,
        end: state.search.end,
        purpose: data.purpose,
        destination: data.destination,
        passengers: Number(data.passengers)
      })
        .then(function (b) {
          toast('預約成功（' + b.plate + '）');
          state.search = null;
          resetVehicleList();
          switchTab('mine');
        })
        .catch(function (err) {
          handleError(err);
          // 時段衝突時重新查詢，讓畫面反映最新狀態
          if (err.code === 'CONFLICT') $('#formSearch').requestSubmit();
        });
    });
  }

  /* ============================================================
   * 行事曆（第三階段 3-1，F2）：所有成員可看；顯示車號＋時段＋駕駛姓名
   * ============================================================ */

  var fmtMD = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric' });
  var fmtWD = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', weekday: 'narrow' });

  /** 台灣時間「今天 00:00」的毫秒值 */
  function todayStartMs() {
    return new Date(toLocalInput(new Date()).slice(0, 10) + 'T00:00:00+08:00').getTime();
  }

  function dayLabel(ms) {
    var d = new Date(ms);
    return fmtMD.format(d) + '（' + fmtWD.format(d) + '）';
  }

  /**
   * 時段在當天的顯示文字：
   * 跨一天以「前日／隔日」表示；跨兩天以上（例如跑玉里三天）改顯示完整日期「12/21 09:00」
   */
  function timeInDay(startIso, endIso, dayMs) {
    var s = new Date(startIso).getTime(), e = new Date(endIso).getTime();
    function edge(ms, prefix) { return prefix + fmtTime.format(new Date(ms)); }
    var a = s >= dayMs ? edge(s, '')
      : s >= dayMs - DAY_MS ? edge(s, '前日 ')
      : edge(s, fmtMD.format(new Date(s)) + ' ');
    var b = e <= dayMs + DAY_MS ? edge(e, '')
      : e <= dayMs + 2 * DAY_MS ? edge(e, '隔日 ')
      : edge(e, fmtMD.format(new Date(e)) + ' ');
    return a + '–' + b;
  }

  /**
   * 行事曆的狀態文字（12/22 業主需求 4）：
   *   已預約／待駕駛（找駕駛中）／使用中／已使用（已還車）；逾時未還只有管理者會收到 overdue＝true
   */
  function calBadge(b) {
    if (b.overdue) return '<span class="badge danger">逾時未還</span>';
    if (b.pending || b.status === '待接單') return '<span class="badge warn">待駕駛</span>';
    if (b.status === '已取車') return '<span class="badge ok">使用中</span>';
    if (b.status === '已還車') return '<span class="badge">已使用</span>';
    return badge(b.status);
  }

  function segClass(b) {
    if (b.overdue) return 'overdue';
    if (b.status === '已取車') return 'inuse';
    if (b.status === '已還車') return 'returned';
    if (b.status === '待接單') return 'pending'; // 第三階段 3-3：用車需求已選車、等駕駛
    return 'booked';
  }

  /** 台灣時間的年、月（0～11）、日、星期（0＝日） */
  function twParts(ms) {
    var d = new Date(ms + TZ_OFFSET_MS);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), wd: d.getUTCDay() };
  }

  /** 台灣時間某日 00:00 的毫秒值（m、d 超出範圍時自動進位，例如 d＝0 為上個月最後一天） */
  function twMidnight(y, m, d) { return Date.UTC(y, m, d) - TZ_OFFSET_MS; }

  /** 月曆範圍：當月 1 日所在週的週日 → 月底所在週的週六（35 或 42 天） */
  function monthGrid() {
    var first = twMidnight(state.calMonth.y, state.calMonth.m, 1);
    var last = twMidnight(state.calMonth.y, state.calMonth.m + 1, 0);
    var from = first - twParts(first).wd * DAY_MS;
    var end = last + (7 - twParts(last).wd) * DAY_MS;
    return { from: from, days: Math.round((end - from) / DAY_MS) };
  }

  /** 目前模式要查詢的範圍 */
  function calRange() {
    if (state.calMode === 'month') {
      if (!state.calMonth) { var t = twParts(todayStartMs()); state.calMonth = { y: t.y, m: t.m }; }
      return monthGrid();
    }
    if (state.calFrom === null) state.calFrom = todayStartMs();
    return { from: state.calFrom, days: CAL_DAYS };
  }

  function loadCalendar() {
    var r = calRange();
    var key = state.calMode + ':' + r.from + ':' + r.days;
    state.calKey = key;
    renderCalendarToolbar(r);
    // 3.3.19：同一個範圍有上次資料就先畫出來
    var hit = readCache('calendar');
    if (hit && hit.key === key) {
      showCached('#calBody', hit, function (data) {
        state.calData = data;
        state.calShown = r;
        renderCalendarVehicles(data.vehicles);
        renderCalendar();
      });
      if ($('#calBody').getAttribute('data-stale')) state.calStaleKey = key;
    }
    markUpdating(['#calBody']);
    var tk = state.token;
    api('calendar', { from: new Date(r.from).toISOString(), days: r.days })
      .then(function (data) {
        if (!isSameSession(tk) || key !== state.calKey) return; // 已切換範圍、模式或登出
        markFresh(['#calBody']);
        state.calData = data;
        state.calShown = r;
        renderCalendarVehicles(data.vehicles);
        renderCalendar();
        // 只存預設畫面（7 天、從今天起），下次打開用得到
        if (state.calMode === 'week' && r.from === todayStartMs()) writeCache('calendar', data, key);
      })
      .catch(function (err) {
        handleError(err);
        if (key !== state.calKey) return;
        // 畫面上就是這個範圍的上次資料：保留並註明
        if ($('#calBody').getAttribute('data-stale') && state.calStaleKey === key) { markFailed(['#calBody']); return; }
        // 查詢失敗：不要留著上一個範圍的內容（避免誤以為已切換），直接顯示原因
        markFresh(['#calBody']);
        state.calShown = null;
        $('#calBody').innerHTML = '<div class="empty-hint">' + esc(err && err.message ? err.message : '載入失敗') + '，請按「重新整理」再試一次</div>';
      });
  }

  /** 工具列：模式按鈕、「今天／本月」、標題（日期範圍或年月） */
  function renderCalendarToolbar(r) {
    var month = state.calMode === 'month';
    document.querySelectorAll('[data-cal-mode]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-cal-mode') === state.calMode);
    });
    $('[data-cal="today"]').textContent = month ? '本月' : '今天';
    $('[data-cal="prev"]').setAttribute('aria-label', month ? '上個月' : '前 7 天');
    $('[data-cal="prev"]').title = month ? '上個月' : '前 7 天';
    $('[data-cal="next"]').setAttribute('aria-label', month ? '下個月' : '後 7 天');
    $('[data-cal="next"]').title = month ? '下個月' : '後 7 天';
    $('#calTitle').textContent = month
      ? state.calMonth.y + ' 年 ' + (state.calMonth.m + 1) + ' 月'
      : fmtMD.format(new Date(r.from)) + ' – ' + fmtMD.format(new Date(r.from + (r.days - 1) * DAY_MS));
  }

  /** 車輛下拉選單（保留目前的選擇） */
  function renderCalendarVehicles(vehicles) {
    var sel = $('#calVehicle');
    var cur = sel.value;
    sel.innerHTML = '<option value="">全部車輛</option>' + vehicles.map(function (v) {
      return '<option value="' + esc(v.id) + '">' + esc(v.plate) + (v.status !== '可用' ? '（' + esc(v.status) + '）' : '') + '</option>';
    }).join('');
    sel.value = vehicles.some(function (v) { return v.id === cur; }) ? cur : '';
  }

  /** 某一天（台灣時間）有重疊的預約；vf＝車輛篩選（空字串＝全部） */
  function bookingsOn(day, vf) {
    var dayEnd = day + DAY_MS;
    return state.calData.bookings.filter(function (b) {
      return (!vf || b.vehicleId === vf) &&
        new Date(b.start).getTime() < dayEnd && new Date(b.end).getTime() > day;
    }).sort(function (a, b) { return a.start < b.start ? -1 : 1; }); // 依起始時間（待接單需求混在預約裡）
  }

  function renderCalendar() {
    var data = state.calData;
    if (!data || !state.calShown) return;
    var vf = $('#calVehicle').value;
    var vehicles = data.vehicles.filter(function (v) { return !vf || v.id === vf; });
    if (!vehicles.length) {
      $('#calBody').innerHTML = '<div class="empty-hint">目前沒有車輛資料</div>';
      return;
    }
    if (state.calMode === 'month') renderMonth(vf); else renderWeek(vf, vehicles);

    // 12/22 業主需求 7：保養中的車在行事曆最上方標示（所有帳號都看得到）
    var maint = vehicles.filter(isMaint).map(function (v) { return esc(v.plate); });
    if (maint.length) {
      $('#calBody').insertAdjacentHTML('afterbegin', '<p class="cal-maint">🔧 保養中（暫停預約）：' + maint.join('、') + '</p>');
    }
  }

  function isMaint(v) { return v.status === '保養中'; }

  /**
   * 月曆模式：每格顯示日期與當天預約色塊（手機只顯示色條，寬螢幕顯示「時間 車號」）
   * 點日期 → 切回 7 天模式，從那天開始顯示詳細時段
   */
  function renderMonth(vf) {
    var g = state.calShown;
    var today = todayStartMs();
    var MAX_CHIPS = 3;
    var head = ['日', '一', '二', '三', '四', '五', '六'].map(function (w) { return '<span>' + w + '</span>'; }).join('');
    var cells = '';
    for (var i = 0; i < g.days; i++) {
      var day = g.from + i * DAY_MS;
      var p = twParts(day);
      var list = bookingsOn(day, vf);
      var chips = list.slice(0, MAX_CHIPS).map(function (b) {
        var s = new Date(b.start).getTime();
        var label = (s < day ? '續 ' : fmtTime.format(new Date(s)) + ' ') + (b.plate || '待駕駛');
        return '<i class="mchip ' + segClass(b) + (b.mine ? ' mine' : '') + '"><span>' + esc(label) + '</span></i>';
      }).join('');
      var more = list.length > MAX_CHIPS ? '<em class="mmore">+' + (list.length - MAX_CHIPS) + '</em>' : '';
      var cls = 'mcell' + (p.m !== state.calMonth.m ? ' other' : '') + (day === today ? ' today' : '') + (day < today ? ' past' : '');
      cells += '<button type="button" class="' + cls + '" data-cal-day="' + day + '" aria-label="' +
        esc(dayLabel(day) + (list.length ? '，' + list.length + ' 筆預約' : '，無預約')) + '">' +
        '<span class="mnum">' + p.d + '</span>' + chips + more + '</button>';
    }
    $('#calBody').innerHTML = '<div class="mon"><div class="mon-head">' + head + '</div><div class="mon-grid">' + cells + '</div></div>' +
      '<p class="hint">點日期可看當天的詳細時段與駕駛' + (canBook() ? '，並可預約' : '') + '</p>';
  }

  /** 7 天模式：每天每台車一條 24 小時時間軸＋預約清單 */
  function renderWeek(vf, vehicles) {
    var today = todayStartMs();
    var html = '';
    for (var i = 0; i < state.calShown.days; i++) {
      var day = state.calShown.from + i * DAY_MS;
      var dayEnd = day + DAY_MS;
      var list = bookingsOn(day, vf);

      // 某段預約在當天時間軸上的色塊
      var segHtml = function (b) {
        var s = Math.max(new Date(b.start).getTime(), day), e = Math.min(new Date(b.end).getTime(), dayEnd);
        var left = (s - day) / DAY_MS * 100, width = Math.max((e - s) / DAY_MS * 100, 1.5);
        return '<i class="seg ' + segClass(b) + (b.mine ? ' mine' : '') + '" style="left:' + left.toFixed(2) +
          '%;width:' + width.toFixed(2) + '%" title="' + esc(timeInDay(b.start, b.end, day) + ' ' + b.memberName) + '"></i>';
      };

      // 每台車一條 24 小時時間軸
      var tracks = vehicles.map(function (v) {
        var segs = list.filter(function (b) { return b.vehicleId === v.id; }).map(segHtml).join('');
        // 保養中：今天以後的時間軸畫灰色斜紋（過去日期照實際預約顯示）
        var maint = isMaint(v) && dayEnd > today;
        return '<div class="cal-row' + (maint ? ' maint' : '') + '"><span class="cal-plate">' + esc(v.plate) +
          (maint ? '<small>保養中</small>' : '') + '</span>' +
          '<div class="cal-track">' + segs + '</div></div>';
      }).join('');
      // 12/22 業主需求 3、4：還沒選車的「待駕駛」需求另列一行（篩選單一車輛時不顯示）
      var noCar = list.filter(function (b) { return !b.vehicleId; });
      if (noCar.length) {
        tracks += '<div class="cal-row nocar"><span class="cal-plate">待駕駛</span><div class="cal-track">' +
          noCar.map(segHtml).join('') + '</div></div>';
      }

      var items = list.map(function (b) {
        return '<li class="' + (b.mine ? 'mine' : '') + '"><span class="cal-time">' + esc(timeInDay(b.start, b.end, day)) + '</span>' +
          '<span class="cal-who">' + esc(b.plate || '車輛待選') + '・' + esc(b.memberName) + (b.mine ? '（我）' : '') +
          // 12/22 業主需求 8：提前還車 → 時段已改成實際還車時間，註明原訂結束
          (b.plannedEnd ? '<small class="cal-early">提前還車（原訂 ' + esc(fmtTime.format(new Date(b.plannedEnd))) + '）</small>' : '') + '</span>' +
          calBadge(b) + '</li>';
      }).join('');

      // 授權駕駛：「預約這天」；一般成員：「這天要用車」（帶到「徵求駕駛」表單）
      var dayBtn = dayEnd > Date.now()
        ? '<button class="btn small" type="button" data-cal-book="' + day + '">' + (canBook() ? '預約這天' : '這天要用車') + '</button>'
        : '';
      html += '<div class="cal-day' + (day === today ? ' today' : '') + '">' +
        '<div class="cal-date"><b>' + dayLabel(day) + '</b>' + (day === today ? '<span class="badge primary">今天</span>' : '') +
        dayBtn + '</div>' +
        '<div class="cal-axis"><span></span><div><b style="left:25%">6</b><b style="left:50%">12</b><b style="left:75%">18</b></div></div>' +
        tracks +
        (items ? '<ul class="cal-list">' + items + '</ul>' : '<p class="cal-free">全天無預約</p>') +
        '</div>';
    }
    $('#calBody').innerHTML = html;
  }

  function onCalendarClick(e) {
    // 切換「7 天／月曆」
    var mb = e.target.closest('[data-cal-mode]');
    if (mb) {
      var mode = mb.getAttribute('data-cal-mode');
      if (mode === state.calMode) return;
      state.calMode = mode;
      state.calShown = null;
      markFresh(['#calBody']);
      $('#calBody').innerHTML = '<div class="empty-hint is-loading">載入中…</div>'; // 先清掉另一種模式的畫面
      if (mode === 'month') {
        // 進月曆時顯示 7 天模式目前所在的月份
        var t = twParts(state.calFrom !== null ? state.calFrom : todayStartMs());
        state.calMonth = { y: t.y, m: t.m };
      }
      loadCalendar();
      return;
    }

    // ‹ 今天／本月 ›
    var nav = e.target.closest('[data-cal]');
    if (nav) {
      var act = nav.getAttribute('data-cal');
      var step = act === 'next' ? 1 : -1;
      if (state.calMode === 'month') {
        if (act === 'today') {
          var n = twParts(todayStartMs());
          state.calMonth = { y: n.y, m: n.m };
        } else {
          var d = new Date(Date.UTC(state.calMonth.y, state.calMonth.m + step, 1));
          state.calMonth = { y: d.getUTCFullYear(), m: d.getUTCMonth() };
        }
      } else {
        if (state.calFrom === null) state.calFrom = todayStartMs();
        state.calFrom = act === 'today' ? todayStartMs() : state.calFrom + step * CAL_DAYS * DAY_MS;
      }
      loadCalendar();
      return;
    }

    // 月曆點日期 → 7 天模式從那天開始
    var cell = e.target.closest('[data-cal-day]');
    if (cell) {
      state.calMode = 'week';
      state.calFrom = Number(cell.getAttribute('data-cal-day'));
      loadCalendar();
      window.scrollTo(0, 0);
      return;
    }

    var bk = e.target.closest('[data-cal-book]');
    if (bk) bookOnDay(Number(bk.getAttribute('data-cal-book')));
  }

  /** 從行事曆「預約這天」：帶入當天 09:00（今天則為下一個整點）起 2 小時，切到預約分頁 */
  function bookOnDay(dayMs) {
    userNavigated = true;
    var start = dayMs + 9 * 3600 * 1000;
    var nextHour = Math.ceil(Date.now() / 3600000) * 3600000;
    if (start < nextHour) start = nextHour;
    switchTab('book');
    resetSearchForm();
    var f = $('#formSearch');
    f.start.value = toLocalInput(new Date(start));
    f.end.value = toLocalInput(new Date(start + 2 * 3600 * 1000));
    toast('已帶入 ' + dayLabel(dayMs) + (canBook() ? '，可調整時段後查詢' : '，填好用車資料後送出'));
  }

  /* ============================================================
   * 我的預約
   * ============================================================ */

  function bookingCard(b, actionsHtml, showMember) {
    return '<div class="item" data-booking="' + esc(b.id) + '">' +
      '<div class="item-head"><span class="item-title">' + esc(b.plate) + '</span>' + badge(b.status, b.overdue) + '</div>' +
      '<div class="item-sub">' + fmtRange(b.start, b.end) + '</div>' +
      '<div class="item-sub">' + (showMember ? esc(b.memberName) + '（' + esc(b.memberCode) + '）・' : '') +
      esc(b.purpose) + ' → ' + esc(b.destination) + '・' + esc(b.passengers) + ' 人</div>' +
      (b.reviewNote ? '<div class="item-sub">備註：' + esc(b.reviewNote) + '</div>' : '') +
      (actionsHtml ? '<div class="item-actions">' + actionsHtml + '</div>' : '') +
      '</div>';
  }

  /** 最早可取車時間 = 起始時間 − 「設定」的可提前取車分鐘（與後端 apiPickup_ 規則相同） */
  function pickupFrom(b) {
    var early = (state.config && state.config.pickupEarlyMinutes !== undefined) ? state.config.pickupEarlyMinutes : 60;
    return new Date(new Date(b.start).getTime() - early * 60 * 1000);
  }

  function myActions(b) {
    var a = [];
    if (isBooked(b.status)) {
      var from = pickupFrom(b);
      if (Date.now() >= from.getTime()) {
        a.push('<button class="btn ok small" data-act="pickup">取車</button>');
      } else {
        // 還沒到可取車時間：不顯示按鈕，改顯示提示，避免志工白填一次表單
        a.push('<span class="action-hint">可於 ' + fmtDT.format(from) + ' 起取車</span>');
      }
    }
    // 12/22 取車分兩段：取車後要先「補登里程油量」（上車發動後拍儀表板），補登完才能還車
    if (b.status === '已取車') {
      a.push(b.meterPending
        ? '<button class="btn ok small" data-act="meter">📟 補登里程油量</button><span class="action-hint">補登後才能還車</span>'
        : '<button class="btn primary small" data-act="return">還車</button>');
      a.push('<button class="btn small" data-act="extend">⏱️ 延長</button>'); // 12/22 業主需求 4
    }
    if (isBooked(b.status) || b.status === '待核准') a.push('<button class="btn danger small" data-act="cancel">取消預約</button>');
    return a.join('');
  }

  function renderMine(list) {
    $('#myList').innerHTML = list.map(function (b) { return bookingCard(b, myActions(b), false); }).join('');
  }

  function loadMine() {
    var tk = state.token;
    showCached('#myList', readCache('mine'), renderMine);
    markUpdating(['#myList']);
    api('myBookings').then(function (list) {
      if (!isSameSession(tk)) return;
      markFresh(['#myList']);
      $('#myList')._bookings = list;
      renderMine(list);
      writeCache('mine', list);
      handleExtendLink(list, loadMine);
    }).catch(function (err) {
      markFailed(['#myList']);
      handleError(err);
    });
  }

  /** 讀取逾時推播「延長借車時間」按鈕帶來的參數（bid、act＝extend）；沒有時回傳 null */
  function readExtendLink() {
    try {
      var p = new URLSearchParams(location.search);
      var bid = p.get('bid');
      if (p.get('act') !== 'extend' || !bid || !/^[\w-]{1,40}$/.test(bid)) return null;
      return { bid: bid };
    } catch (e) { return null; }
  }

  /** 從 LINE 按鈕開啟：清單載入後自動打開「延長借車時間」視窗（只處理一次） */
  function handleExtendLink(list, reload) {
    var link = state.extendLink;
    if (!link) return;
    state.extendLink = null;
    var b = list.filter(function (x) { return x.id === link.bid; })[0];
    if (!b) { toast('找不到這筆預約（可能已還車，或不是您的預約）', true); return; }
    if (b.status !== '已取車' && !isBooked(b.status)) { toast('這筆預約' + b.status + '，不需要延長'); return; }
    openExtend(b, reload);
  }

  /**
   * 延長借車時間（12/22 業主需求 4）
   * 先問後端「最晚可延到幾點」；後面有人預約時，超過就顯示警告、不能送出（使用者 12/22 決定：警告並擋下）
   */
  function openExtend(b, reload) {
    api('extendInfo', { bookingId: b.id }).then(function (info) {
      var end = new Date(info.booking.end).getTime();
      var base = Math.max(end, Date.now());
      var latest = info.latestEnd ? new Date(info.latestEnd).getTime() : 0;
      if (latest && latest <= base + 60 * 1000) {
        toast('⚠️ ' + fmtDT.format(new Date(latest)) + ' 起 ' + info.nextBy + ' 已預約這台車，無法再延長，請盡快還車', true);
        return;
      }
      // 預設：往後 1 小時並對齊整點／半點；後面有人預約時不超過最晚時間
      var half = 30 * 60 * 1000;
      var def = Math.ceil((base + 3600 * 1000) / half) * half;
      if (latest && def > latest) def = latest;
      var warn = latest
        ? '<p class="extend-warn" id="extendWarn">⚠️ ' + esc(fmtDT.format(new Date(latest))) + ' 起 ' + esc(info.nextBy) +
          ' 已預約這台車，最晚只能延長到 <b>' + esc(fmtTime.format(new Date(latest))) + '</b></p>'
        : '<p class="hint">這台車之後沒有人預約。</p>';
      var body = '<div class="summary"><b>' + esc(b.plate) + '</b><br>' + fmtRange(b.start, b.end) +
        (b.memberCode && b.memberCode !== state.user.code ? '<br>駕駛：' + esc(b.memberName) : '') + '</div>' +
        '<label>延長到<input name="end" type="datetime-local" required step="900" value="' + toLocalInput(new Date(def)) + '"' +
        (latest ? ' max="' + toLocalInput(new Date(latest)) + '"' : '') + '></label>' + warn;
      var done = openDialog('延長借車時間', body, '延長');
      // 選的時間超過最晚可延長時間：警告變紅、不能按「延長」
      var input = $('#dialogBody input[name=end]');
      var check = function () {
        var over = latest && new Date(fromLocalInput(input.value)).getTime() > latest;
        $('#dialogOk').disabled = !!over;
        var w = $('#extendWarn');
        if (w) w.classList.toggle('over', !!over);
      };
      input.addEventListener('input', check);
      check();
      return done.then(function (d) {
        $('#dialogOk').disabled = false;
        if (!d) return;
        return api('extendBooking', { bookingId: b.id, end: fromLocalInput(d.end) }).then(function (nb) {
          toast('已延長到 ' + fmtDT.format(new Date(nb.end)));
          reload();
        });
      });
    }).catch(handleError);
  }

  function findBooking(boxSel, id) {
    return ($(boxSel)._bookings || []).filter(function (b) { return b.id === id; })[0];
  }

  function onMyAction(e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var id = btn.closest('[data-booking]').getAttribute('data-booking');
    var b = findBooking('#myList', id);
    if (!b) return;
    doBookingAction(btn.getAttribute('data-act'), b, loadMine);
  }

  /** 取車／還車／取消 共用流程（我的預約、管理頁共用） */
  function doBookingAction(act, b, reload) {
    var summary = '<div class="summary"><b>' + esc(b.plate) + '</b><br>' + fmtRange(b.start, b.end) + '</div>';

    if (act === 'cancel') {
      openDialog('取消預約', summary + '<p>確定要取消這筆預約嗎？</p>', '確定取消', 'danger').then(function (d) {
        if (!d) return;
        api('cancelBooking', { bookingId: b.id }).then(function () { toast('已取消'); reload(); }).catch(handleError);
      });
    }

    // 第三階段 3-2：駕駛本人 → 取還車頁面（定位＋拍照）
    if (act === 'pickup' || act === 'meter' || act === 'return') startTrip(b, reload);

    // 12/22 業主需求 4：延長借車時間（駕駛本人、管理者）
    if (act === 'extend') openExtend(b, reload);

    // 第三階段 3-2：管理者代為取車／還車（必填原因；不檢查定位、不拍照）
    if (act === 'proxyPickup' || act === 'proxyReturn') {
      var isPickup = act === 'proxyPickup';
      var word = isPickup ? '取車' : '還車';
      var body = summary +
        '<p class="hint">駕駛：' + esc(b.memberName) + '（' + esc(b.memberCode) + '）。代辦不檢查定位、不需拍照，會通知管理者 Discord。</p>' +
        '<label>代為' + word + '的原因<input name="reason" required maxlength="200" placeholder="例：車停在外面、駕駛手機沒電"></label>' +
        '<label>' + word + '里程（公里）<input name="mileage" type="number" required min="0" inputmode="numeric"></label>' +
        '<label>' + word + '油量' + fuelSelect('fuel') + '</label>' +
        '<label>備註（選填）<textarea name="note" maxlength="500" placeholder="車況、異常等"></textarea></label>';
      openDialog('代為' + word, body, '送出').then(function (d) {
        if (!d) return;
        api(isPickup ? 'pickup' : 'returnVehicle', {
          bookingId: b.id, mileage: Number(d.mileage), fuel: d.fuel, note: d.note, proxyReason: d.reason
        }).then(function () {
          toast('已代為' + word);
          reload();
        }).catch(handleError);
      });
    }
  }

  /* ============================================================
   * 取車／還車頁面（第三階段 3-2：F4 櫃台把關、F5 電子圍籬、F6 拍照）
   *   ① 定位（最多 15 秒，取誤差最小的一筆）→ ② 6 張照片逐張壓縮上傳 → ③ 里程油量 → 送出
   *   → 大字確認畫面（伺服器時間）給櫃台看
   * 後端會重新檢查定位與照片，前端的判斷只是提示
   * ============================================================ */

  var TRIP_GEO_MAX_MS = 15000;   // 最多定位 15 秒
  var TRIP_GEO_GOOD_ACC = 20;    // 誤差 20 公尺內就提早結束
  var PHOTO_MAX_EDGE = 1600;     // 長邊縮到 1600（D2 實測約 250 KB，足以看清刮痕）
  var PHOTO_TARGET_KB = 450;
  var PHOTO_UPLOAD_TIMEOUT_MS = 60000;
  var IS_ANDROID = /Android/i.test(navigator.userAgent);

  function startTrip(b, reload) {
    api('tripInfo', { bookingId: b.id }).then(function (info) {
      state.trip = {
        b: info.booking, info: info, reload: reload, token: state.token,
        loc: null, geo: null, photos: {}, done: false
      };
      Object.keys(info.photos || {}).forEach(function (k) {
        state.trip.photos[k] = { status: 'done', at: info.photos[k] };
      });
      renderTrip();
      showView('trip');
      window.scrollTo(0, 0);
      if (info.geoOn) locateTrip();
    }).catch(handleError);
  }

  /** 離開取還車頁面（切分頁、登出時）；已上傳的照片在伺服器，回來可以接著做 */
  function leaveTrip() {
    var t = state.trip;
    if (!t) return;
    state.trip = null;
    if (t.clock) clearInterval(t.clock);
    Object.keys(t.photos).forEach(function (k) { if (t.photos[k].thumb) URL.revokeObjectURL(t.photos[k].thumb); });
    $('#tripBody').innerHTML = '';
  }

  function backFromTrip() {
    var t = state.trip;
    var reload = t && t.reload;
    switchTab(state.tab || defaultTab());
    if (reload) reload();
  }

  /**
   * 儀表板示意圖：藍框＝一定要拍清楚的里程和油表
   * V250d 依實車配置畫；其他車型用通用圖（不標示位置）。不寫按鍵步驟（尚未實車確認）
   */
  function dashGuideHtml(model) {
    var isV250 = /v\s*250/i.test(model || '');

    // 藍框＋中間文字
    function mark(x, y, w, h, text) {
      return '<rect class="g-mark" x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="5"/>' +
        '<text class="g-mark-text" x="' + (x + w / 2) + '" y="' + (y + h / 2 + 4) + '">' + text + '</text>';
    }

    var body, tip;
    if (isV250) {
      // 左：時速表（下方油表）　中：螢幕（總里程）　右：轉速表（下方是水溫）
      body = '<circle class="g-dial" cx="48" cy="65" r="40"/><circle class="g-dial" cx="192" cy="65" r="40"/>' +
        '<path class="g-needle" d="M48 60 L27 70 M192 60 L168 56"/>' +
        '<rect class="g-dial" x="94" y="25" width="52" height="80" rx="4"/>' +
        '<text x="48" y="44">時速</text><text x="192" y="44">轉速</text><text x="192" y="90">水溫</text>' +
        mark(27, 74, 42, 20, '油表') + mark(97, 55, 46, 22, '里程');
      tip = '左下是油表（右下是水溫）<br>中間螢幕要切到看得到總里程的畫面';
    } else {
      body = mark(40, 28, 160, 32, '里程　045238') + mark(40, 72, 160, 32, '油表　E ～ F');
      tip = '里程和油表都要清楚，注意反光';
    }

    return '<div class="ps-guide dash">' +
      '<svg viewBox="0 0 240 130" role="img" aria-label="儀表板拍攝示意圖">' +
      '<rect class="g-frame" x="3" y="5" width="234" height="120" rx="12"/>' + body +
      '</svg>' +
      '<div class="ps-guide-tip">' + tip + '</div>' +
      '</div>';
  }

  /**
   * 站位示意圖（俯視，車頭朝上）：車外 4 個角各一張；儀表板另畫；其他角度回傳空字串
   * 藍點＝現在要站的位置，淺藍區域＝鏡頭要拍到的範圍
   */
  function guideHtml(key, model) {
    if (key === '儀表板') return dashGuideHtml(model);
    // 每個角度：[是否左右鏡射, 是否前後鏡射]；基準是「左前角」
    var flips = { '左前角': [false, false], '右前角': [true, false], '左後角': [false, true], '右後角': [true, true] };
    var flip = flips[key];
    if (!flip) return '';

    // 依角度鏡射座標（畫布 240×170，車身置中）
    function x(v, mirror) { return mirror ? 240 - v : v; }
    function y(v, mirror) { return mirror ? 170 - v : v; }
    function pt(px, py) { return x(px, flip[0]) + ',' + y(py, flip[1]); }

    var dots = '';
    Object.keys(flips).forEach(function (k) {
      var on = k === key;
      dots += '<circle class="g-dot' + (on ? ' on' : '') + '" cx="' + x(45, flips[k][0]) +
        '" cy="' + y(20, flips[k][1]) + '" r="' + (on ? 10 : 7) + '"/>';
    });

    return '<div class="ps-guide">' +
      '<svg viewBox="0 0 240 170" role="img" aria-label="' + esc('站位示意圖：' + key) + '">' +
      '<rect class="g-car" x="90" y="30" width="60" height="110" rx="18"/>' +
      '<path class="g-glass" d="M97 62 H143 M97 112 H143"/>' +
      '<text x="120" y="52">車頭</text><text x="120" y="130">車尾</text>' +
      '<polygon class="g-cone" points="' + pt(45, 20) + ' ' + pt(144, 30) + ' ' + pt(90, 130) + '"/>' +
      dots +
      '<text class="g-here" x="' + x(45, flip[0]) + '" y="' + (flip[1] ? 132 : 46) + '">你站這裡</text>' +
      '</svg>' +
      '<div class="ps-guide-tip">手機橫拍，整台車拍進去</div>' +
      '</div>';
  }

  /** 一個拍照格（取車 4 角、儀表板、車損共用） */
  function photoSlotHtml(a, label, model) {
    return '<div class="photo-slot" data-angle="' + esc(a.key) + '">' +
      '<div class="ps-head"><b>' + esc(label) + '</b><span class="ps-status"></span></div>' +
      '<div class="ps-hint">' + esc(a.hint) + '</div>' +
      guideHtml(a.key, model) +
      '<img class="ps-thumb" alt="" hidden>' +
      '<div class="ps-msg"></div>' +
      '<div class="ps-actions">' +
      '<label class="btn small primary ps-shoot">📷 拍照<input type="file" accept="image/*" capture="environment" hidden></label>' +
      '<button type="button" class="btn small ps-retry" hidden>重新上傳</button>' +
      '</div></div>';
  }

  /**
   * 取還車頁面（12/22 取車分兩段）
   *   pickup：① 車外定位＋4 個角（勾車損加拍）→ 送出取車 → 確認畫面給櫃台 → 領鑰匙
   *   meter ：② 上車發動後拍儀表板＋填里程油量（補登）
   *   return：③ 定位＋4 個角＋儀表板＋里程油量 → 送出還車
   */
  function renderTrip() {
    var t = state.trip, info = t.info, b = t.b;
    var step = info.step || (info.phase === '取車' ? 'pickup' : 'return'); // 舊後端沒有 step
    var n = 0;
    var title = { 'pickup': '🚗 取車（1／2：車外）', 'meter': '📟 補登取車里程油量（2／2）', 'return': '🅿️ 還車' }[step];
    var html =
      '<div class="card trip-head">' +
      '<h2>' + title + '　' + esc(b.plate) + '</h2>' +
      '<div class="item-sub">' + fmtRange(b.start, b.end) + '・' + esc(b.purpose) + ' → ' + esc(b.destination) + '</div>' +
      (step === 'pickup' ? '<p class="hint">先在車外完成取車、把畫面給櫃台看、領鑰匙；<b>上車發動後</b>再補登儀表板與里程油量。</p>' : '') +
      (step === 'meter' ? '<p class="hint">請先發動車子，讓儀表板亮起來，里程數字和油表都要拍清楚。</p>' : '') +
      '</div>';

    if (info.geoOn) {
      html += '<div class="card"><h3>' + (++n) + '. 確認位置</h3><div id="tripGeo"></div></div>';
    }
    if (info.photoOn) {
      html += '<div class="card"><h3>' + (++n) + '. 拍照（' + info.angles.length + ' 張都要拍）</h3>' +
        '<p class="hint">按「拍照」會開啟相機' + (IS_ANDROID ? '；<b>跳出選單時請選「相機」</b>' : '') +
        '。照片要在現場拍，拍完會自動上傳。</p><div class="photo-grid">' +
        info.angles.map(function (a, i) { return photoSlotHtml(a, (i + 1) + '. ' + a.key, info.vehicleModel); }).join('') + '</div></div>';
    }

    var form = '';
    if (step === 'pickup') {
      // ① 車外：不填里程油量；勾車損要寫說明並加拍車損照片（業主需求 1）
      form =
        '<label class="check"><input type="checkbox" name="damage"> 發現車損（刮傷、凹陷、故障等）</label>' +
        '<div id="tripDamageBox" hidden>' +
        '<label>車損說明<textarea name="damageNote" maxlength="500" placeholder="例：右後保險桿有 10 公分刮痕"></textarea></label>' +
        (info.photoOn && info.damageAngle ? photoSlotHtml(info.damageAngle, '📷 車損照片（必拍）') : '') +
        '<p class="hint">回報後仍可取車，系統會通知管理者處理</p></div>';
    } else {
      var word = step === 'meter' ? '取車' : '還車';
      form =
        '<label>' + word + '里程（公里）<input name="mileage" type="number" required min="0" inputmode="numeric"></label>' +
        '<label>' + word + '油量' + fuelSelect('fuel') + '</label>';
    }
    if (step !== 'meter') form += '<label>備註（選填）<textarea name="note" maxlength="500" placeholder="車況、異常等"></textarea></label>';

    var btnText = { 'pickup': '送出取車', 'meter': '送出補登', 'return': '送出還車' }[step];
    html += '<div class="card"><h3>' + (++n) + '. ' + (step === 'pickup' ? '車況回報' : '填寫' + (step === 'meter' ? '取車' : '還車') + '資料') + '</h3>' +
      '<form id="tripForm">' + form +
      '<p id="tripMissing" class="hint"></p>' +
      '<button id="tripSubmit" class="btn block ' + (step === 'return' ? 'primary' : 'ok') + '" type="submit">' + btnText + '</button>' +
      '</form>' +
      '<button type="button" class="btn block trip-back" data-trip-back>返回</button></div>';

    t.step = step;
    $('#tripBody').innerHTML = html;
    if (info.geoOn) setGeo('locating', '定位中…第一次會詢問是否允許使用位置，請按「允許」');
    if (info.photoOn) {
      info.angles.forEach(function (a) { renderSlot(a.key); });
      if (info.damageAngle) renderSlot(info.damageAngle.key);
    }
    updateTripSubmit();
  }

  /* ---------- ① 定位 ---------- */

  function geoHelp() {
    return IS_ANDROID
      ? '請到手機「設定 → 應用程式 → LINE → 權限 → 位置」選「允許」，並確認手機的「定位」已開啟，再按「重新定位」。'
      : '請到 iPhone「設定 → 隱私權與安全性 → 定位服務」確認已開啟，並在「設定 → LINE → 位置」選「使用 App 期間」，再按「重新定位」。';
  }

  function setGeo(kind, text) {
    var box = $('#tripGeo');
    if (!box) return;
    var cls = { ok: 'ok', far: 'bad', error: 'bad', locating: 'info' }[kind] || 'info';
    box.innerHTML = '<div class="trip-result ' + cls + '">' + esc(text) + '</div>' +
      (kind === 'locating' ? '' : '<button type="button" class="btn small" data-trip-relocate>重新定位</button>');
  }

  /** 與後端 checkGeo_ 同規則：距離 − 誤差（最多扣 50 公尺）≤ 範圍 */
  function judgeGeo(loc, info) {
    var best = null;
    (info.sites || []).forEach(function (s) {
      var d = geoDistance(loc, s);
      if (!best || d < best.dist) best = { site: s.name, dist: Math.round(d) };
    });
    if (!best) return { ok: false, dist: 0, site: '' };
    best.ok = best.dist - Math.min(loc.acc, 50) <= info.radius;
    return best;
  }

  function geoDistance(a, b) {
    var R = 6371000, rad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function locateTrip() {
    var t = state.trip;
    if (!t) return;
    t.loc = null; t.geo = null;
    updateTripSubmit();
    if (!navigator.geolocation) { setGeo('error', '這支手機不支援定位，請聯絡管理者代為取還車'); return; }
    setGeo('locating', '定位中…第一次會詢問是否允許使用位置，請按「允許」');
    var best = null, finished = false;
    var watchId = navigator.geolocation.watchPosition(function (p) {
      var c = p.coords;
      if (!best || c.accuracy < best.acc) best = { lat: c.latitude, lng: c.longitude, acc: c.accuracy };
      if (best.acc <= TRIP_GEO_GOOD_ACC) finish();
      else setGeo('locating', '定位中…目前誤差 ±' + Math.round(best.acc) + ' 公尺，等待更準確的位置');
    }, function (err) {
      if (err.code === 1) finish(err); // 權限被拒：不用再等
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: TRIP_GEO_MAX_MS });
    var timer = setTimeout(function () { finish(); }, TRIP_GEO_MAX_MS);

    function finish(err) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      navigator.geolocation.clearWatch(watchId);
      if (state.trip !== t) return; // 已離開頁面
      if (!best) {
        setGeo('error', (err && err.code === 1 ? '✗ 沒有定位權限。' : '✗ 取不到位置（訊號不足）。到戶外或窗邊再試。') + geoHelp());
        return;
      }
      t.loc = best;
      t.geo = judgeGeo(best, t.info);
      var acc = '誤差 ±' + Math.round(best.acc) + ' 公尺';
      if (t.geo.ok) {
        setGeo('ok', '✔ 在「' + t.geo.site + '」範圍內（距離 ' + t.geo.dist + ' 公尺，' + acc + '）');
      } else {
        setGeo('far', '✗ 不在取還車地點（距離「' + t.geo.site + '」' + t.geo.dist.toLocaleString() + ' 公尺，' + acc +
          '；要在 ' + t.info.radius + ' 公尺內）。請到取還車地點後按「重新定位」；車子不在地點時，請聯絡管理者代為取還車。');
      }
      updateTripSubmit();
    }
  }

  /* ---------- ② 拍照 ---------- */

  function slotEl(angle) {
    var found = null;
    document.querySelectorAll('#tripBody .photo-slot').forEach(function (el) {
      if (el.getAttribute('data-angle') === angle) found = el;
    });
    return found;
  }

  function renderSlot(angle) {
    var t = state.trip, el = slotEl(angle);
    if (!t || !el) return;
    var p = t.photos[angle] || { status: 'none' };
    var label = {
      none: ['未拍', ''], busy: [p.msg || '上傳中…', 'busy'], done: ['✔ 已上傳', 'ok'], error: ['✗ 失敗', 'bad']
    }[p.status];
    var st = el.querySelector('.ps-status');
    st.textContent = label[0];
    st.className = 'ps-status ' + label[1];
    el.classList.toggle('done', p.status === 'done');
    var img = el.querySelector('.ps-thumb');
    img.hidden = !p.thumb;
    if (p.thumb) img.src = p.thumb;
    el.querySelector('.ps-msg').textContent =
      p.status === 'error' ? (p.error || '') :
      (p.status === 'done' && !p.thumb && p.at ? '已上傳（' + fmtTime.format(new Date(p.at)) + '）' : '');
    el.querySelector('.ps-retry').hidden = !(p.status === 'error' && p.blob);
    el.querySelector('.ps-shoot').firstChild.textContent = p.status === 'done' ? '📷 重拍' : '📷 拍照';
    el.querySelector('.ps-shoot').classList.toggle('primary', p.status !== 'done');
    updateTripSubmit();
  }

  function onTripPhoto(input) {
    var t = state.trip;
    var angle = input.closest('.photo-slot').getAttribute('data-angle');
    var file = input.files && input.files[0];
    input.value = '';
    if (!t || !file) return;
    var old = t.photos[angle];
    if (old && old.thumb) URL.revokeObjectURL(old.thumb);

    // 舊照片：手機檔案時間太久以前（後端也會再檢查一次）
    var ageMin = (Date.now() - file.lastModified) / 60000;
    if (ageMin > t.info.maxPhotoAgeMin) {
      t.photos[angle] = { status: 'error', error: '這張照片是 ' + Math.round(ageMin).toLocaleString() + ' 分鐘前拍的，請用相機在現場重新拍攝' };
      renderSlot(angle);
      return;
    }
    t.photos[angle] = { status: 'busy', msg: '處理中…' };
    renderSlot(angle);
    compressPhoto(file).then(function (blob) {
      if (state.trip !== t) return;
      t.photos[angle] = { status: 'busy', msg: '上傳中…', blob: blob, takenAt: file.lastModified, thumb: URL.createObjectURL(blob) };
      renderSlot(angle);
      uploadSlot(angle);
    }).catch(function () {
      t.photos[angle] = { status: 'error', error: '無法讀取這張照片，請重拍' };
      renderSlot(angle);
    });
  }

  function uploadSlot(angle) {
    var t = state.trip, p = t && t.photos[angle];
    if (!p || !p.blob) return;
    p.status = 'busy'; p.msg = '上傳中…';
    renderSlot(angle);
    blobToBase64(p.blob).then(function (b64) {
      return api('uploadTripPhoto', {
        bookingId: t.b.id, phase: t.info.phase, angle: angle, data: b64, takenAt: p.takenAt, loc: t.loc
      }, { silent: true, timeout: PHOTO_UPLOAD_TIMEOUT_MS });
    }).then(function () {
      if (state.trip !== t || t.photos[angle] !== p) return;
      p.status = 'done';
      renderSlot(angle);
    }).catch(function (err) {
      if (state.trip !== t || t.photos[angle] !== p) return;
      p.status = 'error';
      p.error = err && err.message ? err.message.replace('資料可能已經送出，請先到「我的預約」按重新整理確認，再決定是否重試', '請按「重新上傳」') : '上傳失敗';
      renderSlot(angle);
    });
  }

  /** 長邊縮到 PHOTO_MAX_EDGE，JPEG 品質 0.8 起往下調到 PHOTO_TARGET_KB 以內（D2 實測 0.1～1.8 秒） */
  function compressPhoto(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var w = img.naturalWidth, h = img.naturalHeight;
        var scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(w, h));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        var qs = [0.8, 0.7, 0.6, 0.5], i = 0;
        (function next() {
          canvas.toBlob(function (blob) {
            if (!blob) { reject(new Error('壓縮失敗')); return; }
            if (blob.size / 1024 <= PHOTO_TARGET_KB || i === qs.length - 1) resolve(blob);
            else { i++; next(); }
          }, 'image/jpeg', qs[i]);
        })();
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('無法讀取照片')); };
      img.src = url;
    });
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result).split(',')[1]); };
      r.onerror = function () { reject(new Error('讀取照片失敗')); };
      r.readAsDataURL(blob);
    });
  }

  /* ---------- ③ 送出 ---------- */

  function tripMissing() {
    var t = state.trip, miss = [];
    if (!t) return miss;
    if (t.info.geoOn && !(t.geo && t.geo.ok)) miss.push('位置確認');
    if (t.info.photoOn) {
      var left = t.info.angles.filter(function (a) { return !(t.photos[a.key] && t.photos[a.key].status === 'done'); });
      if (left.length) miss.push('照片（還差 ' + left.length + ' 張）');
      // 勾了「發現車損」：車損照片也要拍（業主需求 1）
      var dmg = document.querySelector('#tripForm [name=damage]');
      var dk = t.info.damageAngle && t.info.damageAngle.key;
      if (dmg && dmg.checked && dk && !(t.photos[dk] && t.photos[dk].status === 'done')) miss.push('車損照片');
    }
    return miss;
  }

  function updateTripSubmit() {
    var btn = $('#tripSubmit');
    if (!btn) return;
    var miss = tripMissing();
    btn.disabled = miss.length > 0;
    $('#tripMissing').textContent = miss.length ? '完成後才能送出：' + miss.join('、') : '';
  }

  function onTripSubmit(e) {
    e.preventDefault();
    var t = state.trip, f = e.target;
    if (!t || tripMissing().length) return;
    if (!f.reportValidity()) return;
    var step = t.step;
    var req;
    if (step === 'pickup') {
      var damage = f.damage.checked;
      if (damage && !f.damageNote.value.trim()) { toast('發現車損請簡單說明位置與狀況', true); f.damageNote.focus(); return; }
      req = api('pickup', { bookingId: t.b.id, note: f.note.value, damage: damage, damageNote: damage ? f.damageNote.value : '', loc: t.loc });
    } else if (step === 'meter') {
      req = api('pickupMeter', { bookingId: t.b.id, mileage: Number(f.mileage.value), fuel: f.fuel.value }).then(function () {
        if (state.trip !== t) return null;
        toast('已補登取車里程與油量，祝行車平安');
        backFromTrip();
        return null;
      });
    } else {
      req = api('returnVehicle', { bookingId: t.b.id, mileage: Number(f.mileage.value), fuel: f.fuel.value, note: f.note.value, loc: t.loc });
    }
    req.then(function (res) {
      if (!res || state.trip !== t) return;
      showTripConfirm(res.confirm);
    }).catch(function (err) {
      handleError(err);
      if (err.code === 'GEOFENCE' && t.info.geoOn) locateTrip();
    });
  }

  /** 大字確認畫面：給櫃台人員看（時間為伺服器時間；下方時鐘會走，避免拿截圖冒用） */
  function showTripConfirm(c) {
    var t = state.trip;
    if (!c) c = { phase: t.info.phase, plate: t.b.plate, driver: state.user.name, time: new Date().toISOString() };
    t.done = true;
    var isPickup = c.phase === '取車';
    $('#tripBody').innerHTML =
      '<div class="card trip-confirm ' + (isPickup ? 'pickup' : 'return') + '">' +
      '<div class="tc-check">✔</div>' +
      '<div class="tc-title">' + esc(c.phase) + '完成</div>' +
      '<div class="tc-plate">' + esc(c.plate) + '</div>' +
      '<div class="tc-row">駕駛：<b>' + esc(c.driver) + '</b></div>' +
      '<div class="tc-row">' + esc(c.phase) + '時間：<b>' + fmtDT.format(new Date(c.time)) + '</b></div>' +
      // 12/22 業主需求 5：還車畫面顯示本次行駛里程
      (!isPickup && c.distance !== null && c.distance !== undefined ? '<div class="tc-row">本次行駛：<b>' + esc(c.distance) + ' 公里</b></div>' : '') +
      '<div class="tc-clock">現在時間 <span id="tcClock"></span></div>' +
      '<p class="tc-hint">請將此畫面出示給櫃台人員，確認後' + (isPickup ? '領取' : '交還') + '鑰匙</p>' +
      '</div>' +
      (isPickup && t.step === 'pickup'
        // 取車分兩段：拿到鑰匙、上車發動後直接接著補登
        ? '<div class="card trip-next"><b>下一步：</b>拿到鑰匙、上車發動後，按下面按鈕拍儀表板並填里程油量（補登後才能還車）。' +
          '<button type="button" class="btn block ok" data-trip-meter>📟 上車了，補登里程油量</button></div>' +
          '<button type="button" class="btn block" data-trip-back>稍後再補登</button>'
        : '<button type="button" class="btn block primary" data-trip-back>完成</button>');
    function tick() {
      var el = $('#tcClock');
      if (el) el.textContent = new Intl.DateTimeFormat('zh-TW', {
        timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
      }).format(new Date());
    }
    tick();
    t.clock = setInterval(tick, 1000);
    window.scrollTo(0, 0);
  }

  function onTripClick(e) {
    if (e.target.closest('[data-trip-back]')) { backFromTrip(); return; }
    if (e.target.closest('[data-trip-meter]')) {
      // 確認畫面 → 直接進入補登（同一筆預約，重新取得步驟＝meter）
      var t = state.trip, b = t.b, reload = t.reload;
      leaveTrip();
      startTrip(b, reload);
      return;
    }
    if (e.target.closest('[data-trip-relocate]')) { locateTrip(); return; }
    var retry = e.target.closest('.ps-retry');
    if (retry) { uploadSlot(retry.closest('.photo-slot').getAttribute('data-angle')); }
  }

  function onTripChange(e) {
    if (e.target.matches('.photo-slot input[type=file]')) { onTripPhoto(e.target); return; }
    if (e.target.name === 'damage') {
      var box = $('#tripDamageBox');
      box.hidden = !e.target.checked;
      if (e.target.checked) box.querySelector('textarea').focus();
      updateTripSubmit(); // 勾了車損 → 車損照片變成必拍
    }
  }

  /* ============================================================
   * 用車需求（第三階段 3-3，F3）：要車但沒有駕駛 → 駕駛接單
   *   需求者（沒有駕駛授權）：在「徵求駕駛」填時段＋用車資料送出（不選車，submitRequest）；
   *                          這裡看自己的需求狀態、取消
   *   授權駕駛：看等待接單的需求，「同意接單」時選車（12/22 業主需求 3）或「婉拒」、切換「LINE 通知」
   *   管理者：看全部需求、代為取消
   *   從 LINE 推播按鈕開啟：?tab=request&rid=需求ID&act=accept|decline → 自動打開確認視窗
   * ============================================================ */

  /** 需求卡片 */
  function requestCard(r, actionsHtml, showRequester) {
    var lines = [];
    lines.push('<div class="item-sub">' + fmtRange(r.start, r.end) + (r.plate ? '・車輛 ' + esc(r.plate) : '') + '</div>');
    lines.push('<div class="item-sub">' + (showRequester ? '需求者：' + esc(r.requesterName) + '・' : '') +
      esc(r.purpose) + '・' + esc(r.passengers) + ' 人</div>');
    if (r.contact) lines.push('<div class="item-sub">聯絡：' + esc(r.contact) + '</div>');
    if (r.status === '已接單') lines.push('<div class="item-sub req-taken">駕駛：' + esc(r.driverName) + '</div>');
    if (r.status === '待接單' && r.mine) {
      lines.push('<div class="item-sub">' + (r.pushed ? '已 LINE 通知 ' + r.pushed + ' 位駕駛，等待接單' : '等待駕駛接單') + '</div>');
    }
    if (r.declinedByMe && r.status === '待接單') lines.push('<div class="item-sub">（您已婉拒過，仍可改為接單）</div>');
    if (r.note) lines.push('<div class="item-sub">備註：' + esc(r.note) + '</div>');
    return '<div class="item" data-request="' + esc(r.id) + '">' +
      '<div class="item-head"><span class="item-title">' + esc(r.destination) + '</span>' + badge(r.status) + '</div>' +
      lines.join('') +
      (actionsHtml ? '<div class="item-actions">' + actionsHtml + '</div>' : '') + '</div>';
  }

  function canCancelRequest(r) { return r.status === '待接單' || r.status === '已接單'; }

  function loadRequests() {
    var tk = state.token;
    var params = state.deepLink && state.deepLink.rid ? { requestId: state.deepLink.rid } : {};
    var hit = readCache('requests');
    showCached('#reqOpen', hit, function (d) { renderOpenRequests(d.open); });
    showCached('#reqMine', hit, function (d) { renderMyRequests(d.mine); });
    // 一般成員的「我的預約」只有用車需求，資料回來前要先把區塊打開，否則整頁空白
    var waiting = ['#reqOpen'];
    if (!canBook()) $('#reqMineBox').hidden = false;
    if (!canBook() || $('#reqMine').getAttribute('data-stale')) waiting.push('#reqMine');
    markUpdating(waiting);
    return api('requests', params).then(function (data) {
      if (!isSameSession(tk)) return;
      markFresh(['#reqOpen', '#reqMine']);
      renderRequests(data);
      // 聯絡電話不存在手機上
      var noContact = function (r) { return Object.assign({}, r, { contact: '' }); };
      writeCache('requests', { open: (data.open || []).map(noContact), mine: (data.mine || []).map(noContact) });
      handleRequestDeepLink(data);
    }).catch(function (err) {
      state.deepLink = null;
      markFailed(waiting);
      handleError(err);
    });
  }

  function renderOpenRequests(list) {
    $('#reqOpen').innerHTML = (list || []).map(function (r) {
      return requestCard(r, '<button class="btn ok small" data-req-act="accept">同意接單</button>' +
        (r.declinedByMe ? '' : '<button class="btn small" data-req-act="decline">婉拒</button>'), true);
    }).join('');
  }

  /** 我提出的需求：一般成員一定顯示；駕駛沒有提出過就整段隱藏 */
  function renderMyRequests(list) {
    $('#reqMineBox').hidden = canBook() && !(list || []).length;
    $('#reqMine').innerHTML = (list || []).map(function (r) {
      return requestCard(r, canCancelRequest(r) ? '<button class="btn danger small" data-req-act="cancel">取消需求</button>' : '', false);
    }).join('');
  }

  function renderRequests(data) {
    state.reqList = [].concat(data.open || [], data.mine || [], data.all || [], data.target ? [data.target] : []);

    // 駕駛的「用車需求」分頁：等待接單＋LINE 通知開關
    $('#reqNotify').checked = !!data.notifyOn;
    $('#reqNotify').disabled = false; // 3.3.20：讀到目前設定後才能勾
    renderOpenRequests(data.open);
    renderMyRequests(data.mine);

    $('#reqAdminBox').hidden = !(state.user && state.user.isAdmin);
    $('#reqAll').innerHTML = (data.all || []).map(function (r) {
      return requestCard(r, canCancelRequest(r) ? '<button class="btn danger small" data-req-act="adminCancel">取消</button>' : '', true);
    }).join('');
  }

  function findRequest(id) {
    return (state.reqList || []).filter(function (r) { return r.id === id; })[0];
  }

  /** 從 LINE 按鈕開啟：自動打開「接單／婉拒」確認視窗（只處理一次） */
  function handleRequestDeepLink(data) {
    var link = state.deepLink;
    if (!link) return;
    state.deepLink = null;
    var r = data.target;
    if (!r) return;
    var el = document.querySelector('[data-request="' + r.id.replace(/"/g, '') + '"]');
    if (el) { el.classList.add('flash'); el.scrollIntoView({ block: 'center' }); }
    if (r.status !== '待接單') {
      var msg = r.status === '已接單'
        ? (r.driverCode === state.user.code ? '這筆需求是您接的，請到「我的預約」查看' : '已有人接單（駕駛：' + r.driverName + '），謝謝您')
        : '這筆需求' + r.status + '，不需要處理';
      toast(msg, r.status !== '已接單' || r.driverCode !== state.user.code);
      return;
    }
    if (!data.canAccept) return; // 需求者本人從通知連結開啟：只顯示清單
    if (link.act === 'accept') acceptRequest(r);
    else if (link.act === 'decline') declineRequest(r);
  }

  function requestSummary(r) {
    return '<div class="summary"><b>' + esc(r.destination) + '</b><br>' + fmtRange(r.start, r.end) + '<br>' +
      '車輛：' + (r.plate ? esc(r.plate) : '接單時選擇') + '<br>' +
      '需求者：' + esc(r.requesterName) + '・' + esc(r.passengers) + ' 人<br>事由：' + esc(r.purpose) +
      (r.contact ? '<br>聯絡：' + esc(r.contact) : '') + '</div>';
  }

  /** 接單時可選的車：該時段空著、座位夠的車（預設選第一台） */
  function vehicleRadios(list, passengers) {
    var ok = list.filter(function (v) { return v.available && (!v.seats || v.seats >= passengers); });
    if (!ok.length) return '';
    return ok.map(function (v, i) {
      return '<label class="check radio"><input type="radio" name="vehicleId" value="' + esc(v.id) + '"' +
        (i === 0 ? ' checked' : '') + ' required> <b>' + esc(v.plate) + '</b> ' + esc(v.model) +
        (v.seats ? '・' + v.seats + ' 人座' : '') + '</label>';
    }).join('');
  }

  /**
   * 同意接單（12/22 業主需求 3）：需求沒有指定車 → 駕駛在這裡選車；
   * 舊需求（需求者已選車）→ 只確認。後端在鎖內再確認沒被接走、車沒被占用
   */
  function acceptRequest(r) {
    var pick = r.vehicleId
      ? Promise.resolve(null)
      : api('availability', { start: r.start, end: r.end });
    pick.then(function (list) {
      var radios = list ? vehicleRadios(list, Number(r.passengers) || 1) : '';
      if (list && !radios) {
        toast('這個時段已沒有座位足夠的空車，無法接單；請聯絡管理者', true);
        return null;
      }
      var body = requestSummary(r) +
        (list ? '<p class="field-title">選擇車輛</p>' + radios : '') +
        '<p class="hint">按「確定接單」後，會建立一筆以您為駕駛的預約，並 LINE 通知需求者。</p>';
      return openDialog('同意接單', body, '確定接單', 'ok');
    }).then(function (d) {
      if (!d) return;
      var params = { requestId: r.id };
      if (d.vehicleId) params.vehicleId = d.vehicleId;
      return api('acceptRequest', params).then(function (res) {
        toast('接單成功：' + res.booking.plate + '，已加到「我的預約」');
        userNavigated = true;
        switchTab('mine');
      });
    }).catch(function (err) {
      handleError(err);
      if (err.code === 'CONFLICT') loadRequests(); // 被別人接走或車被占用：重新整理清單
    });
  }

  function declineRequest(r) {
    openDialog('婉拒這筆需求', requestSummary(r) + '<p class="hint">婉拒不會通知任何人，只是記錄；之後改變主意仍可接單。</p>',
      '婉拒').then(function (d) {
      if (!d) return;
      api('declineRequest', { requestId: r.id }).then(function () {
        toast('已婉拒，謝謝回覆');
        loadRequests();
      }).catch(handleError);
    });
  }

  function cancelRequest(r, byAdmin) {
    var taken = r.status === '已接單';
    var body = requestSummary(r) +
      (taken ? '<p class="hint">已由 ' + esc(r.driverName) + ' 接單；取消後對應的預約會一併取消，並 LINE 通知駕駛。</p>' : '') +
      (byAdmin && !r.mine ? '<label>取消原因（會通知需求者）<input name="reason" required maxlength="200"></label>' : '<p>確定要取消這筆需求嗎？</p>');
    openDialog('取消用車需求', body, '確定取消', 'danger').then(function (d) {
      if (!d) return;
      api('cancelRequest', { requestId: r.id, reason: d.reason || '' }).then(function () {
        toast('已取消');
        loadRequests();
      }).catch(handleError);
    });
  }

  function onRequestAction(e) {
    var btn = e.target.closest('[data-req-act]');
    if (!btn) return;
    var r = findRequest(btn.closest('[data-request]').getAttribute('data-request'));
    if (!r) return;
    var act = btn.getAttribute('data-req-act');
    if (act === 'accept') acceptRequest(r);
    if (act === 'decline') declineRequest(r);
    if (act === 'cancel') cancelRequest(r, false);
    if (act === 'adminCancel') cancelRequest(r, true);
  }

  function onRequestNotifyChange(e) {
    var on = e.target.checked;
    api('setRequestNotify', { on: on }).then(function () {
      toast(on ? '已開啟：有新需求會用 LINE 通知您' : '已關閉 LINE 通知；仍可在這裡查看需求');
    }).catch(function (err) { e.target.checked = !on; handleError(err); });
  }

  /** 讀取 LINE 推播按鈕帶來的參數（rid、act）；沒有時回傳 null */
  function readRequestLink() {
    try {
      var p = new URLSearchParams(location.search);
      var rid = p.get('rid');
      if (!rid || !/^[\w-]{1,40}$/.test(rid)) return null;
      var act = p.get('act');
      return { rid: rid, act: act === 'accept' || act === 'decline' ? act : '' };
    } catch (e) { return null; }
  }

  /* ============================================================
   * 管理頁
   * ============================================================ */

  function loadAdmin() {
    var tk = state.token;
    showListLoading(['#adminInUse', '#adminRecent', '#adminVehicles']);
    Promise.all([api('adminBookings'), api('adminVehicles')]).then(function (res) {
      if (!isSameSession(tk)) return;
      var bookings = res[0], vehicles = res[1];
      // 第三階段 3-1：已取消審核，移除「待核准」區塊；舊資料的「待核准」列在近期預約，可取消
      var inUse = bookings.filter(function (b) { return b.status === '已取車'; })
        .sort(function (a, b) { return (b.overdue ? 1 : 0) - (a.overdue ? 1 : 0); });
      var recent = bookings.filter(function (b) { return b.status !== '已取車'; });

      // 第三階段 3-2：別人的預約 → 代為取車／還車（必填原因）；自己的預約請到「我的預約」正常取還車
      var mine = function (b) { return b.memberCode === state.user.code; };
      $('#adminInUse').innerHTML = inUse.map(function (b) {
        return bookingCard(b, (mine(b) ? '' : '<button class="btn small" data-act="proxyReturn">代為還車</button>') +
          '<button class="btn small" data-act="extend">⏱️ 延長</button>', true); // 12/22 業主需求 4：管理者可代為延長
      }).join('');
      $('#adminRecent').innerHTML = recent.map(function (b) {
        var act = '';
        if (isBooked(b.status) && !mine(b) && Date.now() >= pickupFrom(b).getTime()) {
          act += '<button class="btn small" data-act="proxyPickup">代為取車</button>';
        }
        if (isBooked(b.status) || b.status === '待核准') act += '<button class="btn danger small" data-act="cancel">取消</button>';
        return bookingCard(b, act, true);
      }).join('');

      $('#adminVehicles').innerHTML = vehicles.map(function (v) {
        var opts = ['可用', '停用', '保養中'].map(function (s) {
          return '<option' + (s === v.status ? ' selected' : '') + '>' + s + '</option>';
        }).join('');
        return '<div class="item" data-vehicle-id="' + esc(v.id) + '">' +
          '<div class="item-head"><span class="item-title">' + esc(v.plate) + '</span>' + badge(v.status) + '</div>' +
          '<div class="item-sub">' + esc(v.model) + (v.seats ? '・' + v.seats + ' 人座' : '') +
          (v.maintenanceDate ? '・保養日 ' + fmtDay.format(new Date(v.maintenanceDate)) : '') + '</div>' +
          '<div class="item-actions"><select data-vehicle-status>' + opts + '</select></div>' +
          '</div>';
      }).join('');

      // 存起來給按鈕事件查找
      $('#view-admin')._bookings = bookings;
      handleExtendLink(bookings, loadAdmin); // 從管理者逾時推播的「延長借車時間」開啟
    }).catch(function (err) {
      showListFailed(['#adminInUse', '#adminRecent', '#adminVehicles']);
      handleError(err);
    });
  }

  function onAdminAction(e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var id = btn.closest('[data-booking]').getAttribute('data-booking');
    var b = ($('#view-admin')._bookings || []).filter(function (x) { return x.id === id; })[0];
    if (!b) return;
    doBookingAction(btn.getAttribute('data-act'), b, loadAdmin);
  }

  function onVehicleStatusChange(e) {
    var sel = e.target.closest('[data-vehicle-status]');
    if (!sel) return;
    var id = sel.closest('[data-vehicle-id]').getAttribute('data-vehicle-id');
    api('setVehicleStatus', { vehicleId: id, status: sel.value })
      .then(function (v) { toast(v.plate + ' 已設為「' + v.status + '」'); loadAdmin(); })
      .catch(function (err) { handleError(err); loadAdmin(); });
  }

  /* ============================================================
   * 啟動
   * ============================================================ */

  /** 讀取網址的 ?tab=；不合法或沒有時回傳 null */
  function readTabParam() {
    var t = null;
    try { t = new URLSearchParams(location.search).get('tab'); } catch (e) { /* 舊瀏覽器忽略 */ }
    return VALID_TABS.indexOf(t) >= 0 ? t : null;
  }

  /* ============================================================
   * 意見回饋（第三階段）：寫入試算表「使用者回饋」，並通知管理者 Discord
   * ============================================================ */

  var FEEDBACK_TYPES = ['問題回報', '功能建議', '其他'];
  var FEEDBACK_MAX_LEN = 500;
  var TAB_LABELS = { book: '預約用車', calendar: '行事曆', request: '用車需求', mine: '我的預約', admin: '管理頁' };

  function openFeedback() {
    var body =
      '<label>類型<select name="type" required><option value="">請選擇</option>' +
      FEEDBACK_TYPES.map(function (t) { return '<option>' + esc(t) + '</option>'; }).join('') + '</select></label>' +
      '<label>內容<textarea name="content" required maxlength="' + FEEDBACK_MAX_LEN + '" rows="5" ' +
      'placeholder="遇到的問題、哪裡不好用、希望增加的功能…"></textarea></label>' +
      '<p class="hint">會一併記錄你的姓名、目前頁面與版本號，方便管理者回覆。最多 ' + FEEDBACK_MAX_LEN + ' 字。</p>';
    openDialog('意見回饋', body, '送出').then(function (d) {
      if (!d) return;
      api('submitFeedback', {
        type: d.type,
        content: d.content,
        page: TAB_LABELS[state.tab] || '',
        version: APP_VERSION
      }).then(function () { toast('已送出，謝謝你的回饋'); }).catch(handleError);
    });
  }

  /** 頁尾：聯絡窗口（後端設定，舊版後端沒有此欄位時用預設文字）＋版本號 */
  function renderFooter() {
    var c = state.config && state.config.contact ? String(state.config.contact).trim() : '';
    $('#footContact').textContent = c ? (/^(如有|有問題|請)/.test(c) ? c : '如有問題請洽：' + c) : DEFAULT_CONTACT;
    $('#footVersion').textContent = '版本 ' + APP_VERSION;
  }

  function init() {
    if (CFG.APP_NAME) {
      document.title = CFG.APP_NAME;
      $('#appTitle').textContent = CFG.APP_NAME;
    }

    // 還原登入狀態
    state.token = storageGet(TOKEN_KEY);
    try { state.user = JSON.parse(storageGet(USER_KEY) || 'null'); } catch (e) { state.user = null; }
    if (!state.token || !state.user) setSession(null, null);

    // 指定開啟的分頁（之後 LINE 圖文選單的各按鈕用 ?tab=book／calendar／mine 開啟）
    var qTab = readTabParam();
    state.tab = qTab;
    state.deepLink = readRequestLink(); // 第三階段 3-3：LINE 需求推播的「同意接單／婉拒」按鈕
    state.extendLink = readExtendLink(); // 12/22 業主需求 4：逾時推播的「延長借車時間」按鈕
    state.joinCode = readJoinParam();   // 12/20 業主需求 6：自助加入連結

    // 事件綁定
    $('#formLogin').addEventListener('submit', onLogin);
    $('#formJoin').addEventListener('submit', onJoin);
    $('#btnJoinToLogin').addEventListener('click', function () { clearJoinParam(); renderShell(); });
    $('#formSearch').addEventListener('submit', onSearch);
    $('#btnLogout').addEventListener('click', function () { logout(false); });
    $('#btnHome').addEventListener('click', goHome);
    $('#appTitle').addEventListener('click', goHome);
    $('#btnFeedback').addEventListener('click', openFeedback);
    $('#vehicleList').addEventListener('click', onVehicleClick);
    $('#myList').addEventListener('click', onMyAction);
    $('#view-admin').addEventListener('click', onAdminAction);
    $('#view-admin').addEventListener('change', onVehicleStatusChange);
    $('#view-calendar').addEventListener('click', onCalendarClick);
    $('#tripBody').addEventListener('click', onTripClick);       // 第三階段 3-2
    $('#tripBody').addEventListener('change', onTripChange);
    $('#tripBody').addEventListener('submit', onTripSubmit);
    $('#calVehicle').addEventListener('change', renderCalendar);
    $('#view-request').addEventListener('click', onRequestAction); // 第三階段 3-3：需求按鈕（data-req-act）
    $('#view-mine').addEventListener('click', onRequestAction);
    $('#view-admin').addEventListener('click', onRequestAction);
    $('#reqNotify').addEventListener('change', onRequestNotifyChange);
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      b.addEventListener('click', function () { userNavigated = true; switchTab(b.getAttribute('data-tab')); });
    });
    document.querySelectorAll('[data-refresh]').forEach(function (b) {
      b.addEventListener('click', function () {
        var r = b.getAttribute('data-refresh');
        if (r === 'mine') { loadMine(); loadRequests(); }
        else if (r === 'request') loadRequests();
        else if (r === 'calendar') loadCalendar();
        else { loadAdmin(); loadRequests(); }
      });
    });

    initSearchForm();
    renderFooter();

    if (!CFG.API_URL) {
      renderShell();
      toast('尚未設定 API_URL，請編輯 config.js', true);
      return;
    }

    /** 畫出版面（會一併讀取目前分頁的資料）並讀取規則設定（公開 API） */
    function startPage() {
      renderShell();
      api('config').then(function (c) { state.config = c; renderRuleHint(); renderFooter(); }).catch(function () { /* 不影響使用 */ });
    }

    var firstDeep = state.deepLink, firstExtend = state.extendLink;
    var waitingLine = maybeInLine() && !state.token;
    if (waitingLine) setLineWaiting(true);
    startingUp = true;

    var lineReady;
    if (maybeInLine() && isLiffRedirecting()) {
      // LIFF 暫時網址：馬上就會換頁，先不畫分頁、不讀資料（避免閃一下別的分頁、白讀一次）
      showView('boot');
      lineReady = initLine().then(waitLiffRedirect).then(startPage);
    } else {
      startPage();
      lineReady = initLine();
    }

    lineReady.then(function () {
      var shownTab = state.tab; // 畫面目前顯示的分頁
      // LIFF 會先把參數放在 liff.state，init 之後才轉回 ?tab=…，所以這裡再讀一次
      var t2 = readTabParam();
      if (t2 && t2 !== qTab && !userNavigated) state.tab = t2;
      if (!firstDeep) state.deepLink = readRequestLink();
      if (!firstExtend) state.extendLink = readExtendLink();
      var lateLink = (!firstDeep && !!state.deepLink) || (!firstExtend && !!state.extendLink); // 按鈕參數晚到
      if (!state.joinCode) state.joinCode = readJoinParam();
      // 已經登入的人點到加入連結：不用再加入
      if (state.token && state.joinCode) { clearJoinParam(); toast('您已經登入，不用再加入'); }
      else if (!state.token && state.joinCode) renderShell(); // LIFF 參數晚到：改顯示加入表單

      // 已登入：向後端確認身分是否仍有效（角色可能已被調整）
      if (state.token) {
        var before = JSON.stringify(state.user);
        return api('me').then(function (u) {
          setSession(state.token, u);
          // 使用者已自己點過分頁就不動；否則依網址指定的分頁（沒有＝依身分的預設分頁）
          var target = userNavigated ? state.tab : allowedTab(t2 || qTab);
          // 身分、分頁、按鈕參數都沒變就不重畫（重畫會把資料再讀一次）
          if (JSON.stringify(u) !== before || (!userNavigated && target !== shownTab) || lateLink) {
            state.tab = target;
            renderShell();
          }
        }).catch(function () { /* UNAUTHORIZED 已在 api() 內處理 */ });
      }
      // 尚未登入、且在 LINE 內開啟：用 LINE 身分自動登入
      if (state.lineIdToken) return lineAutoLogin();
    }).finally(function () {
      startingUp = false;
      if (waitingLine) setLineWaiting(false);
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
