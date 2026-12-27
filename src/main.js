/* ===== FX Forecast Terminal — ЛОКАЛЬНАЯ ВЕРСИЯ =====
   Работает с file:// без серверов. База курсов ЦБ РФ лежит рядом в fx-history.js
   (window.FX_HIST, 10 лет). При открытии страницы догружаются только новые дни
   с JSON-зеркала cbr-xml-daily.ru (резерв — JSONP-канал); дельта сразу пишется
   в localStorage, а кнопка «Сохранить базу» перезаписывает fx-history.js
   (в Chrome/Edge — напрямую через File System Access API, иначе — скачивание).
   Кросс-курсы без рубля — через рублёвые курсы обеих валют (RUB = 1).
   Прогноз: ансамбль (damped Holt + Theta + дрейф) на log-курсе; тренд: лог-линейная
   регрессия. Внешних CDN нет: Chart.js и шрифты лежат локально в src/. */
(function () {
  'use strict';

  var CBR = 'https://www.cbr-xml-daily.ru'; /* зеркало официальных курсов ЦБ РФ, JSON + CORS */
  var state = { base: 'USD', quote: 'EUR', windowDays: 365, horizon: 14, src: 'cbr', manual: null };
  /* state.manual = {from,to} ISO — ручной диапазон (только сессия, не сохраняем) */
  var chart = null;
  var spreadChart = null;
  var mainChartLabels = []; /* единая ось X основного графика и панели спреда */
  var spreadOn = false; /* восстанавливается из настроек при запуске, по умолчанию панель скрыта */
  var spreadUnit = 'pct'; /* pct | delta; разница на сумму операции не рассчитывается */
  var loadSeq = 0;

  var $ = function (id) { return document.getElementById(id); };
  var led = $('statusLed');

  /* ---------- helpers ---------- */
  function fmt(v, forceDigits) {
    if (v == null || !isFinite(v)) return '—';
    var a = Math.abs(v);
    var d = forceDigits != null ? forceDigits : (a >= 500 ? 2 : a >= 0.01 ? 4 : 6); /* ЦБ публикует 4 знака — держим их везде */
    return new Intl.NumberFormat('ru-RU', { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
  }
  function fmtPct(v, digits) {
    if (v == null || !isFinite(v)) return '—';
    var s = (v > 0 ? '+' : '') + (v * 100).toFixed(digits == null ? 2 : digits).replace('.', ',');
    return s + ' %';
  }
  function isoDay(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function fmtDateRU(iso) {
    var p = iso.split('-');
    return p[2] + '.' + p[1] + '.' + p[0];
  }
  function fmtDateShort(iso) {
    var p = iso.split('-');
    return p[2] + '.' + p[1] + '.' + p[0].slice(2);
  }
  function setLed(mode, text) {
    led.className = 'led' + (mode ? ' ' + mode : '');
    led.textContent = text;
  }
  function fetchJSON(url, opts) {
    /* таймаут: зависший запрос не должен навсегда занимать воркер загрузчика */
    var ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var to = null;
    if (ac) {
      to = setTimeout(function () { ac.abort(); }, 20000);
      opts = Object.assign({}, opts, { signal: ac.signal });
    }
    function done() { if (to) clearTimeout(to); }
    return fetch(url, opts).then(function (r) {
      /* 404 = «файла этого дня нет в архиве» (выходной/праздник/будущий день):
         это нормальный ответ при посуточном пробе архива, а не ошибка —
         возвращаем null, не сжигая повторные попытки и резервный JSONP-канал */
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) { done(); return j; }, function (e) { done(); throw e; });
  }
  /* уступка кадра между пачками без таймера: в фоновых вкладках Chrome принудительно
     замедляет setTimeout до ≥1 с, из-за чего загрузка «в соседней вкладке» ползёт;
     сообщение MessageChannel таймером не считается и не душится */
  var yieldTask = (function () {
    if (typeof MessageChannel !== 'undefined') {
      var ch = new MessageChannel(), q = [];
      ch.port1.onmessage = function () { var f = q.shift(); if (f) f(); };
      return function (f) { q.push(f); ch.port2.postMessage(0); };
    }
    return function (f) { setTimeout(f, 0); };
  })();
  /* резервный канал: JSONP-версия зеркала. Тег <script> не подчиняется CORS — спасает,
     когда контент доходит, но CORS-заголовки вырезаны фильтром провайдера/лимитером.
   Имя колбэка у зеркала одно на всех (CBR_XML_Daily_Ru) — вызовы строго по очереди */
  function jsonpFetch(url) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      var to = setTimeout(function () { cleanup(); reject(new Error('jsonp timeout')); }, 20000);
      function cleanup() { clearTimeout(to); s.remove(); window.CBR_XML_Daily_Ru = undefined; }
      window.CBR_XML_Daily_Ru = function (data) { cleanup(); resolve(data); };
      s.onerror = function () { cleanup(); reject(new Error('jsonp error')); };
      s.src = url.replace(/daily_json\.js$/, 'daily_jsonp.js');
      document.head.appendChild(s);
    });
  }
  /* fetch с повторными попытками — для актуального снимка и предыдущей установки */
  function fetchRetry(url, tries, opts) {
    return fetchJSON(url, opts).catch(function (err) {
      if (tries <= 1) throw err;
      return new Promise(function (res) { setTimeout(res, 700); })
        .then(function () { return fetchRetry(url, tries - 1, opts); });
    });
  }

  /* ---------- часы (московское время) ---------- */
  var mskFmt = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  });
  function tickClock() { $('clock').textContent = mskFmt.format(new Date()) + ' МСК'; }
  tickClock();
  setInterval(tickClock, 1000);

  /* ---------- снимок ЦБ (актуальный + предыдущая установка) ---------- */
  /* rateOf: единиц валюты-знаменателя активного источника за 1 ед. валюты (Value/Nominal); знаменатель = 1 */
  function rateOf(valute, code) {
    if (code === DB.num) return 1;
    var r = valute && valute[code];
    return r ? r.Value / r.Nominal : null;
  }

  /* ---------- лента котировок (конфиг зависит от источника) ---------- */
  var TICKER_CFG = {
    cbr: { majors: ['USD', 'EUR', 'CNY', 'KZT'],
           cross: [['EUR', 'USD'], ['GBP', 'USD'], ['USD', 'JPY'], ['USD', 'CHF'], ['USD', 'TRY'], ['USD', 'INR']] },
    nbk: { majors: ['USD', 'EUR', 'RUB', 'CNY'],
           cross: [['EUR', 'USD'], ['GBP', 'USD'], ['USD', 'JPY'], ['USD', 'CNY']] }
  };
  function tkChip(label, val, chg) {
    var cls = chg > 0 ? 'up' : chg < 0 ? 'dn' : '';
    var arrow = chg > 0 ? '▲' : chg < 0 ? '▼' : '•';
    return '<span class="tk"><b>' + label + '</b><span class="v">' + fmt(val) + '</span>' +
      '<span class="' + cls + '">' + arrow + ' ' + Math.abs(chg * 100).toFixed(2).replace('.', ',') + '%</span></span>';
  }
  var lastTickerSnap = null; /* последний снимок для перерисовки ленты при смене режима */
  function loadTicker(snap) {
    if (SEC !== 'fx') return; /* тикер контекстный: чужой раздел — не трогаем */
    lastTickerSnap = snap;
    var cfg = TICKER_CFG[state.src] || TICKER_CFG.cbr;
    var html = '';
    cfg.majors.forEach(function (cc) {
      var v = rateOf(snap.cur, cc), p = snap.prev ? rateOf(snap.prev, cc) : null;
      if (v != null) html += tkChip(cc + '/' + DB.num, v, p ? v / p - 1 : 0);
    });
    cfg.cross.forEach(function (pair) {
      var v1 = rateOf(snap.cur, pair[0]), v2 = rateOf(snap.cur, pair[1]);
      var p1 = snap.prev ? rateOf(snap.prev, pair[0]) : null;
      var p2 = snap.prev ? rateOf(snap.prev, pair[1]) : null;
      if (v1 && v2) html += tkChip(pair[0] + '/' + pair[1], v1 / v2, (p1 && p2) ? (v1 / v2) / (p1 / p2) - 1 : 0);
    });
    $('tickerTrack').innerHTML = html
      ? (settings.ticker === 'static' ? html : html + html) /* дубль — только для бесшовной бегущей */
      : '<span class="tk"><b>ЛЕНТА НЕДОСТУПНА</b></span>';
  }

  /* ---------- разделы терминала и командный рельс ---------- */
  var SEC = 'fx';
  var SEC_NAMES = { fx: 'FX Forecast', zc: 'Zero Curve', kr: 'Key Rate', cpi: 'CPI' };
  var RAIL_KEY = 'mp:rail'; /* full | mini | off */
  var railCur = 'full', railLastVis = 'full';

  /* факт-чип для тикеров разделов-заглушек (значение без знака изменения) */
  function tkFact(label, val) {
    return '<span class="tk"><b>' + label + '</b><span class="flat">' + val + '</span></span>';
  }
  function tickerStub(sec) {
    var html = '';
    if (sec === 'zc') {
      ['1Y', '2Y', '3Y', '5Y', '7Y', '10Y'].forEach(function (t) { html += tkFact(t, '—'); });
      html += tkFact('10Y−2Y', '—');
      html += '<span class="tk-hint">Доходности ОФЗ появятся вместе с разделом</span>';
    } else if (sec === 'kr') {
      html += tkFact('Ключевая ставка', '—') + tkFact('Предыдущая', '—') +
        tkFact('RUONIA', '—') + tkFact('След. заседание', '—');
      html += '<span class="tk-hint">Ставка ЦБ РФ появится вместе с разделом</span>';
    } else if (sec === 'cpi') {
      html += tkFact('ИПЦ г/г', '—') + tkFact('ИПЦ м/м', '—') +
        tkFact('Цель ЦБ', '4,0%') + tkFact('Отклонение', '—');
      html += '<span class="tk-hint">Инфляция появится вместе с разделом</span>';
    }
    $('tickerTrack').innerHTML = html ? (settings.ticker === 'static' ? html : html + html) : '';
  }

  function setSection(sec) {
    if (!SEC_NAMES[sec] || sec === SEC) return;
    SEC = sec;
    document.querySelectorAll('.ritem').forEach(function (b) {
      var on = b.dataset.sec === sec;
      b.classList.toggle('act', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    document.querySelectorAll('.section').forEach(function (s) {
      s.hidden = s.id !== 'sec-' + sec;
    });
    ['setSecLabel', 'helpSecLabel'].forEach(function (id) {
      var el = $(id); if (el) el.textContent = 'Раздел: ' + SEC_NAMES[sec];
    });
    document.querySelectorAll('.dsec').forEach(function (d) {
      d.hidden = d.dataset.dsec !== sec;
    });
    if (sec === 'fx') tickerFromDb(); else tickerStub(sec);
    window.scrollTo(0, 0);
  }

  /* рельс: full / mini / off; выбор пользователя — в localStorage */
  function railPref() { try { return localStorage.getItem(RAIL_KEY); } catch (e) { return null; } }
  function applyRail(st, save) {
    railCur = st;
    if (st !== 'off') railLastVis = st;
    var rail = $('rail');
    rail.classList.toggle('mini', st === 'mini');
    rail.classList.toggle('off', st === 'off');
    rail.setAttribute('aria-hidden', st === 'off' ? 'true' : 'false');
    var tg = $('railToggle');
    tg.textContent = st === 'mini' ? '›' : '‹';
    tg.title = st === 'mini' ? 'Развернуть панель разделов' : 'Свернуть панель разделов';
    tg.setAttribute('aria-label', tg.title);
    if (save) { try { localStorage.setItem(RAIL_KEY, st); } catch (e) { /* noop */ } }
  }
  function railVisibleToggle() { applyRail(railCur === 'off' ? railLastVis : 'off', true); }
  document.querySelectorAll('.ritem').forEach(function (b) {
    b.addEventListener('click', function () { setSection(b.dataset.sec); });
  });
  $('railToggle').addEventListener('click', function () {
    applyRail(railCur === 'mini' ? 'full' : 'mini', true);
  });
  $('railBtn').addEventListener('click', railVisibleToggle);
  /* без сохранённого выбора рельс сам переходит в mini на узких окнах */
  window.addEventListener('resize', function () {
    if (!railPref()) applyRail(window.innerWidth < 1180 ? 'mini' : 'full', false);
  });

  /* ---------- список валют (перечень активного источника + его знаменатель) ---------- */
  var PIN_CFG = {
    cbr: ['USD', 'EUR', 'RUB', 'CNY', 'GBP', 'CHF', 'JPY', 'KZT'],
    nbk: ['USD', 'EUR', 'KZT', 'RUB', 'CNY', 'GBP']
  };
  function buildCurrencies() {
    var names = DB.names;
    var PIN = PIN_CFG[state.src] || PIN_CFG.cbr;
    var codes = Object.keys(names);
    codes.sort(function (a, b) {
      var ia = PIN.indexOf(a), ib = PIN.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      return a < b ? -1 : a > b ? 1 : 0;
    });
    var opts = codes.map(function (c) { return '<option value="' + c + '">' + c + ' — ' + names[c] + '</option>'; }).join('');
    var b = $('baseSel'), q = $('quoteSel');
    b.innerHTML = opts; q.innerHTML = opts;
    b.value = state.base; q.value = state.quote;
    b.disabled = false; q.disabled = false;
  }
  /* если в снимке зеркала появились новые валюты — дописываем имена и перестраиваем список */
  function mergeNamesFromSnapshot(valute) {
    var added = false;
    Object.keys(valute || {}).forEach(function (cc) {
      if (!DB.names[cc]) { DB.names[cc] = valute[cc].Name; added = true; }
    });
    if (added) buildCurrencies();
  }

  /* ---------- модель: ансамбль из трёх по лог-курсу ---------- */
  function median(arr) {
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function med3(a, b, c) { return a > b ? (b > c ? b : a > c ? c : a) : (a > c ? a : b > c ? c : b); }

  /* робастная σ через MAD: один шоковый день не раздувает полосу надолго */
  function robustSigma(errors) {
    var m = median(errors);
    var dev = errors.map(function (e) { return Math.abs(e - m); });
    return 1.4826 * median(dev);
  }

  /* Holt с затухающим трендом: l = α·y + (1−α)(l + φ·b); b = β·Δl + (1−β)·φ·b;
     прогноз: l + (φ+φ²+…+φʰ)·b — тренд затухает, а не улетает линейно */
  function fitDampedHolt(y, alpha, beta, phi) {
    var n = y.length;
    var l = y[0], b = y[1] - y[0];
    var errors = [];
    for (var i = 1; i < n; i++) {
      errors.push(y[i] - (l + phi * b));
      var lp = l;
      l = alpha * y[i] + (1 - alpha) * (l + phi * b);
      b = beta * (l - lp) + (1 - beta) * phi * b;
    }
    return { l: l, b: b, errors: errors };
  }
  /* подбор α/β/φ: в режиме АВТО — сетка по одношаговой SSE под конкретный ряд,
     в ручном — параметры из настроек */
  function dampedHoltBest(y, h) {
    var best;
    if (settings.modelMode === 'manual') {
      var f0 = fitDampedHolt(y, settings.holt.alpha, settings.holt.beta, settings.holt.phi);
      best = { l: f0.l, b: f0.b, errors: f0.errors,
               alpha: settings.holt.alpha, beta: settings.holt.beta, phi: settings.holt.phi };
    } else {
      var ALPHAS = [0.3, 0.5, 0.7, 0.9], BETAS = [0.01, 0.05, 0.1], PHIS = [0.8, 0.9, 0.95, 0.99];
      best = null;
      for (var ia = 0; ia < ALPHAS.length; ia++)
        for (var ib = 0; ib < BETAS.length; ib++)
          for (var ip = 0; ip < PHIS.length; ip++) {
            var f = fitDampedHolt(y, ALPHAS[ia], BETAS[ib], PHIS[ip]);
            var sse = 0;
            for (var i = 0; i < f.errors.length; i++) sse += f.errors[i] * f.errors[i];
            if (!best || sse < best.sse)
              best = { sse: sse, l: f.l, b: f.b, errors: f.errors, alpha: ALPHAS[ia], beta: BETAS[ib], phi: PHIS[ip] };
          }
    }
    var fc = [], s = 0, pk = 1;
    for (var k = 1; k <= h; k++) { pk *= best.phi; s += pk; fc.push(best.l + s * best.b); }
    return { forecast: fc, errors: best.errors, params: { alpha: best.alpha, beta: best.beta, phi: best.phi } };
  }

  /* SES с подбором α (для Theta) */
  function sesBest(y) {
    var best = null;
    for (var ai = 1; ai <= 9; ai++) {
      var alpha = ai / 10;
      var l = y[0], sse = 0;
      for (var i = 1; i < y.length; i++) {
        var e = y[i] - l;
        sse += e * e;
        l += alpha * e;
      }
      if (!best || sse < best.sse) best = { sse: sse, level: l, alpha: alpha };
    }
    return best;
  }

  /* Theta-метод: тета-линия θ=2 (удвоенная кривизна минус тренд) + SES на ней,
     итог — полусумма с экстраполяцией линейного тренда */
  function thetaForecast(y, h) {
    var n = y.length;
    var reg = ols(y);
    var z2 = [];
    for (var i = 0; i < n; i++) z2.push(2 * y[i] - (reg.a + reg.b * i));
    var fit = sesBest(z2);
    var fc = [];
    for (var k = 1; k <= h; k++) fc.push(0.5 * (fit.level + reg.a + reg.b * (n - 1 + k)));
    return { forecast: fc, alpha: fit.alpha };
  }

  /* ансамбль: damped Holt + Theta + наивный дрейф; точка — медиана трёх (log);
     полоса 90%: робастная σ·√h плюс разброс между моделями (расходятся — полоса шире) */
  function ensembleForecast(logY, h) {
    var n = logY.length;
    var dh = dampedHoltBest(logY, h);
    var th = thetaForecast(logY, h);
    var drift = (logY[n - 1] - logY[0]) / (n - 1);
    var sig = robustSigma(dh.errors);
    var fc = [], bandHi = [], bandLo = [];
    for (var k = 0; k < h; k++) {
      var v1 = dh.forecast[k], v2 = th.forecast[k], v3 = logY[n - 1] + (k + 1) * drift;
      var m = med3(v1, v2, v3);
      var mean = (v1 + v2 + v3) / 3;
      var spread = Math.sqrt(((v1 - mean) * (v1 - mean) + (v2 - mean) * (v2 - mean) + (v3 - mean) * (v3 - mean)) / 2);
      var half = 1.645 * Math.sqrt(sig * sig * (k + 1) + spread * spread);
      fc.push(m); bandHi.push(m + half); bandLo.push(m - half);
    }
    return { forecast: fc, bandHi: bandHi, bandLo: bandLo, sigma: sig, params: dh.params, thetaAlpha: th.alpha };
  }

  /* OLS: y = a + b*t; возвращает a, b, R^2 */
  function ols(y) {
    var n = y.length, sx = 0, sy = 0, sxy = 0, sxx = 0;
    for (var i = 0; i < n; i++) { sx += i; sy += y[i]; sxy += i * y[i]; sxx += i * i; }
    var b = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    var a = (sy - b * sx) / n;
    var my = sy / n, ssRes = 0, ssTot = 0;
    for (i = 0; i < n; i++) {
      var f = a + b * i;
      ssRes += (y[i] - f) * (y[i] - f);
      ssTot += (y[i] - my) * (y[i] - my);
    }
    return { a: a, b: b, r2: ssTot > 0 ? 1 - ssRes / ssTot : 0 };
  }

  /* даты прогноза: будущие дни установки курса ЦБ РФ (вт–сб, без госпраздников) */
  function nextCbrDays(lastISO, count) {
    var d = new Date(lastISO + 'T12:00:00Z');
    var out = [];
    while (out.length < count) {
      d = new Date(d.getTime() + 864e5);
      if (isCbrRateDay(d)) out.push(isoDay(d));
    }
    return out;
  }

  /* ---------- кэш подневных курсов ЦБ ---------- */
  /* cbrd:{дата} → JSON-строка {КОД: руб за 1 ед.} (все 54 валюты дня) или 'none'.
     Зеркало в памяти хранит СЫРЫЕ строки: localStorage — синхронный, а полный JSON.parse
     ~1000 словарей по 54 валюты на слабом CPU — секунды. Нам нужны только 2 кода пары,
     поэтому вместо парсинга — быстрый поиск подстроки (нативный indexOf). */
  var dayMem = {};
  var dayMemMiss = {};
  function cbrDayRaw(d) {
    if (d in dayMem) return dayMem[d];
    if (dayMemMiss[d]) return null;
    var raw = null;
    try { raw = localStorage.getItem('cbrd:' + d); } catch (e) { raw = null; }
    if (raw == null) dayMemMiss[d] = 1; else dayMem[d] = raw;
    return raw;
  }
  function cbrDaySetRaw(d, raw) {
    dayMem[d] = raw;
    delete dayMemMiss[d];
    try { localStorage.setItem('cbrd:' + d, raw); } catch (e) { /* квота — останется в памяти */ }
  }
  /* курс одной валюты из подневного JSON без полного парсинга; RUB = 1 */
  function rateFromRaw(raw, code) {
    if (code === 'RUB') return 1;
    var key = '"' + code + '":';
    var i = raw.indexOf(key);
    if (i === -1) return null;
    var j = i + key.length, k = j;
    while (k < raw.length) {
      var c = raw.charCodeAt(k);
      if (c === 44 || c === 125) break; /* ',' или '}' */
      k++;
    }
    var v = parseFloat(raw.slice(j, k));
    return isNaN(v) ? null : v;
  }
  function purgeLegacyCache() {
    try {
      Object.keys(localStorage).forEach(function (k) {
        if (k.indexOf('cbr1:') === 0 || k.indexOf('cbr2:') === 0) localStorage.removeItem(k);
      });
    } catch (e) { /* noop */ }
  }

  /* Дни, когда ЦБ РФ курс не устанавливает: воскресенье, понедельник (пятничный курс
     действует сб–пн) и фиксированные госпраздники РФ. Используется только для дат
     прогноза (nextCbrDays); историю догружаем пробой всех календарных дней —
     архив сам является календарём. */
  var RU_HOLIDAYS = { '01-01': 1, '01-02': 1, '01-03': 1, '01-04': 1, '01-05': 1, '01-06': 1, '01-07': 1, '01-08': 1, '02-23': 1, '03-08': 1, '05-01': 1, '05-09': 1, '06-12': 1, '11-04': 1 };
  function isCbrRateDay(d) {
    var w = d.getUTCDay();
    /* суббота — день установки: файл ЦБ, датированный субботой, несёт пятничную
       установку (действует сб–пн); дублирующие вс/пн — пропускаем */
    if (w === 0 || w === 1) return false;
    return !RU_HOLIDAYS[isoDay(d).slice(5)];
  }

  /* ---------- локальные базы курсов ---------- */
  /* ЦБ РФ — fx-history.js (window.FX_HIST): {generated, from, to, lastDate,
     ids, names, cur:{КОД:{ISO: руб за 1 ед.}}}. Новые дни, догруженные с зеркала,
     дописываются в память и в localStorage-дельту ('fx:delta'); кнопка
     «Сохранить базу» сшивает базу с дельтой и перезаписывает fx-history.js.
     НБК — kzt-history.js (window.KZT_HIST): {generated, from, to, lastDate, codes,
     names, cur:{КОД:{ISO: тенге за 1 ед.}}}; у API НБК закрыт CORS, поэтому
     браузерной догрузки нет — базу обновляет только ежедневный GitHub Action. */
  function makeStore(num) {
    return {
      num: num,       // валюта-знаменатель источника ('RUB' | 'KZT'), её курс = 1
      cur: {},        // КОД -> {ISO: курс} — база + дельта, рабочая копия в памяти
      names: {},      // КОД -> название
      from: '', to: '', lastDate: '', generated: '',
      delta: {},      // КОД -> {ISO: курс} — только догруженное за сессии (для сохранения)
      dirtyDays: {}   // ISO -> 1 — даты, которых нет в файле базы
    };
  }
  var storeCbr = makeStore('RUB'), storeNbk = makeStore('KZT');
  /* DB — ссылка на активную базу; весь движок работает через неё,
     поэтому переключение источника = смена ссылки + перестроение UI */
  var DB = storeCbr;
  function dbInit() {
    var H = window.FX_HIST || {};
    storeCbr.cur = H.cur || {};
    storeCbr.names = { RUB: 'Российский рубль' };
    Object.keys(H.names || {}).forEach(function (cc) { storeCbr.names[cc] = H.names[cc]; });
    storeCbr.from = H.from || ''; storeCbr.to = H.to || '';
    storeCbr.lastDate = H.lastDate || ''; storeCbr.generated = H.generated || '';
    /* дельта из прошлых сессий (ещё не слита в файл) — только у ЦБ РФ */
    try {
      var d = JSON.parse(localStorage.getItem('fx:delta') || 'null');
      if (d && d.cur) {
        Object.keys(d.cur).forEach(function (cc) {
          if (!storeCbr.cur[cc]) storeCbr.cur[cc] = {};
          if (!storeCbr.delta[cc]) storeCbr.delta[cc] = {};
          Object.keys(d.cur[cc]).forEach(function (iso) {
            storeCbr.cur[cc][iso] = d.cur[cc][iso];
            storeCbr.delta[cc][iso] = d.cur[cc][iso];
            storeCbr.dirtyDays[iso] = 1;
            if (iso > storeCbr.lastDate) storeCbr.lastDate = iso;
          });
        });
      }
    } catch (e) { /* noop */ }
    /* база НБК (если файл рядом есть); в файле cur = {ДАТА:{КОД:курс}} —
       транспонируем в формат движка {КОД:{ДАТА:курс}} */
    var H2 = window.KZT_HIST || {};
    storeNbk.cur = {};
    if (H2.cur) Object.keys(H2.cur).forEach(function (iso) {
      var day = H2.cur[iso];
      Object.keys(day).forEach(function (cc) {
        if (!storeNbk.cur[cc]) storeNbk.cur[cc] = {};
        storeNbk.cur[cc][iso] = day[cc];
      });
    });
    storeNbk.names = { KZT: 'Казахстанский тенге' };
    Object.keys(H2.names || {}).forEach(function (cc) { storeNbk.names[cc] = H2.names[cc]; });
    storeNbk.from = H2.from || ''; storeNbk.to = H2.to || '';
    storeNbk.lastDate = H2.lastDate || ''; storeNbk.generated = H2.generated || '';
  }
  /* записать один день установки (dict: {КОД: руб за 1 ед.}) в память + дельту */
  function dbPut(iso, dict) {
    if (!dict) return;
    var inFile = window.FX_HIST && window.FX_HIST.cur;
    Object.keys(dict).forEach(function (cc) {
      var v = dict[cc];
      if (v == null || !isFinite(v)) return;
      if (!DB.cur[cc]) DB.cur[cc] = {};
      /* не затираем и не дублируем: если дата уже в файле базы с тем же
         значением — это не дельта */
      var already = inFile && window.FX_HIST.cur[cc] && window.FX_HIST.cur[cc][iso];
      DB.cur[cc][iso] = v;
      if (already == null || already !== v) {
        if (!DB.delta[cc]) DB.delta[cc] = {};
        DB.delta[cc][iso] = v;
        DB.dirtyDays[iso] = 1;
      }
    });
    if (iso > DB.lastDate) DB.lastDate = iso;
  }
  var deltaSaveTimer = null;
  function dbScheduleSave() {
    /* localStorage синхронный — сбрасываем дельту не чаще раза в 2 сек */
    if (deltaSaveTimer) return;
    deltaSaveTimer = setTimeout(function () {
      deltaSaveTimer = null;
      try { localStorage.setItem('fx:delta', JSON.stringify({ cur: DB.delta })); } catch (e) { /* квота */ }
      updateDbPanel();
    }, 2000);
  }
  /* ряд пары из базы с форвард-филлом (в пн/выходные действует последний курс) */
  function rowsFromDb(startISO, endISO) {
    var bMap = DB.cur[state.base] || {}, qMap = DB.cur[state.quote] || {};
    /* последнее известное значение ДО начала окна — иначе первые выходные пустые */
    var lastB = null, lastQ = null;
    var probe = new Date(startISO + 'T12:00:00Z');
    for (var back = 0; back < 10; back++) {
      probe = new Date(probe.getTime() - 864e5);
      var pb = isoDay(probe);
      if (lastB == null && bMap[pb] != null) lastB = bMap[pb];
      if (lastQ == null && qMap[pb] != null) lastQ = qMap[pb];
      if (lastB != null && lastQ != null) break;
    }
    var rows = [];
    var d = new Date(startISO + 'T12:00:00Z');
    var endD = new Date(endISO + 'T12:00:00Z');
    while (d <= endD) {
      var iso = isoDay(d);
      if (bMap[iso] != null) lastB = bMap[iso];
      if (qMap[iso] != null) lastQ = qMap[iso];
      var vb = state.base === DB.num ? 1 : lastB;
      var vq = state.quote === DB.num ? 1 : lastQ;
      if (vb != null && vq != null) rows.push({ d: iso, v: vb / vq });
      d = new Date(d.getTime() + 864e5);
    }
    return rows;
  }
  /* список дней установки ЦБ в (lastDate; endISO], которых нет в базе */
  function missingRateDays(endISO) {
    var out = [];
    if (!DB.lastDate) return out;
    var d = new Date(DB.lastDate + 'T12:00:00Z');
    var endD = new Date(endISO + 'T12:00:00Z');
    d = new Date(d.getTime() + 864e5);
    /* пробуем КАЖДЫЙ календарный день без календарного фильтра: архив ЦБ сам
       является календарём — 404 означает «установки не было» (выходные, праздники,
       воскресенья после рабочих суббот, будущие переносы выходных). Так база
       остаётся полной без хрупких захардкоженных правил */
    while (d <= endD) {
      out.push(isoDay(d));
      d = new Date(d.getTime() + 864e5);
    }
    return out;
  }

  /* Догрузка недостающих дней с зеркала: подневные JSON-файлы, 12 параллельных
     запросов (замеренный оптимум: зеркало режет скорость при ~16+ одновременных),
     кэш в localStorage, прогресс с процентами в статус-панели. Каждый удачный день
     целиком (все валюты) пишется в локальную базу — см. dbPut. */
  function loadMissingDays(days, mySeq) {
    var total = days.length, cachedN = 0;
    var failedDays = []; /* дни, не выдержившие 3 попыток — уйдут в резервный JSONP-канал */
    var idx = 0;
    var lastRep = -1e9;
    function report(force) {
      if (mySeq !== loadSeq) return; /* не перекрываем актуальный статус */
      var now = Date.now();
      if (!force && now - lastRep < 120) return; /* перерисовка DOM не чаще ~8 раз/сек */
      lastRep = now;
      var extra = cachedN ? ' · из кэша: ' + cachedN : '';
      showState('Догрузка новых курсов ЦБ РФ · ' + idx + ' / ' + total + ' дн.' + extra, true, total ? idx / total : 0);
    }
    report(true); /* сразу показываем 0 %, чтобы было видно, что процесс идёт */
    function worker() {
      return new Promise(function (resolve) {
        function step() {
          if (idx >= total || mySeq !== loadSeq) return resolve(); /* конец или устаревший запрос */
          /* пачка кэш-попаданий — синхронно, но с уступкой кадра между пачками:
             иначе вся обработка идёт одной цепочкой микрозадач и UI «замораживается» */
          var n = 0;
          while (idx < total && n < 90) {
            var raw = cbrDayRaw(days[idx]);
            if (raw == null) break;
            if (raw !== 'none') {
              /* день уже был загружен ранее (кэш), но в базу не попал — дописываем */
              var dictCached = null;
              try { dictCached = JSON.parse(raw); } catch (e) { dictCached = null; }
              if (dictCached) dbPut(days[idx], dictCached);
            }
            idx++; cachedN++; n++;
          }
          dbScheduleSave();
          report(false);
          if (n > 0) { yieldTask(step); return; }
          if (idx >= total || mySeq !== loadSeq) return resolve();
          /* сетевой день: claim (idx++) до fetch, чтобы воркеры не взяли один день дважды.
             До 3 попыток с нарастающей паузой; день после всех попыток не кэшируем —
             его подхватит резервный JSONP-канал в конце загрузки */
          var day = days[idx++];
          var p = day.split('-');
          var url = CBR + '/archive/' + p[0] + '/' + p[1] + '/' + p[2] + '/daily_json.js';
          (function tryFetch(attempt) {
            fetchJSON(url).then(function (data) {
              var dict = null;
              if (data && data.Valute) {
                dict = {};
                Object.keys(data.Valute).forEach(function (cc) {
                  var r = data.Valute[cc];
                  dict[cc] = r.Value / r.Nominal;
                });
              }
              var rawNew = dict == null ? 'none' : JSON.stringify(dict);
              cbrDaySetRaw(day, rawNew);
              if (dict) { dbPut(day, dict); dbScheduleSave(); }
              report(false);
              step();
            }).catch(function () {
              if (attempt < 3) {
                setTimeout(function () { tryFetch(attempt + 1); }, 800 * attempt);
              } else {
                failedDays.push(day);
                report(false);
                step();
              }
            });
          })(1);
        }
        step();
      });
    }
    var workers = [];
    for (var i = 0; i < 12; i++) workers.push(worker());
    return Promise.all(workers).then(function () {
      /* резервный проход: сбойные дни догружаем JSONP (script-тег вне юрисдикции CORS).
         Колбэк у зеркала общий — строго последовательно */
      if (!failedDays.length) return finish([]);
      var ji = 0;
      var still = [];
      function nextJsonp() {
        if (ji >= failedDays.length || mySeq !== loadSeq) return finish(still);
        var day = failedDays[ji++];
        var p = day.split('-');
        var url = CBR + '/archive/' + p[0] + '/' + p[1] + '/' + p[2] + '/daily_json.js';
        if (mySeq === loadSeq) {
          showState('Резервный канал: догрузка · ' + ji + ' / ' + failedDays.length + ' дн.', true, (total - failedDays.length + ji) / total);
        }
        return jsonpFetch(url).then(function (data) {
          var dict = null;
          if (data && data.Valute) {
            dict = {};
            Object.keys(data.Valute).forEach(function (cc) {
              var r = data.Valute[cc];
              dict[cc] = r.Value / r.Nominal;
            });
          }
          var rawNew = dict == null ? 'none' : JSON.stringify(dict);
          cbrDaySetRaw(day, rawNew);
          if (dict) { dbPut(day, dict); dbScheduleSave(); }
        }).catch(function () {
          still.push(day);
        }).then(nextJsonp);
      }
      return nextJsonp();
    });

    function finish(stillFailed) {
      /* честный отказ вместо «резинового» графика: если сеть отдала меньше 70% дней,
         форвард-филл превратил бы ряд в ступеньки — лучше явная ошибка с повтором */
      if (stillFailed.length > total * 0.3 && total > 3) {
        throw new Error('Зеркало курсов отдало только ' + (total - stillFailed.length) + ' из ' + total +
          ' дней (основной и резервный каналы). Проверьте соединение и повторите чуть позже.');
      }
      return;
    }
  }

  /* ---------- загрузка ряда + расчёт ---------- */
  var lastRows = null; /* последний загруженный ряд: пересчёт горизонта без обхода кэша */
  var pinDate = null;    /* ISO-дата пина (только сессия, в настройках не храним) */

  /* установка/снятие пина: дата приводится к ближайшему дню ряда ≤ выбранной;
     повторная установка на ту же дату снимает пин (тогл) */
  function snapPin(d) {
    if (!lastRows || !lastRows.length) return null;
    var best = null;
    for (var i = lastRows.length - 1; i >= 0; i--) {
      if (lastRows[i].d <= d) { best = lastRows[i].d; break; }
    }
    return best;
  }
  function setPin(d) {
    if (!d) { clearPin(); return; }
    var snap = snapPin(d);
    if (!snap) return; /* до начала окна — игнор */
    if (pinDate === snap) { clearPin(); return; } /* тогл */
    pinDate = snap;
    syncPinUI();
    if (lastRows) computeAndRender(lastRows);
  }
  function clearPin() {
    if (!pinDate) return;
    pinDate = null;
    syncPinUI();
    if (lastRows) computeAndRender(lastRows);
  }
  function syncPinUI() {
    var b = $('pinBadge'), inp = $('pinDate');
    if (!b || !inp) return;
    b.hidden = !pinDate;
    /* легенда: без даты — в строке с курсом, с датой — строкой ниже */
    var head = b.closest('.chart-head');
    if (head) head.classList.toggle('has-pin', !!pinDate);
    if (pinDate) inp.value = pinDate;
    /* min/max — всегда по актуальному окну: нативный календарь
       блокирует даты вне диапазона (серые, не выбираются) */
    if (lastRows && lastRows.length) {
      inp.min = lastRows[0].d;
      inp.max = lastRows[lastRows.length - 1].d;
    }
  }
  var lastFcCsv = [];  /* строки таблицы прогноза для CSV-выгрузки */
  var lastAvgCsv = []; /* строки таблицы средних для CSV-выгрузки */

  /* основной путь: локальная база (fx-history.js + дельта) — сеть не нужна вовсе.
     Сеть нужна только для догрузки дней, которых в базе ещё нет (обычно 0–3 дня). */
  function fetchRows(startISO, endISO, seq) {
    showState('Чтение локальной базы…', true, null);
    /* догрузка из браузера есть только у ЦБ РФ (зеркало с открытым CORS);
       у НБК CORS закрыт — база KZT обновляется только GitHub Action */
    var miss = (state.src === 'cbr') ? missingRateDays(endISO) : [];
    var after = miss.length ? loadMissingDays(miss, seq) : Promise.resolve();
    return after.then(function () {
      var rows = rowsFromDb(startISO, endISO);
      /* порог от длины окна: ~0.2 от календарных дней — отсев мусора,
         но короткие окна (1М и меньше) не проваливаются */
      var winDays = Math.max(1, Math.round((new Date(endISO) - new Date(startISO)) / 864e5));
      var minRows = Math.max(3, Math.floor(winDays * 0.2));
      if (rows.length < minRows) throw new Error('в локальной базе недостаточно данных за этот период');
      return rows;
    });
  }

  function loadSeries() {
    var seq = ++loadSeq;
    if (state.base === state.quote) { showError('Выберите две разные валюты.'); return; }
    setLed('', 'LOADING');

    var start, end;
    if (state.manual) {
      /* ручной диапазон: границы зажаты в пределы базы; прогноз строится,
         только если конец диапазона = последней дате базы (см. computeAndRender) */
      start = new Date(state.manual.from + 'T12:00:00Z');
      end = new Date(state.manual.to + 'T12:00:00Z');
      var dbFrom = new Date(DB.from + 'T12:00:00Z'), dbLast = new Date(DB.lastDate + 'T12:00:00Z');
      if (start < dbFrom) start = dbFrom;
      if (end > dbLast) end = dbLast;
      if (end < start) end = start;
    } else {
      end = new Date();
      /* T+1: вечером после установки ЦБ (~15:00 МСК) в базе уже есть завтрашняя
         дата — график достраиваем до неё (хвост рисуется пунктиром, метка T+1) */
      if (DB.lastDate && DB.lastDate > isoDay(end)) end = new Date(DB.lastDate + 'T12:00:00Z');
      start = new Date(end.getTime() - state.windowDays * 864e5);
      var fromD = new Date(DB.from + 'T12:00:00Z'); /* MAX: не раньше начала базы */
      if (start < fromD) start = fromD;
    }
    fetchRows(isoDay(start), isoDay(end), seq).then(function (rows) {
      if (seq !== loadSeq) return; /* устаревший ответ */
      lastRows = rows;
      computeAndRender(rows);
      setLed('on', 'LIVE');
    }).catch(function (err) {
      if (seq !== loadSeq) return;
      setLed('err', 'OFFLINE');
      showError('Не удалось загрузить котировки ЦБ РФ (' + err.message + '). Если дело в догрузке новых дней — проверьте соединение и повторите.');
    });
  }

  /* progress: 0..1 — определённый прогресс (бар + %%); null + loading — неопределённый (бегущий бар) */
  function showState(text, loading, progress) {
    var el = $('chartState');
    el.style.display = 'grid';
    var extra = '';
    if (progress != null) {
      var pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
      extra = '<div class="pbar"><div class="pbar-fill" style="width:' + pct + '%"></div></div>' +
        '<div class="ppct">' + pct + ' %</div>';
    } else if (loading) {
      extra = '<div class="pbar indet"><div class="pbar-fill"></div></div>';
    }
    el.innerHTML = '<div class="state-box"><div class="t' + (loading ? ' skel' : '') + '">' + text + '</div>' + extra + '</div>';
  }
  function showError(text) {
    var el = $('chartState');
    el.style.display = 'grid';
    el.innerHTML = '<div><div class="t">' + text + '</div>' +
      '<button class="retry" id="retryBtn">Повторить</button></div>';
    $('retryBtn').addEventListener('click', function () { boot(); });
  }
  function hideState() { $('chartState').style.display = 'none'; }

  /* ---------- расчёт и отрисовка ---------- */
  function computeAndRender(rows) {
    var dates = rows.map(function (r) { return r.d; });
    var values = rows.map(function (r) { return r.v; });
    var logY = values.map(Math.log);
    var n = values.length;
    var h = state.horizon;
    lastSeriesEnd = dates[n - 1]; /* для автообновления: следим за новой датой установки */

    /* пин-дата: просто маркер на графике + пересчёт КАРТОЧЕК показателей «на
       эту дату». Окно, модель, прогноз, средние и панель тренда пином НЕ
       затрагиваются (прогноз всегда от последней даты ряда) */
    var pinIdx = -1;
    if (pinDate) {
      if (pinDate < dates[0] || pinDate > dates[n - 1]) {
        pinDate = null; syncPinUI(); /* окно/пара сменились — пин устарел */
      } else {
        for (var pi = n - 1; pi >= 0; pi--) { if (dates[pi] <= pinDate) { pinIdx = pi; break; } }
        if (pinIdx < 1) { pinIdx = -1; pinDate = null; syncPinUI(); }
        else pinDate = dates[pinIdx]; /* приводим к фактическому дню ряда */
      }
    }

    /* прогноз строится, если ряд дотягивается до актуального края данных
       (максимум из «сегодня» и последней даты базы — покрывает T+1-вечер),
       с допуском 3 дня на выходные/праздники: диапазон «по пятницу» в воскресенье
       прогноз даёт, а чисто исторический — нет, там «Итоги периода» */
    var edgeDay = isoDay(new Date());
    if (DB.lastDate && DB.lastDate > edgeDay) edgeDay = DB.lastDate;
    var hasFc = (new Date(edgeDay + 'T12:00:00Z') - new Date(dates[n - 1] + 'T12:00:00Z')) <= 3 * 864e5;
    var ens = null, fcDates = [], fcVals = [], bandHi = [], bandLo = [];
    if (hasFc) {
      /* ансамблевый прогноз: медиана трёх моделей, полоса из робастной σ + разброса моделей */
      ens = ensembleForecast(logY, h);
      fcDates = nextCbrDays(dates[n - 1], h);
      fcVals = ens.forecast.map(Math.exp);
      bandHi = ens.bandHi.map(Math.exp);
      bandLo = ens.bandLo.map(Math.exp);
    }

    /* фактическая плотность точек ряда в году (ЦБ ставит курс вт–пт, без праздников) */
    var spanDays = Math.max((new Date(dates[n - 1] + 'T12:00:00Z') - new Date(dates[0] + 'T12:00:00Z')) / 864e5, 1);
    var ppy = (n - 1) / spanDays * 365.25;

    /* долгосрочный тренд (лог-линейная регрессия) */
    var reg = ols(logY);
    var driftDay = reg.b;
    var driftYear = Math.exp(driftDay * ppy) - 1;

    /* волатильность из дневных лог-доходностей */
    var rets = [];
    for (var i = 1; i < n; i++) rets.push(logY[i] - logY[i - 1]);
    var mr = rets.reduce(function (a, x) { return a + x; }, 0) / rets.length;
    var vol = Math.sqrt(rets.reduce(function (a, x) { return a + (x - mr) * (x - mr); }, 0) / Math.max(rets.length - 1, 1)) * Math.sqrt(ppy);

    /* скользящие средние MA20/50/200 (по дням установки). Считаем по ряду
       с запасом истории ДО левого края окна (420 календ. дней > 200 дней
       установки), иначе начало линии в окне было бы «непрогретым» */
    var maMap = null;
    if (MA_PERIODS.some(function (p) { return settings.ma[p]; })) {
      var extStart = new Date(new Date(dates[0] + 'T12:00:00Z').getTime() - 420 * 864e5);
      var extFromD = new Date(DB.from + 'T12:00:00Z');
      if (extStart < extFromD) extStart = extFromD;
      var extRows = rowsFromDb(isoDay(extStart), dates[n - 1]);
      var off = extRows.length - n; /* хвост extRows = текущее окно (тот же конец и календарь) */
      if (off >= 0) {
        /* префиксные суммы — SMA за O(1) на точку */
        var pre = [0];
        for (var ei = 0; ei < extRows.length; ei++) pre.push(pre[ei] + extRows[ei].v);
        maMap = {};
        MA_PERIODS.forEach(function (p) {
          if (!settings.ma[p]) return;
          var arr = new Array(n).fill(null);
          for (var wi = 0; wi < n; wi++) {
            var g = off + wi; /* индекс в extRows */
            if (g + 1 >= p) arr[wi] = (pre[g + 1] - pre[g + 1 - p]) / p;
          }
          maMap[p] = arr;
        });
      }
    }

    /* статистика */
    var last = values[n - 1];
    var d1 = n > 1 ? last / values[n - 2] - 1 : null;
    var d30 = n > 30 ? last / values[n - 31] - 1 : null;

    /* отклонение от MA50: та же календарная SMA, что линия MA50 на графике
       (последние 50 календарных дней ряда, ffill — как в renderChart) */
    var dev50 = null;
    var r50 = rowsFromDb(isoDay(new Date(new Date(dates[n - 1] + 'T12:00:00Z').getTime() - 90 * 864e5)), dates[n - 1]);
    if (r50.length >= 50) {
      var s50 = 0;
      for (var i50 = r50.length - 50; i50 < r50.length; i50++) s50 += r50[i50].v;
      dev50 = last / (s50 / 50) - 1;
    }

    /* режим пина: карточки показателей — «на дату пина»; всё остальное
       (график, прогноз, средние, тренд-панель) — по текущему окну как обычно */
    if (pinIdx >= 0) {
      var pVal = values[pinIdx];
      var pD1 = pinIdx > 0 ? pVal / values[pinIdx - 1] - 1 : null;
      var pD30 = pinIdx > 30 ? pVal / values[pinIdx - 31] - 1 : null;
      var pLog = logY.slice(0, pinIdx + 1);
      var pSpan = Math.max((new Date(dates[pinIdx] + 'T12:00:00Z') - new Date(dates[0] + 'T12:00:00Z')) / 864e5, 1);
      var pPpy = pinIdx / pSpan * 365.25;
      var pReg = ols(pLog);
      var pDrift = Math.exp(pReg.b * pPpy) - 1;
      var pVol = null;
      if (pinIdx >= 2) {
        var pr = [];
        for (var pri = 1; pri <= pinIdx; pri++) pr.push(pLog[pri] - pLog[pri - 1]);
        var pmr = pr.reduce(function (a, x) { return a + x; }, 0) / pr.length;
        pVol = Math.sqrt(pr.reduce(function (a, x) { return a + (x - pmr) * (x - pmr); }, 0) / Math.max(pr.length - 1, 1)) * Math.sqrt(pPpy);
      }
      var pDev50 = null;
      var pr50 = rowsFromDb(isoDay(new Date(new Date(pinDate + 'T12:00:00Z').getTime() - 90 * 864e5)), pinDate);
      if (pr50.length >= 50) {
        var ps50 = 0;
        for (var pi50 = pr50.length - 50; pi50 < pr50.length; pi50++) ps50 += pr50[pi50].v;
        pDev50 = pVal / (ps50 / 50) - 1;
      }
      renderStats(pVal, pD1, pD30, pVol, pDrift, pinDate, pDev50);
      renderHead(pVal, pD1, true); /* шапка пары — тоже «на дату», сиреневым */
    } else {
      renderStats(last, d1, d30, vol, driftYear, dates[n - 1], dev50);
      renderHead(last, d1, false);
    }
    renderPeriod(dates, fcDates, n);
    renderChart(dates, values, fcDates, fcVals, bandHi, bandLo, reg, n, maMap, pinIdx);
    renderSpread(dates[0], dates[n - 1]);
    /* панель справа: прогноз либо «Итоги периода» (ручной исторический диапазон) */
    var fcPanel = $('fcPanel'), rangePanel = $('rangePanel');
    if (fcPanel && rangePanel) {
      fcPanel.hidden = !hasFc;
      rangePanel.hidden = hasFc;
    }
    var legendEl = document.querySelector('.legend');
    if (legendEl) legendEl.classList.toggle('no-fc', !hasFc);
    if (hasFc) {
      renderForecastTable(fcDates, fcVals, bandLo, bandHi, last);
      renderModelParams(ens);
    } else {
      renderRangeSummary(dates, values, vol, driftYear, reg);
      var mp = $('modelParams');
      if (mp) mp.textContent = 'Прогноз отключён — ручной диапазон без текущей даты';
    }
    renderTrend(driftYear, reg.r2, vol, fcVals, values, dates);
    renderAvg();
    syncPinUI(); /* границы min/max поля даты и значение — по актуальному окну */
    hideState();
  }

  /* подобранные параметры модели — строкой в панель «Модель» */
  function renderModelParams(ens) {
    var el = $('modelParams');
    if (!el) return;
    var p = ens.params;
    var src = settings.modelMode === 'manual' ? 'Задано вручную' : 'Подобрано по истории';
    el.textContent = src + ': Holt α=' + p.alpha + ', β=' + p.beta + ', φ=' + p.phi +
      ' · Theta α=' + ens.thetaAlpha.toFixed(1) +
      ' · σ ошибок ' + (ens.sigma * 100).toFixed(2).replace('.', ',') + ' %/день';
  }

  function clsOf(x) { return x > 0 ? 'up' : x < 0 ? 'dn' : 'flat'; }

  function renderStats(last, d1, d30, vol, driftYear, lastDate, dev50) {
    var k = $('stLastK');
    if (k) {
      if (lastDate > isoDay(new Date())) {
        /* T+1: курс уже установлен ЦБ, но вступит в силу завтра — помечаем;
           подпись и бейдж — одной flex-строкой, значение не съезжает вниз */
        k.classList.add('t1');
        k.innerHTML = '<span>Курс на ' + fmtDateRU(lastDate) + '</span><span class="t1-badge" tabindex="0">T+1' +
          '<span class="info-tip" role="tooltip">Установлено ЦБ сегодня (~15:00 МСК), действует с ' +
          fmtDateRU(lastDate) + ' до следующей установки.</span></span>';
      } else {
        k.classList.remove('t1');
        k.textContent = 'Курс на ' + fmtDateRU(lastDate);
      }
    }
    $('stLast').textContent = fmt(last);
    $('stLast').className = 'v';
    var e1 = $('stD1'); e1.textContent = fmtPct(d1); e1.className = 'v ' + clsOf(d1);
    var e30 = $('stD30'); e30.textContent = fmtPct(d30); e30.className = 'v ' + clsOf(d30);
    $('stVol').textContent = (vol == null || !isFinite(vol)) ? '—' : (vol * 100).toFixed(1).replace('.', ',') + ' %';
    var tr = $('stTrend'); tr.textContent = fmtPct(driftYear, 1); tr.className = 'v ' + clsOf(driftYear);
    /* отклонение от MA50 (считается в computeAndRender — там есть ряд) */
    var stM = $('stMA50');
    if (stM) {
      if (dev50 == null) { stM.textContent = '—'; stM.className = 'v flat'; }
      else { stM.textContent = fmtPct(dev50, 1); stM.className = 'v ' + clsOf(dev50); }
    }
  }

  function renderHead(last, d1, pinMode) {
    $('pairName').textContent = state.base + '/' + state.quote;
    var r = $('pairRate');
    r.textContent = fmt(last);
    r.className = pinMode ? 'rate pin' : 'rate';
    var c = $('pairChg');
    c.textContent = fmtPct(d1) + ' за день';
    c.className = pinMode ? 'chg pin' : 'chg ' + clsOf(d1);
  }

  /* периоды анализа — под головой графика, чтобы окно было видно всегда;
     в ручном режиме диапазон подсвечен янтарным, слово «История» заменено на «Период» */
  function renderPeriod(dates, fcDates, n) {
    var el = $('chartPeriod');
    if (!el) return;
    var lbl = state.manual ? 'Период' : 'История';
    var bOpen = state.manual ? '<b class="rng">' : '<b>';
    el.innerHTML =
      lbl + ': ' + bOpen + fmtDateRU(dates[0]) + ' — ' + fmtDateRU(dates[n - 1]) + '</b> · ' + n + ' точек' +
      (fcDates.length ?
        '<span class="sep">·</span>Прогноз: <b>' + fmtDateRU(fcDates[0]) + ' — ' + fmtDateRU(fcDates[fcDates.length - 1]) + '</b> · ' + fcDates.length + ' дн.' : '');
  }

  /* «Итоги периода» — правая панель в ручном историческом диапазоне (без прогноза) */
  function renderRangeSummary(dates, values, vol, driftYear, reg) {
    var el = $('rangeRows');
    if (!el) return;
    var n = values.length;
    var first = values[0], last = values[n - 1];
    var minV = Infinity, maxV = -Infinity, minD = '', maxD = '';
    for (var i = 0; i < n; i++) {
      if (values[i] < minV) { minV = values[i]; minD = dates[i]; }
      if (values[i] > maxV) { maxV = values[i]; maxD = dates[i]; }
    }
    var total = last / first - 1;
    el.innerHTML =
      trow('Изм. за период', fmtPct(total) + ' · ' + fmt(first) + ' → ' + fmt(last), clsOf(total)) +
      trow('Минимум', fmt(minV) + ' · ' + fmtDateRU(minD), '') +
      trow('Максимум', fmt(maxV) + ' · ' + fmtDateRU(maxD), '') +
      trow('Дрейф, годовых', fmtPct(driftYear, 1), clsOf(driftYear)) +
      trow('Сила тренда (R²)', (reg.r2 * 100).toFixed(0) + ' %', '') +
      trow('Волатильность, год.', (vol == null || !isFinite(vol)) ? '—' : (vol * 100).toFixed(1).replace('.', ',') + ' %', '') +
      '<p class="note" style="margin-top:10px">Прогноз не строится: диапазон не включает текущую дату — модели нужен актуальный конец ряда.</p>';
  }

  /* ---------- график ---------- */
  /* прогноз только на дни установки (вт–сб); для отображения добавляем вс/пн
     плоскими дублями субботы — снимает вопрос «а что в воскресенье» */
  /* отключаемые скользящие средние: периоды в днях установки, цвета — палитра терминала */
  var MA_PERIODS = [20, 50, 200];
  var MA_COLORS = { 20: '#34d399', 50: '#fbbf24', 200: '#f87171' }; /* мята/янтарь/красный */

  function expandFcWeekend(fcD, vals) {
    var D = [], V = [];
    for (var i = 0; i < fcD.length; i++) {
      D.push(fcD[i]); V.push(vals[i]);
      var d0 = new Date(fcD[i] + 'T12:00:00Z');
      if (d0.getUTCDay() === 6) {
        D.push(isoDay(new Date(d0.getTime() + 864e5))); V.push(vals[i]);      /* вс */
        D.push(isoDay(new Date(d0.getTime() + 2 * 864e5))); V.push(vals[i]);  /* пн */
      }
    }
    return { d: D, v: V };
  }

  function renderChart(dates, values, fcDates, fcVals, bandHi, bandLo, reg, n, maMap, pinIdx) {
    var todayISO = isoDay(new Date());
    /* pinIdx — индекс пина в ПОЛНЫХ массивах окна (-1 = режим обычный);
       в режиме пина график показывает всё окно, прогноз наложен на факт */
    var pinMode = (typeof pinIdx === 'number' && pinIdx >= 0);
    var pinSnap = pinMode ? dates[pinIdx] : null;
    /* прореживание истории для отрисовки: на слабом CPU тысяча точек × 5 рядов — секунды;
       даты/значения/тренд/MA режем одним шагом, прогноз не трогаем. Точки T+1-хвоста
       (даты позже сегодняшней), точку перед хвостом и точку пина всегда сохраняем */
    var s = Math.max(1, Math.ceil(n / 420));
    var hDates = [], hVals = [], trendHist = [];
    var hMa = { 20: [], 50: [], 200: [] };
    for (var i = 0; i < n; i++) {
      var tv = Math.exp(reg.a + reg.b * i);
      var keep = (i % s === 0) || i === n - 1 || i === pinIdx ||
        dates[i] >= todayISO ||
        (i + 1 < n && dates[i] < todayISO && dates[i + 1] >= todayISO);
      if (keep) {
        hDates.push(dates[i]); hVals.push(values[i]); trendHist.push(tv);
        MA_PERIODS.forEach(function (p) { hMa[p].push(maMap && maMap[p] ? maMap[p][i] : null); });
      }
    }
    var m = hVals.length;
    /* вс/пн-дубли субботы в прогнозе (отображение; модель и горизонт не меняются) */
    var eV = expandFcWeekend(fcDates, fcVals);
    var eH = expandFcWeekend(fcDates, bandHi);
    var eL = expandFcWeekend(fcDates, bandLo);
    var fcD = eV.d, fcN = eV.d.length;
    /* пин — только вертикальный маркер поверх обычного графика: состав
       датасетов (история/прогноз/полоса/тренд) от пина не зависит */
    var labels = hDates.concat(fcD);
    mainChartLabels = labels.slice(); /* спред использует тот же диапазон, включая прогноз */
    var histData = hVals.concat(new Array(fcN).fill(null));
    /* прогноз начинаем от последней исторической точки, чтобы линия была непрерывной */
    var fcData = new Array(m - 1).fill(null).concat([hVals[m - 1]]).concat(eV.v);
    var hiData = new Array(m - 1).fill(null).concat([hVals[m - 1]]).concat(eH.v);
    var loData = new Array(m - 1).fill(null).concat([hVals[m - 1]]).concat(eL.v);
    var trendAll = trendHist.slice();
    for (var k = 1; k <= fcN; k++) trendAll.push(Math.exp(reg.a + reg.b * (n - 1 + k)));

    /* включённые MA — только на истории (на прогноз не продлеваем);
       рисуем под линией истории (датасеты раньше — ниже) */
    var maDs = [];
    MA_PERIODS.forEach(function (p) {
      if (!maMap || !maMap[p]) return;
      maDs.push({ label: 'MA' + p, data: hMa[p].concat(new Array(fcN).fill(null)),
        borderColor: MA_COLORS[p], borderWidth: 1.2, pointRadius: 0, pointHitRadius: 0,
        pointHoverRadius: 0, tension: 0, fill: false });
    });

    /* вертикальная линия выбранной даты с точкой на значении и подписью даты */
    var pinLinePlugin = {
      id: 'pinLine',
      afterDatasetsDraw: function (c) {
        if (!pinMode) return;
        var xi = c.data.labels.indexOf(pinSnap);
        if (xi < 0) return;
        var x = c.scales.x.getPixelForValue(xi);
        var area = c.chartArea, ctx = c.ctx;
        ctx.save();
        ctx.strokeStyle = '#c4b5fd';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(x, area.top); ctx.lineTo(x, area.bottom); ctx.stroke();
        ctx.setLineDash([]);
        /* точка на значении курса в этот день */
        if (values[pinIdx] != null) {
          var y = c.scales.y.getPixelForValue(values[pinIdx]);
          if (y >= area.top - 8 && y <= area.bottom + 8) {
            ctx.beginPath(); ctx.arc(x, y, 6.5, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(196,181,253,.45)'; ctx.lineWidth = 1.5; ctx.stroke();
            ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2);
            ctx.fillStyle = '#c4b5fd';
            ctx.shadowColor = 'rgba(196,181,253,.8)'; ctx.shadowBlur = 8;
            ctx.fill(); ctx.shadowBlur = 0;
          }
        }
        ctx.fillStyle = '#c4b5fd';
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        ctx.fillText(fmtDateRU(pinSnap), Math.min(x + 5, area.right - 62), area.top + 11);
        ctx.restore();
      }
    };

    var cfg = {
      type: 'line',
      data: {
        labels: labels,
        datasets: [
          { label: '90% верх', data: hiData, borderWidth: 0, pointRadius: 0, fill: false, tension: 0, spanGaps: true },
          { label: '90% интервал', data: loData, borderWidth: 0, pointRadius: 0, fill: '-1', backgroundColor: 'rgba(251,191,36,.13)', tension: 0, spanGaps: true },
          { label: 'История', data: histData, borderColor: '#22d3ee', borderWidth: 1.6, pointHitRadius: 8, tension: 0.15,
            /* хвост T+1 (дата позже сегодняшней) — пунктиром, точка — янтарная */
            segment: {
              borderDash: function (ctx) {
                return (ctx.p1DataIndex < m && labels[ctx.p1DataIndex] > todayISO) ? [5, 4] : undefined;
              }
            },
            pointRadius: function (ctx) {
              return (ctx.dataIndex < m && labels[ctx.dataIndex] > todayISO) ? 3.5 : 0;
            },
            /* янтарь — только у T+1-точки; обычные и ховер-точки остаются неоновыми */
            pointBackgroundColor: function (ctx) {
              return (ctx.dataIndex < m && labels[ctx.dataIndex] > todayISO) ? '#fbbf24' : '#22d3ee';
            },
            pointBorderColor: function (ctx) {
              return (ctx.dataIndex < m && labels[ctx.dataIndex] > todayISO) ? '#fbbf24' : '#22d3ee';
            },
            pointHoverBackgroundColor: function (ctx) {
              return (ctx.dataIndex < m && labels[ctx.dataIndex] > todayISO) ? '#fbbf24' : '#22d3ee';
            },
            pointHoverBorderColor: function (ctx) {
              return (ctx.dataIndex < m && labels[ctx.dataIndex] > todayISO) ? '#fbbf24' : '#22d3ee';
            } },
          { label: 'Прогноз', data: fcData, borderColor: '#fbbf24', borderWidth: 1.8, borderDash: [6, 4], pointRadius: 0, pointHitRadius: 8, tension: 0.15, spanGaps: true },
          { label: 'Тренд', data: trendAll, borderColor: 'rgba(139,155,180,.75)', borderWidth: 1.2, borderDash: [2, 4], pointRadius: 0, tension: 0 }
        ]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        layout: { padding: { left: 18 } },
        animation: false, /* анимация тысячи точек на слабом CPU — главный источник фризов */
        interaction: { mode: 'index', intersect: false },
        /* клик по графику — пин-дата на ближайший день ряда (повторный клик
           на ту же дату снимает пин) */
        onClick: function (evt, elements, ch) {
          var pts = ch.getElementsAtEventForMode(evt, 'index', { intersect: false }, true);
          if (!pts.length) return;
          var lab = ch.data.labels[pts[0].index];
          /* setPin перестраивает график (destroy+new Chart) — нельзя внутри
             собственной диспетчеризации события Chart.js, откладываем в тик */
          if (typeof lab === 'string') setTimeout(function () { setPin(lab); }, 0);
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            position: 'average', xAlign: 'right', yAlign: 'center', caretPadding: 10, caretSize: 5,
            backgroundColor: '#0c1220', borderColor: '#243356', borderWidth: 1, borderRadius: 4,
            titleColor: '#8b9bb4', bodyColor: '#d7e1ef',
            titleFont: { family: "'JetBrains Mono', monospace", size: 11 },
            bodyFont: { family: "'JetBrains Mono', monospace", size: 12 },
            padding: 10, displayColors: false,
            filter: function (item) { return item.dataset.label !== '90% верх' && item.parsed.y != null; },
            callbacks: {
              title: function (items) {
                if (!items.length) return '';
                /* дата истории позже сегодняшней — установка T+1, помечаем в тултипе
                   (прогнозные даты не трогаем: там суффикс бы путал) */
                var t1 = items[0].dataIndex < m && items[0].label > todayISO;
                return fmtDateRU(items[0].label) + (t1 ? ' · T+1' : '');
              },
              label: function (item) { return item.dataset.label + ': ' + fmt(item.parsed.y); }
            }
          }
        },
        scales: {
          x: {
            grid: { color: 'rgba(26,37,64,.6)' },
            ticks: {
              color: '#5b6b84', maxTicksLimit: (typeof window !== 'undefined' && window.innerWidth < 640) ? 4 : 10, maxRotation: 0,
              font: { family: "'JetBrains Mono', monospace", size: 10 },
              callback: function (val, idx) {
                var l = this.getLabelForValue(val);
                if (typeof l !== 'string') return l;
                /* на длинных окнах (>~13 мес) месяцы без года повторяются и ось
                   читается как один год — добавляем год: «11.2021» */
                var labs = this.chart.data.labels;
                var span = labs.length > 1 ?
                  (new Date(labs[labs.length - 1]) - new Date(labs[0])) / 864e5 : 0;
                return span > 400 ? fmtDateRU(l).slice(3) : fmtDateRU(l).slice(0, 5);
              }
            }
          },
          y: {
            position: 'right',
            afterFit: function (scale) { scale.width = 68; }, /* совпадает с панелью спреда — общие координаты пина */
            grid: { color: 'rgba(26,37,64,.6)' },
            ticks: {
              color: '#5b6b84',
              font: { family: "'JetBrains Mono', monospace", size: 10 },
              callback: function (v) { return fmt(v); }
            }
          }
        }
      }
    };

    /* MA под историей, но над полосой 90 % */
    cfg.data.datasets.splice.apply(cfg.data.datasets, [2, 0].concat(maDs));
    cfg.plugins = [pinLinePlugin];

    if (chart) { chart.destroy(); }
    chart = new Chart($('fxChart').getContext('2d'), cfg);
  }

  /* ---------- спред официальных фиксингов ЦБ РФ ↔ НБ РК ----------
     Ракурс задаётся активным источником. Используются только точные общие даты:
     никакого ffill и подтягивания ближайшего дня. Для кросс-пары обе валюты
     переводятся в нумерарий активного источника, затем сравниваются отношения. */
  function renderSpread(startISO, endISO) {
    var panel = $('spreadPanel');
    if (!panel) return;
    panel.hidden = !spreadOn;
    if (!spreadOn) return;

    var active = state.src === 'cbr' ? storeCbr : storeNbk;
    var other = state.src === 'cbr' ? storeNbk : storeCbr;
    var activeName = state.src === 'cbr' ? 'ЦБ РФ' : 'НБ РК';
    var otherName = state.src === 'cbr' ? 'НБ РК' : 'ЦБ РФ';
    function exact(store, code, iso) {
      if (code === store.num) return 1;
      var map = store.cur[code];
      return map && map[iso] != null ? map[iso] : null;
    }
    var points = [], allDates = [], pointByDate = {};
    var d = new Date(startISO + 'T12:00:00Z'), end = new Date(endISO + 'T12:00:00Z');
    while (d <= end) {
      var iso = isoDay(d);
      allDates.push(iso);
      var aB = exact(active, state.base, iso), aQ = exact(active, state.quote, iso);
      var oB = exact(other, state.base, iso), oQ = exact(other, state.quote, iso);
      var bridge = exact(active, other.num, iso);
      if (aB != null && aQ != null && oB != null && oQ != null && bridge != null) {
        var direct = aB / aQ;
        var implied = (oB * bridge) / (oQ * bridge);
        if (direct > 0 && implied > 0) {
          var point = { d: iso, direct: direct, implied: implied, delta: direct - implied, spread: (direct - implied) / direct * 100 };
          points.push(point); pointByDate[iso] = point;
        }
      }
      d = new Date(d.getTime() + 864e5);
    }

    var isDelta = spreadUnit === 'delta';
    $('spreadTitle').textContent = 'Спред: ' + activeName + ' − эквивалент через ' + otherName;
    $('spreadSub').textContent = isDelta
      ? 'Прямой курс − эквивалент · ' + state.quote + ' за 1 ' + state.base
      : 'Положительный: прямой курс ' + activeName + ' выше · % от курса ' + activeName;
    function deltaText(v) { return (v > 0 ? '+' : '') + fmt(v) + ' ' + state.quote; }
    var last = points[points.length - 1];
    var pinned = pinDate ? (pointByDate[pinDate] || null) : null;
    var shown = pinDate ? pinned : last;
    $('spreadLatest').textContent = shown
      ? (isDelta ? deltaText(shown.delta) : (shown.spread > 0 ? '+' : '') + shown.spread.toFixed(2).replace('.', ',') + ' %')
      : '—';
    var shownValue = shown ? (isDelta ? shown.delta : shown.spread) : 0;
    $('spreadLatest').className = pinDate ? 'pin' : (shownValue > 0 ? 'pos' : shownValue < 0 ? 'neg' : '');
    $('spreadDate').textContent = pinDate
      ? fmtDateShort(pinDate) + (pinned ? '' : ' · нет общей даты')
      : (last ? fmtDateShort(last.d) : 'нет данных');
    $('spreadDate').className = pinDate ? 'pin' : '';
    $('spreadCoverage').textContent = points.length
      ? points.length + ' совпадающих дат · ' + fmtDateShort(points[0].d) + ' — ' + fmtDateShort(last.d)
      : 'Нет общих дат установки';

    var spreadFillPlugin = {
      id: 'spreadFill',
      beforeDatasetsDraw: function (c) {
        var area = c.chartArea, ctx = c.ctx;
        var pts = c.getDatasetMeta(0).data, vals = c.data.datasets[0].data;
        var zeroY = c.scales.y.getPixelForValue(0);
        if (!pts || pts.length < 2) return;
        function polygon(vertices, color) {
          ctx.beginPath(); ctx.moveTo(vertices[0][0], vertices[0][1]);
          for (var j = 1; j < vertices.length; j++) ctx.lineTo(vertices[j][0], vertices[j][1]);
          ctx.closePath(); ctx.fillStyle = color; ctx.fill();
        }
        ctx.save(); ctx.beginPath(); ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top); ctx.clip();
        for (var i = 0; i < pts.length - 1; i++) {
          if (!pts[i] || !pts[i + 1]) continue;
          var p0 = pts[i], p1 = pts[i + 1], v0 = vals[i].y, v1 = vals[i + 1].y;
          if (v0 >= 0 && v1 >= 0) {
            polygon([[p0.x, p0.y], [p1.x, p1.y], [p1.x, zeroY], [p0.x, zeroY]], 'rgba(52,211,153,.13)');
          } else if (v0 <= 0 && v1 <= 0) {
            polygon([[p0.x, p0.y], [p1.x, p1.y], [p1.x, zeroY], [p0.x, zeroY]], 'rgba(248,113,113,.13)');
          } else {
            var t = (0 - v0) / (v1 - v0), xi = p0.x + (p1.x - p0.x) * t;
            if (v0 > 0) {
              polygon([[p0.x, p0.y], [xi, zeroY], [p0.x, zeroY]], 'rgba(52,211,153,.13)');
              polygon([[xi, zeroY], [p1.x, p1.y], [p1.x, zeroY]], 'rgba(248,113,113,.13)');
            } else {
              polygon([[p0.x, p0.y], [xi, zeroY], [p0.x, zeroY]], 'rgba(248,113,113,.13)');
              polygon([[xi, zeroY], [p1.x, p1.y], [p1.x, zeroY]], 'rgba(52,211,153,.13)');
            }
          }
        }
        ctx.strokeStyle = 'rgba(139,155,180,.52)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(area.left, zeroY); ctx.lineTo(area.right, zeroY); ctx.stroke();
        ctx.restore();
      },
      afterDatasetsDraw: function (c) {
        if (!pinDate) return;
        var xi = c.data.labels.indexOf(pinDate);
        if (xi < 0) return;
        var x = c.scales.x.getPixelForValue(xi), area = c.chartArea, ctx = c.ctx;
        ctx.save(); ctx.strokeStyle = '#c4b5fd'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(x, area.top); ctx.lineTo(x, area.bottom); ctx.stroke(); ctx.setLineDash([]);
        var p = pointByDate[pinDate];
        if (p) {
          var y = c.scales.y.getPixelForValue(isDelta ? p.delta : p.spread);
          ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fillStyle = '#c4b5fd'; ctx.fill();
        }
        ctx.restore();
      }
    };
    if (spreadChart) spreadChart.destroy();
    var mainLabelSet = Object.create(null);
    mainChartLabels.forEach(function (iso) { mainLabelSet[iso] = true; });
    var plotPoints = points.filter(function (p) { return !mainChartLabels.length || mainLabelSet[p.d]; });
    spreadChart = new Chart($('spreadChart').getContext('2d'), {
      type: 'line',
      data: {
        labels: mainChartLabels.length ? mainChartLabels : allDates,
        datasets: [{
          label: isDelta ? 'Δ' : 'Спред',
          data: plotPoints.map(function (p) { return { x: p.d, y: isDelta ? p.delta : p.spread }; }),
          borderColor: '#22d3ee', borderWidth: 1.4, pointRadius: 0, pointHitRadius: 8,
          pointHoverRadius: 3, pointHoverBackgroundColor: '#22d3ee',
          tension: .12, fill: false, spanGaps: false
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        layout: { padding: { left: 18 } },
        onClick: function (evt, elements, ch) {
          var pts = ch.getElementsAtEventForMode(evt, 'index', { intersect: false }, true);
          if (!pts.length) return;
          var hit = pts[0];
          var raw = ch.data.datasets[hit.datasetIndex].data[hit.index];
          var lab = raw && raw.x;
          if (pointByDate[lab]) setTimeout(function () { setPin(lab); }, 0);
        },
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            position: 'average', xAlign: 'right', yAlign: 'center', caretPadding: 10, caretSize: 5,
            backgroundColor: '#0c1220', borderColor: '#243356', borderWidth: 1, borderRadius: 4,
            titleColor: '#8b9bb4', bodyColor: '#d7e1ef', displayColors: false, padding: 10,
            titleFont: { family: "'JetBrains Mono', monospace", size: 10 },
            bodyFont: { family: "'JetBrains Mono', monospace", size: 11 },
            callbacks: {
              title: function (items) { return items.length ? fmtDateRU(items[0].label) : ''; },
              label: function (item) {
                var p = pointByDate[item.label];
                if (!p) return [];
                return ['Спред: ' + (p.spread > 0 ? '+' : '') + p.spread.toFixed(2).replace('.', ',') + ' %',
                  'Δ: ' + deltaText(p.delta), activeName + ': ' + fmt(p.direct), 'Через ' + otherName + ': ' + fmt(p.implied)];
              }
            }
          }
        },
        scales: {
          x: { display: false, grid: { display: false } },
          y: {
            position: 'right',
            afterFit: function (scale) { scale.width = 68; },
            grid: { color: function (ctx) { return ctx.tick.value === 0 ? 'rgba(139,155,180,.48)' : 'rgba(26,37,64,.6)'; } },
            ticks: {
              color: '#5b6b84', maxTicksLimit: 3,
              font: { family: "'JetBrains Mono', monospace", size: 9 },
              callback: function (v) { return isDelta ? fmt(v) : (v > 0 ? '+' : '') + Number(v).toFixed(1).replace('.', ',') + ' %'; }
            }
          }
        }
      },
      plugins: [spreadFillPlugin]
    });
  }

  /* ---------- таблица прогноза: база + границы полосы 90 % на каждый день ---------- */
  function renderForecastTable(fcDates, fcVals, bandLo, bandHi, last) {
    /* все дни прогноза (до 60) — скролл в панели; иначе при смене горизонта
       первые 15 строк одинаковы и кажется, что таблица не реагирует */
    var html = '';
    var prev = last;
    var WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
    lastFcCsv = [];
    for (var i = 0; i < fcDates.length; i++) {
      var d = fcVals[i] / prev - 1;
      html += '<tr><td class="d">' + fmtDateRU(fcDates[i]) + '</td>' +
        '<td class="bnd">' + fmt(bandLo[i]) + '</td><td>' + fmt(fcVals[i]) + '</td>' +
        '<td class="bnd">' + fmt(bandHi[i]) + '</td>' +
        '<td class="' + clsOf(d) + '">' + fmtPct(d, 2) + '</td></tr>';
      lastFcCsv.push([fmtDateRU(fcDates[i]), fmt(bandLo[i]), fmt(fcVals[i]), fmt(bandHi[i]), fmtPct(d, 2)]);
      /* вс/пн после прогнозной субботы — дубли субботы приглушённым цветом:
         курс ЦБ в эти дни не переставляется, действует субботняя установка */
      var w = new Date(fcDates[i] + 'T12:00:00Z').getUTCDay();
      if (w === 6) {
        for (var k = 1; k <= 2; k++) {
          var dd = isoDay(new Date(new Date(fcDates[i] + 'T12:00:00Z').getTime() + k * 864e5));
          var dlab = fmtDateRU(dd) + ' (' + WD[(6 + k) % 7] + ')';
          html += '<tr class="fc-dup"><td class="d">' + dlab + '</td>' +
            '<td class="bnd">' + fmt(bandLo[i]) + '</td><td>' + fmt(fcVals[i]) + '</td>' +
            '<td class="bnd">' + fmt(bandHi[i]) + '</td>' +
            '<td class="flat">0,00 %</td></tr>';
          lastFcCsv.push([dlab, fmt(bandLo[i]), fmt(fcVals[i]), fmt(bandHi[i]), '0,00 %']);
        }
      }
      prev = fcVals[i];
    }
    $('fcBody').innerHTML = html;
    var lastFc = fcDates.length - 1;
    $('fcCount').textContent = fmtDateShort(fcDates[0]) + ' — ' + fmtDateShort(fcDates[lastFc]) +
      ' (' + fcDates.length + ' дн.) · на ' + fmtDateShort(fcDates[lastFc]) + ': ' +
      fmt(bandLo[lastFc]) + ' – ' + fmt(bandHi[lastFc]);
  }


  /* ---------- средние курсы за период (мес/кв/год) ---------- */
  var avgMode = 'm';
  function fmtMonthLab(y, m) {
    var MN = ['Янв','Фев','Мар','Апр','Май','Июн','Июл','Авг','Сен','Окт','Ноя','Дек'];
    return MN[m] + ' ' + y;
  }
  function renderAvg() {
    var body = $('avgBody');
    if (!body) return;
    if (!lastRows || !lastRows.length) { body.innerHTML = '<tr><td colspan="3" class="d">—</td></tr>'; lastAvgCsv = []; return; }
    var bMap = DB.cur[state.base] || {}, qMap = DB.cur[state.quote] || {};
    function isSetDay(iso) { /* день фактической установки обоих курсов (не ffill) */
      return (state.base === DB.num || bMap[iso] != null) && (state.quote === DB.num || qMap[iso] != null);
    }
    function pkey(iso) {
      var y = +iso.slice(0, 4), m = +iso.slice(5, 7) - 1;
      if (avgMode === 'm') return { id: y * 12 + m, lab: fmtMonthLab(y, m), sort: y * 12 + m, pEnd: isoDay(new Date(Date.UTC(y, m + 1, 0, 12))) };
      if (avgMode === 'q') { var q = Math.floor(m / 3) + 1; return { id: y * 4 + q, lab: q + ' кв. ' + y, sort: y * 4 + q, pEnd: isoDay(new Date(Date.UTC(y, q * 3, 0, 12))) }; }
      return { id: y, lab: String(y), sort: y, pEnd: y + '-12-31' };
    }
    var groups = {}, order = [];
    var totC = 0, nC = 0;
    var totSD = [], totSV = []; /* дни установки всего окна — для итоговой волатильности */
    var winLast = lastRows[lastRows.length - 1].d;
    lastRows.forEach(function (r) {
      var k = pkey(r.d);
      var g = groups[k.id];
      if (!g) { g = groups[k.id] = { lab: k.lab, sort: k.sort, pEnd: k.pEnd, sumC: 0, nC: 0, sD: [], sV: [] }; order.push(k.id); }
      g.sumC += r.v; g.nC++; totC += r.v; nC++;
      if (isSetDay(r.d)) { g.sD.push(r.d); g.sV.push(r.v); totSD.push(r.d); totSV.push(r.v); }
    });
    /* волатильность периода: σ дневных лог-изменений между днями установки ЦБ
       (вых./праздники — не установки, нулевые дни не раздувают выборку),
       годовых — по фактической плотности установок, как в карточке «Тренд» */
    function volOf(sd, sv) {
      var rets = [];
      for (var i = 1; i < sv.length; i++) rets.push(Math.log(sv[i] / sv[i - 1]));
      if (rets.length < 2) return null;
      var span = (new Date(sd[sd.length - 1] + 'T12:00:00Z') - new Date(sd[0] + 'T12:00:00Z')) / 864e5;
      if (span < 1) return null;
      var ppy = rets.length / span * 365.25;
      var mr = rets.reduce(function (a, x) { return a + x; }, 0) / rets.length;
      var s2 = rets.reduce(function (a, x) { return a + (x - mr) * (x - mr); }, 0) / (rets.length - 1);
      return Math.sqrt(s2) * Math.sqrt(ppy);
    }
    /* градация годовой волатильности: <7 % низкая (мятный), 7–12 % норма,
       12–20 % средняя (янтарь), >20 % высокая (красный) */
    function volCls(v) {
      if (v == null) return '';
      var p = v * 100;
      return p < 7 ? 'vol-low' : p < 12 ? '' : p <= 20 ? 'vol-mid' : 'vol-high';
    }
    function fmtVol(v) {
      if (v == null) return '—';
      return '<span class="' + volCls(v) + '">' + (v * 100).toFixed(1).replace('.', ',') + ' %</span>';
    }
    var ids = order.sort(function (a, b) { return groups[a].sort - groups[b].sort; });
    var html = '';
    lastAvgCsv = [];
    ids.forEach(function (id) {
      var g = groups[id];
      var partial = g.pEnd > winLast ? ' *' : ''; /* текущий период ещё не завершён */
      var gv = volOf(g.sD, g.sV);
      html += '<tr><td class="d">' + g.lab + partial + '</td><td>' +
        fmt(g.sumC / g.nC) + '</td><td class="mut">' + fmtVol(gv) + '</td></tr>';
      lastAvgCsv.push([g.lab + partial, fmt(g.sumC / g.nC), fmtVolTxt(gv)]);
    });
    if (ids.length > 1) {
      var tv = volOf(totSD, totSV);
      html += '<tr class="total"><td class="d">Итого за период</td><td>' +
        fmt(totC / nC) + '</td><td class="mut">' + fmtVol(tv) + '</td></tr>';
      lastAvgCsv.push(['Итого за период', fmt(totC / nC), fmtVolTxt(tv)]);
    }
    body.innerHTML = html;
  }
  $('avgSeg').addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    this.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });
    btn.setAttribute('aria-pressed', 'true');
    avgMode = btn.dataset.avg;
    renderAvg();
  });

  /* ---------- выгрузка CSV (прогноз / средние / динамика окна) ----------
     Разделитель «;» и десятичная запятая — файл сразу открывается в Excel RU;
     BOM в начале — чтобы Excel распознал UTF-8. Данные — ровно те, что в таблицах. */
  function fmtVolTxt(v) {
    return v == null ? '—' : (v * 100).toFixed(1).replace('.', ',') + ' %';
  }
  function downloadCsv(fname, head, rows) {
    var lines = [head.join(';')].concat(rows.map(function (r) { return r.join(';'); }));
    var blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
  }
  function csvStamp() { return isoDay(new Date()); }
  function csvPair() { return state.base + state.quote; }
  function bindCsv(id, makeRows) {
    var b = $(id);
    if (!b) return;
    b.addEventListener('click', function (e) {
      e.preventDefault(); /* кнопка внутри <label> — не дёргать связанный ползунок */
      var made = makeRows();
      if (!made) return;
      downloadCsv(made[0], made[1], made[2]);
      b.classList.add('saved');
      setTimeout(function () { b.classList.remove('saved'); }, 1200);
    });
  }
  bindCsv('fcCsv', function () {
    if (!lastFcCsv.length) return null;
    return ['прогноз_' + csvPair() + '_' + csvStamp() + '.csv',
      ['Дата', 'Нижний', 'Базовый', 'Верхний', 'Δ, %'], lastFcCsv];
  });
  bindCsv('avgCsv', function () {
    if (!lastAvgCsv.length) return null;
    var MN = { m: 'месяц', q: 'квартал', y: 'год' };
    return ['средние_' + csvPair() + '_' + MN[avgMode] + '_' + csvStamp() + '.csv',
      ['Период', 'Ср.курс', 'Волат., год.'], lastAvgCsv];
  });
  bindCsv('chartCsv', function () {
    if (!lastRows || !lastRows.length) return null;
    var rows = lastRows.map(function (r) { return [fmtDateRU(r.d), fmt(r.v)]; });
    return ['динамика_' + csvPair() + '_' + csvStamp() + '.csv',
      ['Дата', 'Курс ' + csvPair()], rows];
  });

  /* ---------- карточка тренда ---------- */
  function renderTrend(driftYear, r2, vol, fcVals, values, dates) {
    var abs = Math.abs(driftYear);
    var kind, word;
    if (abs < 0.02) { kind = 'flat'; word = 'БОКОВИК'; }
    else if (driftYear > 0) { kind = 'up'; word = 'УКРЕПЛЕНИЕ ' + state.base; }
    else { kind = 'dn'; word = 'ОСЛАБЛЕНИЕ ' + state.base; }
    $('trendBadge').innerHTML = '<span class="badge ' + kind + '">' + word + '</span>';

    var last = values[values.length - 1];
    var hasFc = fcVals && fcVals.length > 0;
    var years = (new Date(dates[dates.length - 1] + 'T12:00:00Z') - new Date(dates[0] + 'T12:00:00Z')) / 864e5 / 365.25;
    var comment;
    if (abs < 0.02) comment = 'Выраженного направленного движения за окно нет — курс колеблется вокруг среднего уровня.';
    else if (driftYear > 0) comment = state.base + ' в среднем укрепляется к ' + state.quote + ' в долгосрочной перспективе.';
    else comment = state.base + ' в среднем ослабевает к ' + state.quote + ' в долгосрочной перспективе.';

    var fcRows = '';
    if (hasFc) {
      var fcEnd = fcVals[fcVals.length - 1];
      var fcTotal = fcEnd / last - 1;
      fcRows =
        trow('Ожидание на ' + state.horizon + ' дн.', fmtPct(fcTotal), clsOf(fcTotal)) +
        trow('Прогноз на ' + fmtDateRU(nextCbrDays(dates[dates.length - 1], state.horizon)[state.horizon - 1]), fmt(fcEnd), '');
    }
    $('trendRows').innerHTML =
      trow('Дрейф, годовых', fmtPct(driftYear, 1), clsOf(driftYear)) +
      fcRows +
      trow('Сила тренда (R²)', (r2 * 100).toFixed(0) + ' %', '') +
      trow('Волатильность, год.', (vol == null || !isFinite(vol)) ? '—' : (vol * 100).toFixed(1).replace('.', ',') + ' %', '') +
      trow('Окно анализа', fmtDateShort(dates[0]) + ' — ' + fmtDateShort(dates[dates.length - 1]) + ' · ~' + fmtWindow(years), '') +
      '<p class="note" style="margin-top:10px">' + comment + ' Чем выше R², тем устойчивее тренд; при R² ниже ~30 % тренд скорее шум.</p>';
  }
  /* окно анализа человечески: <1 года — месяцы, целые годы — без дроби */
  /* универсальный формат периода: «6 м.» до года; далее по русской грамматике —
     1 г., 2–4 г., 5+ л.; дробные — «1,5 г.» */
  function fmtWindow(years) {
    if (years < 1) return Math.max(1, Math.round(years * 12)) + ' м.';
    var yr = Math.round(years);
    if (Math.abs(years - yr) >= 0.08) return years.toFixed(1).replace('.', ',') + ' г.';
    var d10 = yr % 10, d100 = yr % 100;
    var unit = (d10 === 1 && d100 !== 11) ? ' г.' : (d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14)) ? ' г.' : ' л.';
    return yr + unit;
  }
  function trow(k, v, cls) {
    return '<div class="trow"><span class="k">' + k + '</span><span class="v ' + cls + '">' + v + '</span></div>';
  }

  /* ---------- события ---------- */
  $('baseSel').addEventListener('change', function () { state.base = this.value; loadSeries(); });
  $('quoteSel').addEventListener('change', function () { state.quote = this.value; loadSeries(); });
  $('swapBtn').addEventListener('click', function () {
    var t = state.base; state.base = state.quote; state.quote = t;
    $('baseSel').value = state.base; $('quoteSel').value = state.quote;
    loadSeries();
  });
  /* выбранное окно запоминаем: по умолчанию 6М — холодная загрузка вдвое легче
     (~100 запросов вместо ~200), меньше шансов упереться в per-IP лимит зеркала */
  function applyWindowFromSettings() {
    state.windowDays = settings.winDays;
    var seg = $('winSeg');
    if (seg) seg.querySelectorAll('button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(parseInt(b.dataset.days, 10) === settings.winDays));
    });
  }
  /* отключаемые MA: чипы в легенде графика (по умолчанию выключены),
     выбор запоминается в настройках; переключение — мгновенный перерендер
     без обхода сети (как смена горизонта) */
  function applyMaToggles() {
    document.querySelectorAll('.ma-toggle:not(.spread-toggle)').forEach(function (el) {
      var p = el.dataset.ma;
      var on = !!settings.ma[p];
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', String(on));
    });
  }
  document.querySelectorAll('.ma-toggle:not(.spread-toggle)').forEach(function (el) {
    function flip() {
      var p = el.dataset.ma;
      settings.ma[p] = !settings.ma[p];
      settingsSave();
      applyMaToggles();
      if (lastRows) computeAndRender(lastRows);
    }
    el.addEventListener('click', flip);
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); }
    });
  });
  function applySpreadUI() {
    var el = $('spreadToggle');
    el.classList.toggle('on', spreadOn);
    el.setAttribute('aria-pressed', String(spreadOn));
    $('spreadUnit').querySelectorAll('button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.unit === spreadUnit));
    });
  }
  function flipSpread() {
    spreadOn = !spreadOn;
    settings.spread = spreadOn; settingsSave();
    applySpreadUI();
    if (lastRows) renderSpread(lastRows[0].d, lastRows[lastRows.length - 1].d);
  }
  $('spreadToggle').addEventListener('click', flipSpread);
  $('spreadToggle').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flipSpread(); }
  });
  $('spreadUnit').addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-unit]');
    if (!btn || btn.dataset.unit === spreadUnit) return;
    spreadUnit = btn.dataset.unit;
    settings.spreadUnit = spreadUnit; settingsSave();
    this.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b === btn)); });
    if (lastRows) renderSpread(lastRows[0].d, lastRows[lastRows.length - 1].d);
  });

  /* ---------- пин-дата: поле в бейдже шапки графика, крестик, Esc ---------- */
  $('pinDate').addEventListener('change', function () {
    if (this.value) setPin(this.value);
  });
  /* клик по самой дате открывает нативный выпадающий календарь */
  $('pinDate').addEventListener('click', function () {
    if (this.showPicker) { try { this.showPicker(); } catch (err) { /* noop */ } }
  });
  /* ✕ — снять пин и скрыть бейдж (вся «панелька» даты исчезает).
     pointerdown + click: если открыт нативный календарь, первый click
     может быть проглочен закрытием попапа — pointerdown срабатывает раньше */
  $('pinClear').addEventListener('pointerdown', function (e) { e.preventDefault(); clearPin(); });
  $('pinClear').addEventListener('click', function (e) { e.preventDefault(); clearPin(); });
  document.addEventListener('keydown', function (e) {
    /* не перехватываем Esc, когда открыт drawer — там он закрывает панель */
    if (e.key === 'Escape' && pinDate &&
        !$('settingsDrawer').classList.contains('open') &&
        !$('helpDrawer').classList.contains('open')) clearPin();
  });

  /* ---------- выбор источника (ЦБ РФ / НБК) — выпадающий список ---------- */
  function applySrcSel() {
    var sel = $('srcSel');
    if (!sel) return;
    sel.value = state.src;
    var nbkOpt = sel.querySelector('option[value="nbk"]');
    if (nbkOpt) nbkOpt.disabled = !(window.KZT_HIST && window.KZT_HIST.cur);
  }
  function setSource(src) {
    if (src !== 'cbr' && src !== 'nbk') return;
    if (src === 'nbk' && !(window.KZT_HIST && window.KZT_HIST.cur)) return;
    state.src = src;
    DB = (src === 'nbk') ? storeNbk : storeCbr;
    /* при смене источника всегда ставим пару по умолчанию: USD / нумерарий */
    state.base = 'USD';
    state.quote = DB.num;
    settings.src = src;
    settingsSave();
    applySrcSel();
    buildCurrencies();
    updateDbPanel();
    tickerFromDb();
    loadSeries();
  }
  $('srcSel').addEventListener('change', function () {
    if (this.value !== state.src) setSource(this.value);
  });

  $('winSeg').addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    state.manual = null; /* любой чип выходит из ручного режима */
    syncRangeUI();
    this.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });
    btn.setAttribute('aria-pressed', 'true');
    state.windowDays = parseInt(btn.dataset.days, 10);
    settings.winDays = state.windowDays;
    settingsSave();
    loadSeries();
  });

  /* ---------- ручной диапазон: кнопка-календарь после MAX + поповер «с/по» ---------- */
  function syncRangeUI() {
    var btn = $('rangeBtn'), pop = $('rangePop');
    if (!btn) return;
    btn.classList.toggle('on', !!state.manual);
    btn.setAttribute('aria-pressed', String(!!state.manual));
    if (state.manual) {
      /* в ручном режиме ни один чип не активен */
      var seg = $('winSeg');
      if (seg) seg.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });
      btn.title = 'Ручной период: ' + fmtDateRU(state.manual.from) + ' — ' + fmtDateRU(state.manual.to) + '. Клик — изменить; выход — любой чип окна';
    } else {
      btn.title = 'Ручной выбор периода: задать даты «с» и «по» вручную';
      if (pop) pop.hidden = true;
    }
  }
  function openRangePop() {
    var pop = $('rangePop'), f = $('rangeFrom'), t = $('rangeTo');
    if (!pop || !f || !t || !DB || !DB.lastDate) return;
    var minD = DB.from, maxD = DB.lastDate;
    f.min = minD; f.max = maxD; t.min = minD; t.max = maxD;
    if (state.manual) { f.value = state.manual.from; t.value = state.manual.to; }
    else {
      t.value = maxD;
      var d0 = new Date(maxD + 'T12:00:00Z');
      var s0 = isoDay(new Date(d0.getTime() - state.windowDays * 864e5));
      f.value = s0 < minD ? minD : s0;
    }
    pop.hidden = false;
    f.focus();
  }
  function applyRange() {
    var f = $('rangeFrom').value, t = $('rangeTo').value;
    if (!f || !t) return;
    if (f > t) { var tmp = f; f = t; t = tmp; } /* перепутанные границы — разворачиваем */
    if (f < DB.from) f = DB.from;
    if (t > DB.lastDate) t = DB.lastDate;
    state.manual = { from: f, to: t };
    $('rangePop').hidden = true;
    syncRangeUI();
    loadSeries();
  }
  $('rangeBtn').addEventListener('click', function (e) {
    e.stopPropagation();
    var pop = $('rangePop');
    if (pop.hidden) openRangePop(); else pop.hidden = true;
  });
  $('rangeApply').addEventListener('click', applyRange);
  /* крестик — выход из ручного режима: переиспользуем клик по чипу текущего
     окна (он сам сбрасывает manual и пересчитывает серию); если ручной режим
     ещё не применён — просто закрываем поповер */
  $('rangeClear').addEventListener('click', function () {
    if (state.manual) {
      var chip = document.querySelector('#winSeg button[data-days="' + state.windowDays + '"]');
      if (chip) { chip.click(); return; }
      state.manual = null; syncRangeUI(); loadSeries(); return;
    }
    $('rangePop').hidden = true;
  });
  $('rangePop').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); applyRange(); }
  });
  /* клик мимо поповера закрывает его; Esc — тоже (без снятия самого режима) */
  document.addEventListener('click', function (e) {
    var pop = $('rangePop');
    if (pop && !pop.hidden && !pop.contains(e.target) && e.target.id !== 'rangeBtn' && !$('rangeBtn').contains(e.target)) pop.hidden = true;
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { var pop = $('rangePop'); if (pop && !pop.hidden) pop.hidden = true; }
  });
  /* окно анализа выбирается только пресетами-чипами (режим ползунка убран) */
  var horizonTimer = null;
  $('horizon').addEventListener('input', function () {
    state.horizon = parseInt(this.value, 10);
    $('horizonVal').textContent = state.horizon + ' дн.';
    this.style.setProperty('--fill', ((state.horizon - 3) / 57 * 100) + '%');
    clearTimeout(horizonTimer);
    /* горизонт влияет только на расчёт: пересчитываем прогноз из уже загруженного
       ряда, без обхода кэша и оверлея загрузки; если ряд ещё грузится — ничего не
       делаем, завершение loadSeries подхватит актуальный state.horizon */
    horizonTimer = setTimeout(function () { if (lastRows) computeAndRender(lastRows); }, 150);
  });
  $('horizon').style.setProperty('--fill', ((14 - 3) / 57 * 100) + '%');

  /* ---------- настройки (выдвижная панель) ---------- */
  var settings = { autoMin: 0, modelMode: 'auto', holt: { alpha: 0.6, beta: 0.1, phi: 0.95 }, winDays: 180, ma: { 20: false, 50: false, 200: false }, spread: false, spreadUnit: 'pct', src: 'cbr', ticker: 'marquee' };
  var lastSeriesEnd = null; /* последняя дата установки в загруженном ряде */
  var autoTimer = null;

  function settingsLoad() {
    try {
      var s = JSON.parse(localStorage.getItem('fx:settings') || 'null');
      if (!s) return;
      if (typeof s.autoMin === 'number') settings.autoMin = s.autoMin;
      if (s.modelMode === 'manual') settings.modelMode = 'manual';
      if (typeof s.winDays === 'number' && s.winDays >= 30 && s.winDays <= 100000) settings.winDays = s.winDays;
      if (s.holt) {
        ['alpha', 'beta', 'phi'].forEach(function (k) {
          if (typeof s.holt[k] === 'number') settings.holt[k] = s.holt[k];
        });
      }
      if (s.ma) {
        MA_PERIODS.forEach(function (p) {
          if (typeof s.ma[p] === 'boolean') settings.ma[p] = s.ma[p];
        });
      }
      if (s.src === 'nbk') settings.src = 'nbk';
      if (typeof s.spread === 'boolean') settings.spread = s.spread;
      if (s.spreadUnit === 'delta' || s.spreadUnit === 'pct') settings.spreadUnit = s.spreadUnit;
      if (s.ticker === 'marquee' || s.ticker === 'static' || s.ticker === 'hidden') settings.ticker = s.ticker;
    } catch (e) { /* noop */ }
  }
  function settingsSave() {
    try { localStorage.setItem('fx:settings', JSON.stringify(settings)); } catch (e) { /* noop */ }
  }
  function applyAuto() {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    if (settings.autoMin > 0) autoTimer = setInterval(refreshLatest, settings.autoMin * 60000);
  }
  /* мягкое фоновое обновление: зеркало (fetch, затем JSONP). Новая установка ЦБ
     сразу дописывается в локальную базу; лента обновляется всегда */
  function refreshLatest() {
    if (document.hidden) return;
    if (state.src !== 'cbr') return; /* у НБК нет браузерной догрузки (CORS) */
    fetchJSON(CBR + '/daily_json.js', { cache: 'no-store' })
    .catch(function () { return jsonpFetch(CBR + '/daily_json.js'); })
    .then(function (t) {
      if (!t || !t.Valute) return; /* 404/пустой ответ — пропускаем тик */
      var purl = String(t.PreviousURL).replace(/^\/\//, 'https://');
      fetchJSON(purl, { cache: 'no-store' })
      .catch(function () { return jsonpFetch(purl); })
      .then(function (p) {
        if (p && p.Valute) loadTicker({ cur: t.Valute, prev: p.Valute });
        else loadTicker({ cur: t.Valute, prev: t.Valute });
      }).catch(function () { /* лента останется как есть */ });
      mergeNamesFromSnapshot(t.Valute);
      var latest = String(t.Date).slice(0, 10);
      /* снимок — это тоже день установки: пишем в базу, чтобы потом не догружать */
      if (latest > DB.lastDate) {
        var dict = {};
        Object.keys(t.Valute || {}).forEach(function (cc) {
          var r = t.Valute[cc];
          dict[cc] = r.Value / r.Nominal;
        });
        dbPut(latest, dict);
        dbScheduleSave();
      }
      if (lastSeriesEnd && latest > lastSeriesEnd) loadSeries();
      else updateDbPanel();
    }).catch(function () { /* офлайн — молча пропускаем тик */ });
  }

  function syncAutoSeg() {
    var seg = $('autoSeg');
    if (!seg) return;
    seg.querySelectorAll('button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(parseInt(b.dataset.min, 10) === settings.autoMin));
    });
  }
  function updateCacheInfo() {
    var n = 0, bytes = 0;
    try {
      Object.keys(localStorage).forEach(function (k) {
        if (k.indexOf('cbrd:') === 0) { n++; bytes += k.length + (localStorage.getItem(k) || '').length; }
      });
    } catch (e) { /* noop */ }
    var el = $('cacheInfo');
    if (el) el.textContent = n ? n + ' дн. · ~' + Math.max(1, Math.round(bytes * 2 / 1024)) + ' КБ' : 'пусто';
  }
  /* ---------- параметры модели: АВТО / ВРУЧНУЮ ---------- */
  var PARAM_DEFS = [
    { id: 'paAlpha', key: 'alpha', min: 0.1, max: 0.95 },
    { id: 'paBeta', key: 'beta', min: 0, max: 0.3 },
    { id: 'paPhi', key: 'phi', min: 0.8, max: 1 }
  ];
  function fmtParam(v) { return v.toFixed(2).replace('.', ','); }
  function syncModelUI() {
    var seg = $('modelModeSeg');
    if (!seg) return;
    seg.querySelectorAll('button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === settings.modelMode));
    });
    var manual = settings.modelMode === 'manual';
    $('paramSliders').classList.toggle('disabled', !manual);
    PARAM_DEFS.forEach(function (d) {
      var inp = $(d.id);
      inp.disabled = !manual;
      inp.value = settings.holt[d.key];
      $(d.id + 'Val').textContent = fmtParam(settings.holt[d.key]);
      inp.style.setProperty('--fill', ((settings.holt[d.key] - d.min) / (d.max - d.min) * 100) + '%');
    });
  }
  $('modelModeSeg').addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    settings.modelMode = btn.dataset.mode;
    settingsSave();
    syncModelUI();
    /* данные те же — только пересчёт */
    if (lastRows) computeAndRender(lastRows); else loadSeries();
  });
  var paramTimer = null;
  PARAM_DEFS.forEach(function (d) {
    $(d.id).addEventListener('input', function () {
      var v = parseFloat(this.value);
      settings.holt[d.key] = v;
      $(d.id + 'Val').textContent = fmtParam(v);
      this.style.setProperty('--fill', ((v - d.min) / (d.max - d.min) * 100) + '%');
      settingsSave();
      clearTimeout(paramTimer);
      paramTimer = setTimeout(function () { if (lastRows) computeAndRender(lastRows); }, 150);
    });
  });

  function openSettings() {
    closeHelp();
    updateCacheInfo();
    $('settingsDrawer').classList.add('open');
    $('drawerBackdrop').classList.add('open');
    $('settingsDrawer').setAttribute('aria-hidden', 'false');
  }
  function closeSettings() {
    $('settingsDrawer').classList.remove('open');
    $('settingsDrawer').setAttribute('aria-hidden', 'true');
    if (!$('helpDrawer').classList.contains('open')) $('drawerBackdrop').classList.remove('open');
  }
  function openHelp() {
    closeSettings();
    $('helpDrawer').classList.add('open');
    $('drawerBackdrop').classList.add('open');
    $('helpDrawer').setAttribute('aria-hidden', 'false');
  }
  function closeHelp() {
    $('helpDrawer').classList.remove('open');
    $('helpDrawer').setAttribute('aria-hidden', 'true');
    if (!$('settingsDrawer').classList.contains('open')) $('drawerBackdrop').classList.remove('open');
  }
  function closeDrawers() { closeSettings(); closeHelp(); }
  /* высота шапки и тикера плавает (переносы на узких окнах) — рельс и drawer'ы прибиваем к их нижней кромке */
  function syncHdrH() {
    var h = document.querySelector('.hdr');
    if (h) document.documentElement.style.setProperty('--hdrh', h.offsetHeight + 'px');
    var tk = document.querySelector('.ticker');
    if (tk) document.documentElement.style.setProperty('--tkh', tk.offsetHeight + 'px');
    var ft = document.querySelector('.ftr');
    if (ft) document.documentElement.style.setProperty('--ftrh', ft.offsetHeight + 'px');
  }
  window.addEventListener('resize', syncHdrH);
  window.addEventListener('orientationchange', syncHdrH);
  /* ---------- лента показателей: бегущая / статичная / скрыта ---------- */
  function syncTickerSeg() {
    var seg = $('tickerSeg');
    if (!seg) return;
    seg.querySelectorAll('button').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.ticker === settings.ticker));
    });
  }
  function applyTicker() {
    var tk = document.querySelector('.ticker');
    if (tk) {
      tk.dataset.mode = settings.ticker; /* CSS: static — без анимации + ручной скролл; hidden — display:none */
      tk.scrollLeft = 0;
    }
    syncHdrH(); /* скрытая лента: offsetHeight = 0 → ~34px уходит в рабочую область (1fr) */
  }
  $('tickerSeg').addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    settings.ticker = btn.dataset.ticker;
    settingsSave();
    syncTickerSeg();
    applyTicker();
    /* перерисовать контент: в статичной дубль для бесшовной прокрутки не нужен */
    if (SEC === 'fx') { if (lastTickerSnap) loadTicker(lastTickerSnap); }
    else tickerStub(SEC);
  });
  /* статичная лента: драг мышью + колесо → горизонтальная прокрутка,
     полоса скрыта CSS'ом; на тачах свайп нативный, сюда не попадает */
  (function () {
    var tk = document.querySelector('.ticker');
    if (!tk) return;
    var drag = null;
    tk.addEventListener('pointerdown', function (e) {
      if (settings.ticker !== 'static' || e.pointerType !== 'mouse') return;
      drag = { x: e.clientX, sl: tk.scrollLeft };
      tk.classList.add('dragging');
      tk.setPointerCapture(e.pointerId);
    });
    tk.addEventListener('pointermove', function (e) {
      if (!drag) return;
      tk.scrollLeft = drag.sl - (e.clientX - drag.x);
    });
    function endDrag() { drag = null; tk.classList.remove('dragging'); }
    tk.addEventListener('pointerup', endDrag);
    tk.addEventListener('pointercancel', endDrag);
    tk.addEventListener('wheel', function (e) {
      if (settings.ticker !== 'static') return;
      e.preventDefault();
      tk.scrollLeft += (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY);
    }, { passive: false });
  })();
  $('settingsBtn').addEventListener('click', openSettings);
  $('settingsClose').addEventListener('click', closeSettings);
  $('helpBtn').addEventListener('click', openHelp);
  $('helpClose').addEventListener('click', closeHelp);
  $('drawerBackdrop').addEventListener('click', closeDrawers);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeDrawers(); return; }
    /* Ctrl+B / Cmd+B — показать/скрыть рельс (код клавиши — чтобы работало и в русской раскладке) */
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyB') { e.preventDefault(); railVisibleToggle(); }
  });
  $('autoSeg').addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    settings.autoMin = parseInt(btn.dataset.min, 10);
    settingsSave();
    syncAutoSeg();
    applyAuto();
  });
  $('cacheClear').addEventListener('click', function () {
    try {
      Object.keys(localStorage).forEach(function (k) {
        if (k.indexOf('cbrd:') === 0) localStorage.removeItem(k);
      });
    } catch (e) { /* noop */ }
    dayMem = {}; dayMemMiss = {};
    updateCacheInfo();
    var b = this;
    b.textContent = 'Очищено';
    setTimeout(function () { b.textContent = 'Очистить'; }, 1500);
  });
  var dbSaveBtn = $('dbSave');
  if (dbSaveBtn) dbSaveBtn.addEventListener('click', saveDbFile);
  /* тултипы (i): hover на десктопе, клик-переключение на таче; тост ведёт в настройки */
  (function () {
    var btns = document.querySelectorAll('.info-btn');
    Array.prototype.forEach.call(btns, function (btn) {
      var tip = btn.querySelector('.info-tip');
      if (tip) tip.addEventListener('click', function (e) { e.stopPropagation(); }); /* выделение текста не закрывает */
      btn.addEventListener('click', function (e) {
        e.preventDefault(); /* кнопка внутри label — не дёргать связанный контрол */
        var on = !btn.classList.contains('on');
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-expanded', on ? 'true' : 'false');
      });
    });
    document.addEventListener('click', function (e) {
      Array.prototype.forEach.call(btns, function (btn) {
        if (!btn.contains(e.target)) { btn.classList.remove('on'); btn.setAttribute('aria-expanded', 'false'); }
      });
    });
    var t = $('dbToast');
    if (t) t.addEventListener('click', function () { t.classList.remove('show'); openSettings(); });
  })();
  /* возврат на вкладку — проверить свежесть, если автообновление включено */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && settings.autoMin > 0) refreshLatest();
  });

  /* ---------- локальная база (в настройках) + сохранение в файл ---------- */
  var IS_LOCAL = location.protocol === 'file:';
  var dbToastShown = false;
  function dirtyCount() { return Object.keys(DB.dirtyDays).length; }
  function updateDbPanel() {
    var info = $('dbInfo'), btn = $('dbSave'), badge = $('dbBadge');
    var dirty = dirtyCount();
    if (info) {
      var n = Object.keys(DB.cur).length;
      info.textContent = n + ' валют · ' + fmtDateRU(DB.from) + ' — ' + fmtDateRU(DB.lastDate);
    }
    if (badge) {
      if (!IS_LOCAL) {
        badge.textContent = 'обновляется автоматически';
        badge.className = 'db-badge';
      } else if (state.src === 'nbk') {
        /* у НБК нет браузерной догрузки (CORS) — дельты не бывает,
           сохранять нечего; база обновляется только Action онлайн-версии */
        badge.textContent = 'обновляется ежедневно онлайн';
        badge.className = 'db-badge';
      } else if (dirty > 0) {
        badge.textContent = '+' + dirty + ' дн. не сохранено';
        badge.className = 'db-badge dirty';
      } else {
        badge.textContent = 'сохранена';
        badge.className = 'db-badge';
      }
    }
    if (btn) { btn.disabled = dirty === 0; btn.style.display = (IS_LOCAL && state.src === 'cbr') ? '' : 'none'; }
    /* статус-бар: дата базы; в локальной версии — янтарная пометка о несохранённой дельте */
    var fu = $('ftrUpdated');
    if (fu && DB.lastDate) {
      fu.textContent = 'База на ' + fmtDateRU(DB.lastDate) + (IS_LOCAL && dirty > 0 ? ' · +' + dirty + ' дн.' : '');
      fu.classList.toggle('dirty', IS_LOCAL && dirty > 0);
    }
    /* тост один раз за сессию при первой несохранённой дельте */
    if (IS_LOCAL && dirty > 0 && !dbToastShown) {
      dbToastShown = true;
      var t = $('dbToast');
      if (t) {
        t.classList.add('show');
        setTimeout(function () { t.classList.remove('show'); }, 9000);
      }
    }
  }
  /* собрать экспортируемый объект базы: файл + дельта */
  function buildExport() {
    return {
      generated: new Date().toISOString(),
      from: DB.from,
      to: DB.lastDate,
      lastDate: DB.lastDate,
      ids: Object.keys(DB.cur).sort(),
      names: (function () { var m = {}; Object.keys(DB.names).forEach(function (c) { if (c !== 'RUB') m[c] = DB.names[c]; }); return m; })(),
      cur: DB.cur
    };
  }
  function exportText() {
    var h = buildExport();
    return '/* FX Forecast Terminal — локальная база курсов ЦБ РФ.\n' +
      '   Сгенерировано: ' + h.generated + '. Период: ' + h.from + ' .. ' + h.to + '.\n' +
      '   Этот файл перезаписывается кнопкой «Сохранить базу» в приложении. */\n' +
      'window.FX_HIST=' + JSON.stringify(h) + ';\n';
  }
  /* File System Access API (Chrome/Edge): перезаписываем тот же fx-history.js напрямую.
     Хэндл файла запоминаем в IndexedDB — при следующих сессиях перезапись без диалога.
     Firefox/Safari: обычное скачивание с тем же именем (браузер предложит заменить). */
  var saveHandle = null;
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      var rq = indexedDB.open('fx-local', 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore('kv'); };
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error); };
    });
  }
  function idbGet(key) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var rq = db.transaction('kv').objectStore('kv').get(key);
        rq.onsuccess = function () { resolve(rq.result || null); };
        rq.onerror = function () { reject(rq.error); };
      });
    });
  }
  function idbSet(key, val) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var rq = db.transaction('kv', 'readwrite').objectStore('kv').put(val, key);
        rq.onsuccess = function () { resolve(); };
        rq.onerror = function () { reject(rq.error); };
      });
    });
  }
  function downloadFallback(text) {
    var blob = new Blob([text], { type: 'text/javascript;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'fx-history.js';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
  }
  function afterSaved() {
    /* дельта слита в файл — чистим её и из localStorage */
    storeCbr.delta = {};
    storeCbr.dirtyDays = {};
    try { localStorage.removeItem('fx:delta'); } catch (e) { /* noop */ }
    /* файл теперь совпадает с памятью: обновим window.FX_HIST, чтобы dbPut
       корректно отличал «уже в файле» от новых дат */
    var keep = DB; DB = storeCbr; window.FX_HIST = buildExport(); DB = keep;
    updateDbPanel();
    var b = $('dbSave');
    if (b) {
      b.textContent = 'Сохранено ✓';
      setTimeout(function () { b.textContent = 'Сохранить базу'; }, 2000);
    }
  }
  function saveDbFile() {
    if (state.src !== 'cbr') return; /* база НБК из браузера не сохраняется */
    var keep = DB; DB = storeCbr; /* экспорт всегда из базы ЦБ РФ */
    var text = exportText();
    DB = keep;
    var btn = $('dbSave');
    function fail(msg) {
      if (btn) { btn.textContent = msg; setTimeout(function () { btn.textContent = 'Сохранить базу'; }, 2500); }
    }
    if (!window.showSaveFilePicker) { downloadFallback(text); afterSaved(); return; }
    var pick = saveHandle ? Promise.resolve(saveHandle) :
      idbGet('fxHandle').catch(function () { return null; }).then(function (h) {
        if (h) return h.queryPermission({ mode: 'readwrite' }).then(function (p) {
          if (p === 'granted') return h;
          return h.requestPermission({ mode: 'readwrite' }).then(function (p2) { return p2 === 'granted' ? h : null; });
        });
        return null;
      }).then(function (h) {
        if (h) return h;
        return window.showSaveFilePicker({
          suggestedName: 'fx-history.js',
          types: [{ description: 'База курсов ЦБ РФ', accept: { 'text/javascript': ['.js'] } }]
        });
      });
    pick.then(function (h) {
      saveHandle = h;
      idbSet('fxHandle', h).catch(function () { /* noop */ });
      return h.createWritable().then(function (w) {
        return w.write(text).then(function () { return w.close(); });
      });
    }).then(function () {
      afterSaved();
    }).catch(function (e) {
      if (e && e.name === 'AbortError') return; /* пользователь отменил диалог */
      /* хэндл протух (файл переименовали/удалили) — в следующий раз спросим заново */
      saveHandle = null;
      idbSet('fxHandle', null).catch(function () { /* noop */ });
      downloadFallback(text); afterSaved();
    });
  }
  /* напоминание при закрытии вкладки: браузеры запрещают свой текст в этом
     диалоге (антиспам) — показывается стандартный вопрос «покинуть страницу?» */
  window.addEventListener('beforeunload', function (e) {
    if (dirtyCount() > 0) { e.preventDefault(); e.returnValue = ''; }
  });

  /* ---------- старт ---------- */
  /* лента из локальной базы на холодном старте (без сети): последний и
     предпоследний дни установки; rateOf ждёт {КОД:{Value,Nominal}} — собираем */
  function tickerFromDb() {
    var days = Object.keys(DB.dirtyDays).concat([DB.lastDate]);
    /* две последние даты в базе по любой валюте (USD есть всегда) */
    var usd = DB.cur.USD || {};
    var dates = Object.keys(usd).sort();
    var last = dates[dates.length - 1], prev = dates[dates.length - 2];
    function valuteOf(iso) {
      var v = {};
      Object.keys(DB.cur).forEach(function (cc) {
        if (DB.cur[cc][iso] != null) v[cc] = { Value: DB.cur[cc][iso], Nominal: 1, Name: DB.names[cc] || cc };
      });
      return v;
    }
    if (last) loadTicker({ cur: valuteOf(last), prev: prev ? valuteOf(prev) : null });
  }
  function boot() {
    purgeLegacyCache();
    syncHdrH();
    applyRail(railPref() || (window.innerWidth < 1180 ? 'mini' : 'full'), false);
    settingsLoad();
    spreadOn = !!settings.spread;
    spreadUnit = settings.spreadUnit === 'delta' ? 'delta' : 'pct';
    applySpreadUI();
    syncTickerSeg();
    applyTicker();
    applyWindowFromSettings();
    applyMaToggles();
    syncAutoSeg();
    syncModelUI();
    applyAuto();
    dbInit();
    /* восстановить выбранный источник (если его база на месте) */
    if (settings.src === 'nbk' && window.KZT_HIST && window.KZT_HIST.cur) {
      state.src = 'nbk';
      DB = storeNbk;
      state.base = 'USD'; state.quote = 'KZT';
    }
    applySrcSel();
    if (!DB.cur.USD) {
      setLed('err', 'NO BASE');
      showError(state.src === 'nbk'
        ? 'Файл базы kzt-history.js не найден или повреждён. Положите его рядом с index.html.'
        : 'Файл базы fx-history.js не найден или повреждён. Положите его рядом с index.html.');
      return;
    }
    buildCurrencies();
    updateDbPanel(); /* в т.ч. пишет «База на …» в статус-бар */
    /* сеть при старте не нужна: список валют, тикер и график — из локальной базы */
    tickerFromDb();
    loadSeries();
    /* фоново: если есть сеть — догрузить свежую установку в базу и обновить ленту */
    refreshLatest();
  }
  boot();
})();
