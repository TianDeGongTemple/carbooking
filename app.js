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

  var state = {
    token: null,
    user: null,
    config: null,
    tab: 'book',
    search: null, // 最近一次查詢的起訖時間 { start, end }
    lineIdToken: null, // 在 LINE 內開啟時，LIFF 取得的 ID token（由後端向 LINE 驗證）
    bindMode: false,   // true＝登入表單用於「LINE 第一次綁定」
    calFrom: null,     // 行事曆起始日（台灣時間當天 00:00 的毫秒值）
    calData: null      // 行事曆最近一次查詢結果
  };

  var userNavigated = false; // 使用者是否已自己點過分頁／首頁（啟動時的身分確認不覆蓋使用者的選擇）
  var CAL_DAYS = 7;
  var DAY_MS = 24 * 3600 * 1000;
  var VALID_TABS = ['book', 'calendar', 'mine', 'admin'];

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
    '可用': 'ok', '停用': 'danger', '保養中': 'warn'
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

  var LOGIN_ACTIONS = ['login', 'lineLogin', 'lineBind'];
  /** 會寫入資料的動作（逾時時提示先確認，避免重複送出） */
  var WRITE_ACTIONS = ['createBooking', 'cancelBooking', 'pickup', 'returnVehicle',
    'setVehicleStatus', 'lineBind'];
  var API_TIMEOUT_MS = 20000;

  function api(action, params) {
    if (!CFG.API_URL) {
      return Promise.reject(new Error('尚未設定 API_URL，請編輯 config.js'));
    }
    var body = Object.assign({ action: action, token: state.token }, params || {});
    setLoading(true);

    // 逾時：Apps Script 偶爾在「取回結果」那一段卡住，避免畫面一直轉圈
    // 注意：逾時時後端可能已經執行完畢（例如預約已寫入），所以提示使用者先確認再重試
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, API_TIMEOUT_MS) : null;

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
      .finally(function () { clearTimeout(timer); setLoading(false); });
  }

  function handleError(err) {
    toast(err && err.message ? err.message : String(err), true);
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
  }

  function logout(expired) {
    setSession(null, null);
    clearUserData();
    renderShell();
    if (expired) toast('登入已失效，請重新登入', true);
  }

  /**
   * 清除畫面上屬於上一位使用者的資料（共用裝置時，避免下一個人看到）
   * 自己登出、帳號停用、登入過期被強制登出，都會執行
   */
  function clearUserData() {
    // 對話框開著的話，用「取消」關閉，讓對話框的 Promise 正常結束，不會殘留事件
    if ($('#dialog').open) $('#dialogCancel').click();

    resetSearchForm();

    var my = $('#myList');
    my._bookings = [];
    my.innerHTML = '';

    $('#view-admin')._bookings = [];
    ['#adminInUse', '#adminRecent', '#adminVehicles', '#calBody'].forEach(function (sel) {
      $(sel).innerHTML = '';
    });
    state.calFrom = null;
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

    api(binding ? 'lineBind' : 'login', params)
      .then(function (data) {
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
    setLoading(true);
    return loadLiffSdk()
      .then(function () { return window.liff.init({ liffId: CFG.LIFF_ID }); })
      .then(function () {
        if (!window.liff.isInClient()) return;
        state.lineIdToken = window.liff.getIDToken() || null;
      })
      .catch(function (err) {
        console.warn('LIFF 初始化失敗', err);
      })
      .then(function () { setLoading(false); });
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
    ['login', 'book', 'calendar', 'mine', 'admin'].forEach(function (v) {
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
    if (tab === 'book' && !canBook()) return 'calendar';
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
    if (home === 'calendar') state.calFrom = null; // 回到今天
    switchTab(home);
    if (home === 'book') resetSearchForm();
    window.scrollTo(0, 0);
  }

  function renderShell() {
    var loggedIn = !!state.token;
    $('#btnHome').hidden = !loggedIn;
    $('#userBox').hidden = !loggedIn;
    $('#tabbar').hidden = !loggedIn;
    if (!loggedIn) { showView('login'); return; }
    var role = state.user.isAdmin ? '（管理者）' : (state.user.isDriver ? '（駕駛）' : '');
    $('#userName').textContent = state.user.name + role;
    $('#tabAdmin').hidden = !state.user.isAdmin;
    $('#tabBook').hidden = !canBook();
    switchTab(allowedTab(state.tab));
  }

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tab);
    });
    showView(tab);
    if (tab === 'calendar') loadCalendar();
    if (tab === 'mine') loadMine();
    if (tab === 'admin') loadAdmin();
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
    $('#ruleHint').textContent = '可預約 ' + c.maxDaysAhead + ' 天內、單次最長 ' + c.maxHours + ' 小時；送出即完成預約';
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
    if (end.getTime() - start.getTime() > c.maxHours * 3600 * 1000) {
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
    state.search = { start: start, end: end };
    var tk = state.token;
    api('availability', { start: start, end: end })
      .then(function (list) { if (isSameSession(tk)) renderVehicles(list); })
      .catch(handleError);
  }

  function renderVehicles(list) {
    var box = $('#vehicleList');
    if (!list.length) { resetVehicleList(HINT_NO_VEHICLE); return; }
    // 可用的排前面
    list.sort(function (a, b) { return (b.available ? 1 : 0) - (a.available ? 1 : 0); });
    box.innerHTML = list.map(function (v) {
      var busy = v.busy.map(function (b) { return fmtRange(b.start, b.end) + '（' + esc(b.status) + '）'; }).join('<br>');
      return '<div class="item ' + (v.available ? 'selectable' : 'disabled') + '" data-vehicle="' + esc(v.id) + '">' +
        '<div class="item-head"><span class="item-title">' + esc(v.plate) + '</span>' +
        (v.available ? '<span class="badge ok">可預約</span>' : '<span class="badge danger">已被預約</span>') + '</div>' +
        '<div class="item-sub">' + esc(v.model) + (v.seats ? '・' + v.seats + ' 人座' : '') +
        (v.note ? '・' + esc(v.note) : '') + '</div>' +
        (busy ? '<div class="busy">占用：' + busy + '</div>' : '') +
        '</div>';
    }).join('');
    box._vehicles = list;
  }

  function onVehicleClick(e) {
    var el = e.target.closest('[data-vehicle]');
    if (!el || !el.classList.contains('selectable')) return;
    var v = ($('#vehicleList')._vehicles || []).filter(function (x) { return x.id === el.getAttribute('data-vehicle'); })[0];
    if (!v || !state.search) return;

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

  /** 時段在當天的顯示文字：跨日時以「前一天／隔天」的時間表示 */
  function timeInDay(startIso, endIso, dayMs) {
    var s = new Date(startIso).getTime(), e = new Date(endIso).getTime();
    var a = s < dayMs ? '前日 ' + fmtTime.format(new Date(s)) : fmtTime.format(new Date(s));
    var b = e > dayMs + DAY_MS ? '隔日 ' + fmtTime.format(new Date(e)) : fmtTime.format(new Date(e));
    return a + '–' + b;
  }

  function segClass(b) {
    if (b.overdue) return 'overdue';
    if (b.status === '已取車') return 'inuse';
    if (b.status === '已還車') return 'returned';
    return 'booked';
  }

  function loadCalendar() {
    if (state.calFrom === null) state.calFrom = todayStartMs();
    var tk = state.token;
    var from = state.calFrom;
    api('calendar', { from: new Date(from).toISOString(), days: CAL_DAYS })
      .then(function (data) {
        if (!isSameSession(tk) || from !== state.calFrom) return; // 已切換週次或登出
        state.calData = data;
        renderCalendarVehicles(data.vehicles);
        renderCalendar();
      })
      .catch(handleError);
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

  function renderCalendar() {
    var data = state.calData;
    if (!data) return;
    var vf = $('#calVehicle').value;
    var vehicles = data.vehicles.filter(function (v) { return !vf || v.id === vf; });
    var today = todayStartMs();
    var html = '';

    if (!vehicles.length) {
      $('#calBody').innerHTML = '<div class="empty-hint">目前沒有車輛資料</div>';
      return;
    }

    for (var i = 0; i < CAL_DAYS; i++) {
      var day = state.calFrom + i * DAY_MS;
      var dayEnd = day + DAY_MS;
      var list = data.bookings.filter(function (b) {
        return (!vf || b.vehicleId === vf) &&
          new Date(b.start).getTime() < dayEnd && new Date(b.end).getTime() > day;
      });

      // 每台車一條 24 小時時間軸
      var tracks = vehicles.map(function (v) {
        var segs = list.filter(function (b) { return b.vehicleId === v.id; }).map(function (b) {
          var s = Math.max(new Date(b.start).getTime(), day), e = Math.min(new Date(b.end).getTime(), dayEnd);
          var left = (s - day) / DAY_MS * 100, width = Math.max((e - s) / DAY_MS * 100, 1.5);
          return '<i class="seg ' + segClass(b) + (b.mine ? ' mine' : '') + '" style="left:' + left.toFixed(2) +
            '%;width:' + width.toFixed(2) + '%" title="' + esc(timeInDay(b.start, b.end, day) + ' ' + b.memberName) + '"></i>';
        }).join('');
        return '<div class="cal-row"><span class="cal-plate">' + esc(v.plate) + '</span>' +
          '<div class="cal-track">' + segs + '</div></div>';
      }).join('');

      var items = list.map(function (b) {
        return '<li class="' + (b.mine ? 'mine' : '') + '"><span class="cal-time">' + esc(timeInDay(b.start, b.end, day)) + '</span>' +
          '<span class="cal-who">' + esc(b.plate) + '・' + esc(b.memberName) + (b.mine ? '（我）' : '') + '</span>' +
          badge(b.status, b.overdue) + '</li>';
      }).join('');

      var canBookDay = canBook() && dayEnd > Date.now();
      html += '<div class="cal-day' + (day === today ? ' today' : '') + '">' +
        '<div class="cal-date"><b>' + dayLabel(day) + '</b>' + (day === today ? '<span class="badge primary">今天</span>' : '') +
        (canBookDay ? '<button class="btn small" type="button" data-cal-book="' + day + '">預約這天</button>' : '') + '</div>' +
        '<div class="cal-axis"><span></span><div><b style="left:25%">6</b><b style="left:50%">12</b><b style="left:75%">18</b></div></div>' +
        tracks +
        (items ? '<ul class="cal-list">' + items + '</ul>' : '<p class="cal-free">全天無預約</p>') +
        '</div>';
    }
    $('#calBody').innerHTML = html;
  }

  function onCalendarClick(e) {
    var nav = e.target.closest('[data-cal]');
    if (nav) {
      var act = nav.getAttribute('data-cal');
      if (state.calFrom === null) state.calFrom = todayStartMs();
      state.calFrom = act === 'today' ? todayStartMs() : state.calFrom + (act === 'next' ? 1 : -1) * CAL_DAYS * DAY_MS;
      loadCalendar();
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
    toast('已帶入 ' + dayLabel(dayMs) + '，可調整時段後查詢');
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
        a.push('<button class="btn ok small" data-act="pickup">取車登記</button>');
      } else {
        // 還沒到可取車時間：不顯示按鈕，改顯示提示，避免志工白填一次表單
        a.push('<span class="action-hint">可於 ' + fmtDT.format(from) + ' 起取車</span>');
      }
    }
    if (b.status === '已取車') a.push('<button class="btn primary small" data-act="return">還車登記</button>');
    if (isBooked(b.status) || b.status === '待核准') a.push('<button class="btn danger small" data-act="cancel">取消預約</button>');
    return a.join('');
  }

  function loadMine() {
    var tk = state.token;
    api('myBookings').then(function (list) {
      if (!isSameSession(tk)) return;
      var box = $('#myList');
      box._bookings = list;
      box.innerHTML = list.map(function (b) { return bookingCard(b, myActions(b), false); }).join('');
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

    if (act === 'pickup' || act === 'return') {
      var isPickup = act === 'pickup';
      var body = summary +
        '<label>' + (isPickup ? '取車' : '還車') + '里程（公里）<input name="mileage" type="number" required min="0" inputmode="numeric"></label>' +
        '<label>' + (isPickup ? '取車' : '還車') + '油量' + fuelSelect('fuel') + '</label>' +
        '<label>備註（選填）<textarea name="note" maxlength="500" placeholder="車況、異常等"></textarea></label>';
      openDialog(isPickup ? '取車登記' : '還車登記', body, '送出').then(function (d) {
        if (!d) return;
        api(isPickup ? 'pickup' : 'returnVehicle', {
          bookingId: b.id, mileage: Number(d.mileage), fuel: d.fuel, note: d.note
        }).then(function () {
          toast(isPickup ? '已登記取車，行車平安' : '已登記還車，辛苦了');
          reload();
        }).catch(handleError);
      });
    }
  }

  /* ============================================================
   * 管理頁
   * ============================================================ */

  function loadAdmin() {
    var tk = state.token;
    Promise.all([api('adminBookings'), api('adminVehicles')]).then(function (res) {
      if (!isSameSession(tk)) return;
      var bookings = res[0], vehicles = res[1];
      // 第三階段 3-1：已取消審核，移除「待核准」區塊；舊資料的「待核准」列在近期預約，可取消
      var inUse = bookings.filter(function (b) { return b.status === '已取車'; })
        .sort(function (a, b) { return (b.overdue ? 1 : 0) - (a.overdue ? 1 : 0); });
      var recent = bookings.filter(function (b) { return b.status !== '已取車'; });

      $('#adminInUse').innerHTML = inUse.map(function (b) {
        return bookingCard(b, '<button class="btn small" data-act="return">代為還車</button>', true);
      }).join('');
      $('#adminRecent').innerHTML = recent.map(function (b) {
        var act = (isBooked(b.status) || b.status === '待核准') ? '<button class="btn danger small" data-act="cancel">取消</button>' : '';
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
    }).catch(handleError);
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

    // 事件綁定
    $('#formLogin').addEventListener('submit', onLogin);
    $('#formSearch').addEventListener('submit', onSearch);
    $('#btnLogout').addEventListener('click', function () { logout(false); });
    $('#btnHome').addEventListener('click', goHome);
    $('#appTitle').addEventListener('click', goHome);
    $('#vehicleList').addEventListener('click', onVehicleClick);
    $('#myList').addEventListener('click', onMyAction);
    $('#view-admin').addEventListener('click', onAdminAction);
    $('#view-admin').addEventListener('change', onVehicleStatusChange);
    $('#view-calendar').addEventListener('click', onCalendarClick);
    $('#calVehicle').addEventListener('change', renderCalendar);
    document.querySelectorAll('.tabbar button').forEach(function (b) {
      b.addEventListener('click', function () { userNavigated = true; switchTab(b.getAttribute('data-tab')); });
    });
    document.querySelectorAll('[data-refresh]').forEach(function (b) {
      b.addEventListener('click', function () {
        var r = b.getAttribute('data-refresh');
        if (r === 'mine') loadMine(); else if (r === 'calendar') loadCalendar(); else loadAdmin();
      });
    });

    initSearchForm();
    renderShell();

    if (!CFG.API_URL) {
      toast('尚未設定 API_URL，請編輯 config.js', true);
      return;
    }

    // 讀取規則設定（公開 API）
    api('config').then(function (c) { state.config = c; renderRuleHint(); }).catch(function () { /* 不影響使用 */ });

    initLine().then(function () {
      // LIFF 會先把參數放在 liff.state，init 之後才轉回 ?tab=…，所以這裡再讀一次
      var t2 = readTabParam();
      if (t2 && t2 !== qTab) state.tab = t2;
      var wantTab = t2 || qTab; // 網址指定的分頁（沒有＝依身分的預設分頁）

      // 已登入：向後端確認身分是否仍有效（角色可能已被調整）
      if (state.token) {
        api('me').then(function (u) {
          setSession(state.token, u);
          // 身分確認後重新決定分頁（舊版存的身分沒有「授權駕駛」，一開始可能被導到行事曆）；
          // 使用者已自己點過分頁就不動
          if (!userNavigated) state.tab = wantTab;
          renderShell();
        }).catch(function () { /* UNAUTHORIZED 已在 api() 內處理 */ });
        return;
      }
      // 尚未登入、且在 LINE 內開啟：用 LINE 身分自動登入
      if (state.lineIdToken) lineAutoLogin();
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
