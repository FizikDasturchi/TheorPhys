/* Members area: sign-in, registration, members' library and shared playlists.
 *
 * Talks to the Google Apps Script web app described in backend/code.gs (or, when
 * members.demo is true, to the in-browser stand-in in demo-api.js). Page rendering for the
 * rest of the site lives in app.js; this file owns accounts, data and the dialogs.
 */
(function () {
  'use strict';

  var CFG = window.SITE_CONFIG, M = CFG.members || {}, I = window.SITE_I18N, ui = I.ui;
  var enabled = !!(M.api || M.demo);
  var PROTECT = M.protect || [];
  var CH = 3932160; /* upload chunk: multiple of 256 KB and of 3 (base64), as the backend expects */
  var MAX_PDF = 209715200; /* 200 MB per PDF, the same limit as the backend */
  var UP_PAR = 2; /* files uploaded at the same time */
  var POLL_MS = +M.poll || 12000; /* how often the page asks the server whether the role / the waiting requests changed */

  var S = { tok: '', name: '', role: '' };
  var DB = null, dbState = 'idle', dbErr = '', loadPromise = null, fetchedOnce = false;
  var libQ = '';
  var out = { onChange: function () {}, onSignOut: function () {}, onData: function () {}, onSubject: function () {} };

  /* ---------- small helpers ---------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function store(key, val) {
    try {
      if (val === undefined) return window.localStorage.getItem('bhg.' + key);
      if (val === null) window.localStorage.removeItem('bhg.' + key); else window.localStorage.setItem('bhg.' + key, val);
    } catch (e) { /* storage unavailable: the session then lives in memory only */ }
    return null;
  }
  function changed(why, arg) { try { out.onChange(why, arg); } catch (e) { if (window.console) console.error(e); } }

  var ICON_USER = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.5" r="3.6" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M4.5 20c.9-4 4-5.6 7.5-5.6s6.6 1.6 7.5 5.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  var ICON_LOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  var ICON_EXT = '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3h7v7M13 3 5 11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var ICON_PLAY = '<svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.2v9.6L13 8z" fill="currentColor"/></svg>';

  /* ---------- session ---------- */
  S.tok = store('tok') || ''; S.name = store('nm') || ''; S.role = store('rl') || '';
  if (S.tok) {
    try { var cached = JSON.parse(store('dc') || 'null'); if (cached && cached.books) { DB = cached; dbState = 'ok'; } } catch (e) { DB = null; }
  }
  /* Roles: 'member' = guest (reads lectures, books and links, adds nothing), 'ask' = a guest who asked to join the group (same rights, waits
   * for an admin), 'team' = group member (also uploads books, adds videos and links), 'admin' = both admins (everything, and they approve
   * group members). The backend enforces this; the checks below only decide what is drawn. */
  function isAdmin() { return S.role === 'admin'; }
  function isTeam() { return S.role === 'admin' || S.role === 'team'; }
  /* A small hint for guests where the add buttons would be: who may add things, and how to ask. */
  function waitingCount() { return isAdmin() && DB && +DB.waiting > 0 ? +DB.waiting : 0; }
  function joinLine() {
    if (!enabled || isTeam()) return '';
    if (S.role === 'ask') return '<p class="muted small joinline">' + esc(ui('m.join.waiting')) + '</p>';
    return '<p class="muted small joinline">' + esc(ui('m.join.only')) + ' <button type="button" class="linkbtn" data-m="joinask">' + esc(ui('m.join.ask')) + '</button></p>';
  }
  /* Names on the People page get a tick in the admin list. The match is loose (first three letters of the first name and first five of
   * the surname), because people spell names differently; it is only a hint for the admin. */
  function nameKey(n) {
    var t = String(n || '').toLowerCase().replace(/[ʻʼ'`’‘.]/g, '').replace(/\s+/g, ' ').trim().split(' ');
    return t.length < 2 ? '' : t[0].slice(0, 3) + '|' + t[t.length - 1].slice(0, 5);
  }
  function rosterSet() {
    var D = window.SITE_DATA, set = {};
    if (!D) return set;
    (D.MEMBERS || []).concat(D.LEADERS || []).forEach(function (m) {
      if (m.placeholder || !m.name) return;
      ['en', 'ru', 'uz'].forEach(function (l) { var k = nameKey(m.name[l]); if (k) set[k] = 1; });
    });
    return set;
  }
  function setSession(r) {
    S.tok = r.token; S.name = r.name; S.role = r.role;
    store('tok', S.tok); store('nm', S.name); store('rl', S.role);
    greenDot = false; store('gr', null); schedulePoll();
  }
  function signOut() {
    S.tok = S.name = S.role = '';
    ['tok', 'nm', 'rl', 'dc', 'gr'].forEach(function (k) { store(k, null); });
    greenDot = false; clearTimeout(pollTimer);
    DB = null; dbState = 'idle'; fetchedOnce = false; libQ = '';
    try { out.onSignOut(); } catch (e) { /* ignore */ }
    changed('signout');
  }

  /* ---------- backend calls ---------- */
  var ERRMAP = [
    [/^auth$/, 'm.errAuth'], [/^Ism yoki parol/, 'm.errCreds'], [/^Ko'p urinish/, 'm.errTries'],
    [/^Bunday a'zo bor/, 'm.errExists'], [/^Parol kamida/, 'm.errPass'], [/^Ism va familiyani/, 'm.errName'],
    [/^Juda ko'p urinish/, 'm.errReg'], [/^Faqat adminlar|^Ruxsat yo'q/, 'm.errPerm'],
    [/^Fayl PDF emas/, 'm.errNotPdf'], [/^Fayl juda katta/, 'm.errBig'], [/^Havola noto'g'ri/, 'm.pl.bad'], [/^Bu allaqachon/, 'm.pl.dup'], [/^Server band/, 'm.errBusy']
  ];
  function mapErr(msg) {
    for (var i = 0; i < ERRMAP.length; i++) if (ERRMAP[i][0].test(msg)) return ui(ERRMAP[i][1]);
    return msg;
  }
  function fetchApi(q, ms, keepalive) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var to = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 30000);
    return fetch(M.api, {
      method: 'POST', signal: ctl ? ctl.signal : undefined, keepalive: !!keepalive,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(q)
    }).then(function (r) { return r.json(); }).then(function (j) { clearTimeout(to); return j; }, function (e) { clearTimeout(to); throw e; });
  }
  function call(action, payload, ms, keepalive) {
    var q = { action: action, token: S.tok };
    Object.keys(payload || {}).forEach(function (k) { q[k] = payload[k]; });
    var p = (M.demo && window.SiteDemoApi) ? window.SiteDemoApi.run(q) : fetchApi(q, ms, keepalive);
    return p.then(function (r) {
      if (r && r.err) {
        var m = String(r.err);
        if (m === 'auth') signOut();
        throw new Error(mapErr(m));
      }
      return r;
    }, function (e) {
      var er = new Error(e && e.name === 'AbortError' ? ui('m.timeout') : ui('m.network')); er.net = true; throw er;
    });
  }

  /* ---------- data: books, shared playlists, progress ---------- */
  function refresh() {
    if (!S.tok) return Promise.resolve(null);
    if (dbState === 'loading' && loadPromise) return loadPromise;
    dbState = 'loading'; dbErr = ''; fetchedOnce = true;
    loadPromise = call('data').then(function (r) {
      var roleMoved = r && r.role && r.role !== S.role; /* an admin changed this person's role since the last visit */
      if (roleMoved) { noteRole(S.role, r.role); S.role = r.role; store('rl', S.role); }
      DB = r; dbState = 'ok'; store('dc', JSON.stringify(r));
      try { out.onData(r); } catch (e) { /* ignore */ }
      changed(roleMoved ? 'role' : 'data');
      return r;
    }, function (e) {
      if (!S.tok) return null;
      dbState = DB ? 'ok' : 'err'; dbErr = e.message;
      changed('data');
      return null;
    });
    return loadPromise;
  }
  function ensureData() { if (S.tok && !fetchedOnce && dbState !== 'loading') refresh(); }

  /* ---------- the dot on the account button: red = a request waits, green = you were approved ----------
     The page asks the server a tiny question ("me") every few seconds while the tab is open, so the dot changes by itself,
     without reloading. Admins see red while somebody waits; a guest who asked sees red until an admin answers, then green. */
  var greenDot = store('gr') === '1', pollTimer = 0, pollBusy = false, pollFails = 0, pollAt = 0;
  function dotKind() {
    if (!S.tok) return '';
    if (isAdmin()) return waitingCount() ? 'red' : '';
    if (S.role === 'ask') return 'red';
    return greenDot ? 'green' : '';
  }
  function dotTitle(k) { return k === 'green' ? ui('m.dot.approved') : isAdmin() ? ui('m.dot.admin', { n: waitingCount() }) : ui('m.dot.wait'); }
  function toast(msg, kind) {
    var t = document.getElementById('mToast');
    if (!t) {
      t = document.createElement('div'); t.id = 'mToast'; t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite');
      document.body.appendChild(t);
    }
    t.className = 'mtoast mtoast--' + (kind || 'info'); t.textContent = msg;
    void t.offsetWidth; t.classList.add('is-in');
    clearTimeout(t._t); t._t = setTimeout(function () { t.classList.remove('is-in'); }, 8000);
  }
  function noteRole(was, now) { /* the role changed on the server: tell the person */
    if (!was || was === now) return;
    if (now === 'team' && was !== 'admin') { greenDot = true; store('gr', '1'); toast(ui('m.dot.approved'), 'ok'); }
    else if (now === 'member' && was === 'ask') toast(ui('m.dot.declined'), 'info');
    else if (now === 'member' && was === 'team') { greenDot = false; store('gr', null); toast(ui('m.dot.removed'), 'info'); }
  }
  function nextDelay() {
    var base = (isAdmin() || S.role === 'ask') ? POLL_MS : POLL_MS * 2; /* those who wait for an answer, and the admins who give it, are asked more often */
    return Math.min(base * Math.pow(2, Math.min(pollFails, 3)), 120000);
  }
  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!S.tok || !enabled) return;
    pollTimer = setTimeout(function () { poll(false); }, nextDelay());
  }
  function poll(force) {
    clearTimeout(pollTimer);
    if (!S.tok) return;
    if ((document.hidden && !force) || pollBusy) { schedulePoll(); return; } /* a hidden tab does not ask */
    pollBusy = true; pollAt = Date.now();
    call('me', null, 20000).then(function (r) { pollBusy = false; pollFails = 0; applyMe(r); schedulePoll(); },
      function () { pollBusy = false; pollFails++; schedulePoll(); });
  }
  function pollSoon() { if (S.tok && !pollBusy && Date.now() - pollAt > 2500) poll(true); }
  function applyMe(r) {
    if (!r || !S.tok) return;
    var w = +r.waiting || 0;
    if (r.role && r.role !== S.role) {
      noteRole(S.role, r.role);
      S.role = r.role; store('rl', S.role);
      fetchedOnce = false; refresh(); /* fresh data and the add buttons appear (or go) in place, a playing video is not interrupted */
      changed('dot');
      return;
    }
    if (isAdmin() && DB && (+DB.waiting || 0) !== w) {
      var more = w > (+DB.waiting || 0);
      DB.waiting = w; changed('dot');
      if (more) toast(ui('m.dot.admin', { n: w }), 'info');
      liveMembers();
    }
  }
  function liveMembers() { /* the member list is open and somebody asked (or another admin answered): update it in place */
    if (!$('#mList') || !memUsers || $('#mList .is-busy') || $('#mList .is-armed')) return;
    call('users').then(function (r) {
      if (!$('#mList') || $('#mList .is-busy') || $('#mList .is-armed')) return;
      var had = {}; memUsers.forEach(function (u) { if (u.role === 'ask') had[u.name] = 1; });
      var fresh = r.users || [], added = fresh.filter(function (u) { return u.role === 'ask' && !had[u.name]; })[0];
      memUsers = fresh; memFlash = added ? added.name : ''; morphBox(paintMembers);
    }, function () { /* the next check tries again */ });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) pollSoon(); });
  window.addEventListener('focus', pollSoon);
  window.addEventListener('online', pollSoon);
  function saveProg(key, i, t, beacon) {
    if (!S.tok || !key) return;
    var p = call('prog', { pl: key, i: i, t: Math.floor(t) }, 20000, !!beacon);
    p.then(function () { /* saved */ }, function () { /* progress is also kept locally */ });
  }

  /* ---------- modal plumbing ---------- */
  var modalEl = null, lastFocus = null, uploading = false, listDirty = false;
  function calm() { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
  function touchy() { return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches); }
  function focusFirst(o) {
    /* on phones a focused field would pop the keyboard up in the middle of the animation, so the box itself takes the focus */
    var f = (touchy() ? null : $('input:not([type=hidden]), select', o)) || $('button.btn', o) || $('.modal__x', o);
    if (f) setTimeout(function () { try { f.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }, 90);
  }
  /* Changes what is inside the open dialog and glides the box from its old height to the new one (no close and reopen). */
  function morphBox(change) {
    var box = modalEl && $('.modal__box', modalEl);
    if (!box || calm()) { change(); return; }
    var h0 = box.getBoundingClientRect().height;
    clearTimeout(box._mt);
    box.style.transition = 'none'; box.style.height = ''; box.style.overflow = '';
    change();
    var h1 = box.getBoundingClientRect().height;
    if (Math.abs(h0 - h1) < 1) return;
    box.style.height = h0 + 'px'; box.style.overflow = 'hidden';
    void box.offsetHeight;
    box.style.transition = 'height .32s cubic-bezier(.16, 1, .3, 1)';
    box.style.height = h1 + 'px';
    box._mt = setTimeout(function () { box.style.transition = ''; box.style.height = ''; box.style.overflow = ''; }, 360);
  }
  function openModal(html) {
    /* a dialog is already on screen: swap its content smoothly instead of closing it and opening another one */
    if (modalEl && modalEl.isConnected && !modalEl.classList.contains('is-closing')) {
      var body = $('.modal__body', modalEl);
      morphBox(function () { body.innerHTML = html; });
      body.classList.remove('is-in'); void body.offsetWidth; body.classList.add('is-in');
      focusFirst(modalEl);
      return modalEl;
    }
    lastFocus = document.activeElement;
    var o = document.createElement('div');
    o.className = 'modal';
    o.innerHTML = '<div class="modal__box" role="dialog" aria-modal="true" aria-labelledby="mTitle">' +
      '<button type="button" class="modal__x" data-m="close" aria-label="' + esc(ui('m.close')) + '">&times;</button><div class="modal__body">' + html + '</div></div>';
    o.addEventListener('mousedown', function (e) { if (e.target === o) closeModal(); });
    document.body.appendChild(o);
    document.body.classList.add('modal-open');
    modalEl = o;
    focusFirst(o);
    return o;
  }
  function closeModal(keepFocus) {
    if (!modalEl) return;
    var gone = modalEl; modalEl = null;
    document.body.classList.remove('modal-open');
    /* fade and shrink out, then remove (no wait when the page asks for less motion, or the dialog is replaced right away) */
    if (calm() || keepFocus === true) { gone.remove(); }
    else { gone.classList.add('is-closing'); setTimeout(function () { gone.remove(); }, 240); }
    if (!keepFocus && lastFocus && lastFocus.focus) { try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
    /* the page behind is refreshed only after the dialog is gone, so nothing heavy runs during the animation */
    if (listDirty) { listDirty = false; fetchedOnce = false; setTimeout(refresh, calm() || keepFocus === true ? 0 : 280); }
  }
  function showErr(msg) { var el = $('#mErr', modalEl); if (el) { el.textContent = msg; el.hidden = !msg; } }
  function busy(on, label) {
    if (!modalEl) return;
    $$all('button[type=submit], .modal__box input', modalEl).forEach(function (b) { b.disabled = on; });
    var sub = $('button[type=submit]', modalEl);
    if (sub) { if (on) { sub.setAttribute('data-label', sub.textContent); sub.textContent = label || ui('m.wait'); } else if (sub.getAttribute('data-label')) sub.textContent = sub.getAttribute('data-label'); }
  }
  function $$all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function demoNote() { return M.demo ? '<p class="demo-note">' + esc(ui('m.demo')) + '</p>' : ''; }
  function pwField(id, label, auto) {
    return '<label class="fld"><span>' + esc(label) + '</span><span class="pw"><input id="' + id + '" type="password" autocomplete="' + auto + '" required minlength="6">' +
      '<button type="button" class="pw__eye" data-m="eye" data-for="' + id + '" aria-label="' + esc(ui('m.show')) + '" aria-pressed="false">&#128065;</button></span></label>';
  }

  /* ---------- sign in / register ---------- */
  function signInBox(mode) {
    var up = mode === 'up';
    openModal('<h2 id="mTitle">' + esc(ui(up ? 'm.register' : 'm.signin')) + '</h2>' + demoNote() +
      '<form id="mForm" class="mform" data-mode="' + (up ? 'up' : 'in') + '" novalidate>' +
        '<label class="fld"><span>' + esc(ui('m.first')) + '</span><input id="mFirst" autocomplete="given-name" required></label>' +
        '<label class="fld"><span>' + esc(ui('m.last')) + '</span><input id="mLast" autocomplete="family-name" required></label>' +
        pwField('mPass', ui('m.pass'), up ? 'new-password' : 'current-password') +
        (up ? '<p class="hint">' + esc(ui('m.passHint')) + '</p>' : '') +
        (up ? '<label class="fld"><span>' + esc(ui('m.note')) + '</span><input id="mNote" autocomplete="off" maxlength="200"></label><p class="hint">' + esc(ui('m.noteHint')) + '</p>' : '') +
        (up && M.invite ? '<label class="fld"><span>' + esc(ui('m.code')) + '</span><input id="mCode" autocomplete="off" required></label><p class="hint">' + esc(ui('m.codeHint')) + '</p>' : '') +
        '<p class="mform__err" id="mErr" role="alert" hidden></p>' +
        '<button type="submit" class="btn">' + esc(ui(up ? 'm.register' : 'm.signin')) + '</button>' +
      '</form>' +
      '<p class="mswitch">' + esc(ui(up ? 'm.haveAcct' : 'm.noAcct')) + ' <button type="button" class="linkbtn" data-m="' + (up ? 'signin' : 'signup') + '">' + esc(ui(up ? 'm.signin' : 'm.register')) + '</button></p>');
  }
  function onAuthSubmit(form) {
    var up = form.getAttribute('data-mode') === 'up';
    var a = ($('#mFirst', form).value || '').trim(), b = ($('#mLast', form).value || '').trim(), p = $('#mPass', form).value;
    if (!a || !b) { showErr(ui('m.errName')); return; }
    if (String(p).length < 6) { showErr(ui('m.errPass')); return; }
    var name = a + ' ' + b, code = up && M.invite ? ($('#mCode', form).value || '').trim() : '';
    var note = up ? (($('#mNote', form) || {}).value || '').trim() : '';
    if (up && M.invite && !code) { showErr(ui('m.errCode')); return; }
    showErr(''); busy(true);
    var first = up ? call('register', { name: name, pass: p, code: code }) : Promise.resolve();
    first.then(function () { return call('login', { name: name, pass: p }); }).then(function (r) {
      setSession(r);
      /* a note means "I am in the group": the request goes to the admins, and the person can read everything meanwhile */
      return note ? call('askJoin', { note: note }).then(function () { S.role = 'ask'; store('rl', S.role); }, function () { /* the account exists; they can ask again later */ }) : null;
    }).then(function () {
      closeModal(); fetchedOnce = false; changed('auth'); refresh();
    }).then(null, function (e) { busy(false); showErr(e.message); });
  }

  /* ---------- account dialog ---------- */
  function accountBox() {
    var fresh = greenDot; /* the green dot is "seen" once the account dialog is opened */
    if (greenDot) { greenDot = false; store('gr', null); changed('dot'); }
    openModal('<h2 id="mTitle">' + esc(ui('m.account')) + '</h2>' + (fresh ? '<p class="mform__ok">' + esc(ui('m.dot.approvedLong')) + '</p>' : '') +
      '<p class="who">' + esc(ui('m.signedAs', { name: S.name })) + (isAdmin() ? ' <span class="tag">' + esc(ui('m.admin')) + '</span>' : isTeam() ? ' <span class="tag">' + esc(ui('m.team')) + '</span>' : S.role === 'ask' ? ' <span class="tag">' + esc(ui('m.waiting')) + '</span>' : ' <span class="tag">' + esc(ui('m.guest')) + '</span>') + '</p>' + joinLine() +
      '<form id="mPassForm" class="mform" novalidate><h3>' + esc(ui('m.change')) + '</h3>' +
        pwField('mOld', ui('m.passOld'), 'current-password') + pwField('mNew', ui('m.passNew'), 'new-password') +
        '<p class="mform__err" id="mErr" role="alert" hidden></p><p class="mform__ok" id="mOk" role="status" hidden></p>' +
        '<button type="submit" class="btn btn--sm">' + esc(ui('m.change')) + '</button></form>' +
      '<div class="mrow">' + (isAdmin() ? '<button type="button" class="btn btn--sm" data-m="members">' + esc(ui('m.members')) + (waitingCount() ? ' <span class="count">' + waitingCount() + '</span>' : '') + '</button>' : '') +
      '<button type="button" class="btn btn--sm" data-m="signout">' + esc(ui('m.signout')) + '</button></div>');
  }
  function onPassSubmit() {
    var o = $('#mOld').value, n = $('#mNew').value;
    if (String(n).length < 6) { showErr(ui('m.errPass')); return; }
    showErr(''); busy(true);
    call('changePass', { old: o, pass: n }).then(function () {
      busy(false); $('#mOld').value = ''; $('#mNew').value = '';
      var ok = $('#mOk'); if (ok) { ok.textContent = ui('m.saved'); ok.hidden = false; }
    }).then(null, function (e) { busy(false); showErr(e.message); });
  }

  /* ---------- admin: members list ---------- */
  var memUsers = null, memFlash = '';
  function paintMembers() {
    var el = $('#mList'); if (!el || !memUsers) return;
    var roster = rosterSet();
    var self = function (u) { return String(u.name).toLowerCase() === String(S.name).toLowerCase(); };
    var delBtn = function (u) { return '<button type="button" class="btn btn--sm btn--danger" data-m="del-user" data-name="' + esc(u.name) + '" data-sure="' + esc(ui('m.sure')) + '">' + esc(ui('m.delete')) + '</button>'; };
    var setBtn = function (u, role, key, cls) { return '<button type="button" class="btn btn--sm' + (cls ? ' ' + cls : '') + '" data-m="setrole" data-name="' + esc(u.name) + '" data-role="' + role + '">' + esc(ui(key)) + '</button>'; };
    var tick = function (u) { return roster[nameKey(u.name)] ? ' <span class="tick" title="' + esc(ui('m.onPeople')) + '" aria-label="' + esc(ui('m.onPeople')) + '">&#10003;</span>' : ''; };
    var flash = function (u) { return memFlash && String(u.name) === memFlash ? ' is-flash' : ''; };
    var asks = memUsers.filter(function (u) { return u.role === 'ask'; });
    var group = memUsers.filter(function (u) { return u.role === 'admin' || u.role === 'team'; });
    var guests = memUsers.filter(function (u) { return u.role !== 'admin' && u.role !== 'team' && u.role !== 'ask'; });
    var askRow = function (u) {
      return '<div class="mlist__row mlist__row--ask' + flash(u) + '"><span class="mlist__who"><span><b>' + esc(u.name) + '</b>' + tick(u) + '</span>' + (u.note ? '<small>' + esc(u.note) + '</small>' : '') + '</span>' +
        '<span class="mlist__act">' + setBtn(u, 'team', 'm.approve', 'btn--ok') + setBtn(u, 'member', 'm.decline', 'btn--ghost') + '</span></div>';
    };
    var row = function (u) {
      var adm = u.role === 'admin', team = u.role === 'team';
      var tag = adm ? ' <span class="tag">' + esc(ui('m.admin')) + '</span>' : '';
      /* admins are fixed in the backend; everybody else is either a guest or a group member */
      var roleBtn = adm ? '' : setBtn(u, team ? 'member' : 'team', team ? 'm.removeMember' : 'm.makeMember');
      return '<div class="mlist__row' + flash(u) + '"><span>' + esc(u.name) + tag + (team || adm ? '' : tick(u)) + '</span>' +
        (self(u) ? '' : '<span class="mlist__act">' + roleBtn + (adm ? '' : delBtn(u)) + '</span>') + '</div>';
    };
    var sec = function (key, n, body) { return '<h3 class="sub">' + esc(ui(key)) + ' <small>' + n + '</small></h3>' + body; };
    el.innerHTML =
      sec('m.sec.wait', asks.length, asks.length ? asks.map(askRow).join('') : '<p class="muted">' + esc(ui('m.noWait')) + '</p>') +
      sec('m.sec.group', group.length, group.map(row).join('')) +
      sec('m.sec.guest', guests.length, guests.map(row).join('') || '<p class="muted">' + esc(ui('m.lib.empty')) + '</p>');
    memFlash = '';
  }
  function membersBox() {
    memUsers = null; memFlash = '';
    openModal('<h2 id="mTitle">' + esc(ui('m.members')) + '</h2><p class="mform__err" id="mErr" role="alert" hidden></p><div id="mList" class="mlist"><p class="muted">' + esc(ui('m.wait')) + '</p></div>');
    call('users').then(function (r) {
      if (!$('#mList')) return;
      memUsers = r.users || [];
      morphBox(paintMembers);
    }).then(null, function (e) { var el = $('#mList'); if (el) el.innerHTML = '<p class="mform__err">' + esc(e.message) + '</p>'; });
  }
  /* A button that waits for the server: it shows a spinner and cannot be pressed twice. */
  function pend(btn, on) {
    if (!btn) return;
    btn.classList.toggle('is-busy', !!on); btn.disabled = !!on;
    if (on) btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy');
  }
  function userByName(n) { return (memUsers || []).filter(function (u) { return String(u.name) === String(n); })[0]; }

  /* ---------- ask to join the group ---------- */
  function joinBox() {
    openModal('<h2 id="mTitle">' + esc(ui('m.join.title')) + '</h2>' +
      '<form id="mJoinForm" class="mform" novalidate>' +
        '<p class="hint">' + esc(ui('m.join.hint')) + '</p>' +
        '<label class="fld"><span>' + esc(ui('m.join.label')) + '</span><input id="jnNote" autocomplete="off" maxlength="200"></label>' +
        '<p class="mform__err" id="mErr" role="alert" hidden></p>' +
        '<button type="submit" class="btn">' + esc(ui('m.join.send')) + '</button></form>');
  }
  function onJoinSubmit() {
    var note = ($('#jnNote').value || '').trim();
    if (!note) { showErr(ui('m.join.need')); return; }
    showErr(''); busy(true);
    call('askJoin', { note: note }).then(function () {
      S.role = isTeam() ? S.role : 'ask'; store('rl', S.role);
      closeModal(); fetchedOnce = false; changed('role'); refresh();
    }).then(null, function (e) { busy(false); showErr(e.message); });
  }

  /* two-step confirmation without browser dialogs */
  function armed(btn) {
    if (btn.getAttribute('data-armed')) return true;
    btn.setAttribute('data-armed', '1'); btn.setAttribute('data-orig', btn.textContent);
    btn.textContent = btn.getAttribute('data-sure') || ui('m.sure'); btn.classList.add('is-armed');
    setTimeout(function () {
      if (btn.isConnected && btn.getAttribute('data-armed')) { btn.removeAttribute('data-armed'); btn.textContent = btn.getAttribute('data-orig'); btn.classList.remove('is-armed'); }
    }, 3500);
    return false;
  }

  /* ---------- deleting a file, video, playlist or link ----------
     One dialog ("Delete?" / "Cancel"), then ONE click: the item leaves the page at once (fading out while the others slide into the gap), and the
     server is told in the background. Nothing on the page is reloaded. Only if the server refuses does the item come back, with a message. */
  function qa(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function itemBox(btn) { return btn && btn.closest ? btn.closest('.mpl, li, .libcard') : null; }
  function itemTitle(box) { var h = box && box.querySelector('h3, h4, b'); return h ? h.textContent.replace(/\s+/g, ' ').trim() : ''; }
  function askDelete(btn) {
    var box = itemBox(btn), kind = btn.getAttribute('data-m') === 'del-book' ? 'book' : box && box.classList.contains('weblink') ? 'link' : 'list', id = btn.getAttribute('data-id'), title = itemTitle(box);
    openModal('<h2 id="mTitle">' + esc(ui(kind === 'book' ? 'm.del.bookT' : kind === 'link' ? 'm.del.linkT' : 'm.del.listT')) + '</h2>' +
      (title ? '<p class="mdel__what">' + esc(title) + '</p>' : '') +
      '<p class="hint">' + esc(ui(kind === 'book' ? 'm.del.bookP' : kind === 'link' ? 'm.del.linkP' : 'm.del.listP')) + '</p>' +
      '<div class="mdel__act"><button type="button" class="btn" data-m="close">' + esc(ui('m.cancel')) + '</button>' +
      '<button type="button" class="btn btn--danger" data-m="del-yes" data-kind="' + kind + '" data-id="' + esc(id) + '" data-title="' + esc(title) + '">' + esc(ui('m.delete')) + '</button></div>');
    var c = $('.mdel__act .btn', modalEl); if (c) c.focus();
  }
  function slideOut(box, done) { /* fade out, close the gap smoothly, then remove */
    var parent = box.parentNode;
    if (!parent || calm() || !box.animate) { box.remove(); done(); return; }
    var sibs = Array.prototype.slice.call(parent.children).filter(function (n) { return n !== box; });
    var before = sibs.map(function (n) { return n.getBoundingClientRect(); });
    var flow = window.getComputedStyle(parent).display.indexOf('grid') < 0 && window.getComputedStyle(box).display !== 'grid'; /* list rows collapse; grid cards fade and the rest slide */
    box.style.pointerEvents = 'none'; box.style.overflow = 'hidden';
    var h = box.getBoundingClientRect().height;
    var frames = flow
      ? [{ opacity: 1, height: h + 'px' }, { opacity: 0, height: '0px', marginTop: '0px', marginBottom: '0px', paddingTop: '0px', paddingBottom: '0px', borderWidth: '0px' }]
      : [{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(.96)' }];
    var dur = flow ? 260 : 200, ended = false, a = box.animate(frames, { duration: dur, easing: 'cubic-bezier(.4, 0, .2, 1)', fill: 'forwards' });
    function finish() { /* also runs from the timer below, because a hidden tab does not play animations */
      if (ended) return; ended = true;
      box.remove();
      if (!flow) sibs.forEach(function (n, i) {
        var r = n.getBoundingClientRect(), dx = before[i].left - r.left, dy = before[i].top - r.top;
        if ((dx || dy) && n.animate) n.animate([{ transform: 'translate(' + dx + 'px, ' + dy + 'px)' }, { transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.16, 1, .3, 1)' });
      });
      done();
    }
    a.onfinish = finish; setTimeout(finish, dur + 120);
  }
  function doDelete(kind, id, title) {
    closeModal();
    var isBook = kind === 'book', arr = DB && (isBook ? DB.books : DB.lists), idx = -1, saved = null;
    if (arr) for (var i = 0; i < arr.length; i++) if (String(arr[i].id) === String(id)) { idx = i; break; }
    if (idx >= 0) { saved = arr.splice(idx, 1)[0]; store('dc', JSON.stringify(DB)); }
    var sel = '[data-m="' + (isBook ? 'del-book' : 'del-list') + '"][data-id="' + String(id).replace(/"/g, '') + '"]';
    var boxes = qa(sel).map(itemBox).filter(Boolean), left = boxes.length;
    function settled() { if (--left <= 0) changed('prune'); } /* counts and "nothing here yet" are brought up to date once the item has gone */
    if (boxes.length) boxes.forEach(function (b) { slideOut(b, settled); }); else changed('prune');
    call(isBook ? 'delBook' : 'delList', { id: id }).then(null, function (er) {
      if (saved && arr && arr.indexOf(saved) < 0) { arr.splice(Math.min(idx, arr.length), 0, saved); store('dc', JSON.stringify(DB)); } /* the server said no: bring it back */
      changed('data');
      toast(ui('m.del.failed', { t: title || '' }) + ' ' + (er && er.message ? er.message : ''), 'err');
    });
  }

  /* ---------- gating and header ---------- */
  function needsLogin(route) { return enabled && !S.tok && PROTECT.indexOf(route) >= 0; }
  function lockHtml(route) {
    var key = route === 'lectures' ? 'm.lock.lectures' : route === 'books' ? 'm.lock.books' : 'm.lock.generic';
    return '<section class="wrap section"><div class="lock"><span class="lock__ico">' + ICON_LOCK + '</span><div>' +
      '<h2>' + esc(ui('m.lockTitle')) + '</h2><p>' + esc(ui(key)) + '</p><p class="muted">' + esc(ui('m.lockNote')) + '</p>' + demoNote() +
      '<p class="lock__act"><button type="button" class="btn" data-m="signin">' + esc(ui('m.signin')) + '</button> ' +
      '<button type="button" class="btn btn--ghost" data-m="signup">' + esc(ui('m.register')) + '</button></p></div></div></section>';
  }
  function accountButton() {
    if (!enabled) return '';
    if (!S.tok) {
      return '<button type="button" class="iconbtn acct" data-m="signin" title="' + esc(ui('m.signin')) + '" aria-label="' + esc(ui('m.signin')) + '">' + ICON_USER + '</button>';
    }
    var ini = String(S.name || '?').trim().charAt(0).toUpperCase();
    var dk = dotKind(), tip = dk ? S.name + ' \u2014 ' + dotTitle(dk) : S.name;
    return '<button type="button" class="iconbtn acct acct--on" data-m="account" title="' + esc(tip) + '" aria-label="' + esc(ui('m.account') + ': ' + tip) + '"><b>' + esc(ini) + '</b>' + (dk ? '<i class="acct__dot acct__dot--' + dk + '" aria-hidden="true"></i>' : '') + '</button>';
  }

  /* ---------- library ---------- */
  /* Subjects, in the order shown. A file's subject is the digit in its title ("4::Title"). The digits 0-3 keep the
   * meaning they had on the older site (0 vectors, 1 mechanics, 2 relativity, 3 other), so files uploaded there still sort
   * correctly; 4-7 are the newer subjects. */
  var SUBJ = ['vt', 'mech', 'em', 'gr', 'qm', 'math', 'bh'];
  var CODE = { vt: 0, mech: 1, gr: 2, em: 4, qm: 5, math: 6, bh: 7 };
  var KEY = ['vt', 'mech', 'gr', 'other', 'em', 'qm', 'math', 'bh'];
  var curSub = 'gr';
  var CG = [[/tenzor|vektor|vector|tensor|тензор|вектор/i, 0], [/mexanika|mechanic|lagranj|gamilton|механик/i, 1], [/nisbiylik|relativ|gravit|einstein|относительн/i, 2],
    [/elektro|electro|maksvell|maxwell|электро|максвелл/i, 4], [/kvant|quantum|квант/i, 5], [/matematik|mathemat|математ/i, 6], [/qora tuynuk|black hole|lensing|linzalan|shadow|чёрн|черн|линзир/i, 7]];
  function codeOf(d) { d = +d; return d >= 0 && d <= 7 ? d : 3; }
  function subjName(k) { return k === 'other' ? ui('m.lib.cat3') : ui('books.tab.' + k); }
  function parseBook(x) {
    var m = /^(\d)::([\s\S]*)$/.exec(x.title || '');
    if (m) return { c: codeOf(m[1]), ti: m[2] };
    var g = null, hay = (x.title || '') + ' ' + (x.author || '');
    CG.forEach(function (r) { if (!g && r[0].test(hay)) g = r; });
    return { c: g ? g[1] : 3, ti: x.title || '' };
  }
  function isStub(fileId) { return M.demo || /^demo/.test(String(fileId)); }
  function driveView(id) { return 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/view'; }
  function driveDl(id) { return 'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(id); }
  function libCover(b) {
    var img = isStub(b.fileId) ? '' : '<img class="cover__img" data-cover loading="lazy" referrerpolicy="no-referrer" alt="" src="https://drive.google.com/thumbnail?id=' + encodeURIComponent(b.fileId) + '&amp;sz=w480">';
    return '<span class="cover cover--' + b.s + '" aria-hidden="true"><span class="cover__tile"><b>' + esc(b.ti) + '</b>' + (b.author ? '<small>' + esc(b.author) + '</small>' : '') + '</span>' + img + '</span>';
  }
  function libCard(b) {
    var stub = isStub(b.fileId);
    var cover = stub ? libCover(b) : '<a class="cover-link" target="_blank" rel="noopener noreferrer" href="' + driveView(b.fileId) + '" tabindex="-1">' + libCover(b) + '</a>';
    var actions = stub ? '' : '<a class="btn btn--sm" target="_blank" rel="noopener noreferrer" href="' + driveView(b.fileId) + '">' + esc(ui('m.lib.open')) + '</a>' +
      '<a class="btn btn--sm" href="' + driveDl(b.fileId) + '">' + esc(ui('m.lib.download')) + '</a>';
    if (b.mine && isTeam()) actions += '<button type="button" class="btn btn--sm btn--danger" data-m="del-book" data-id="' + esc(b.id) + '">' + esc(ui('m.delete')) + '</button>';
    return '<article class="libcard" data-fid="' + esc(b.id) + '">' + cover + '<div class="libcard__body"><h4>' + esc(b.ti) + '</h4>' +
      (b.author ? '<p class="by">' + esc(b.author) + '</p>' : '') +
      (b.by ? '<p class="muted small">' + esc(ui('m.lib.addedBy', { name: b.by })) + '</p>' : '') +
      '<div class="libcard__act">' + actions + '</div></div></article>';
  }

  /* ---------- search: Cyrillic and Latin find each other ----------
   * fold() turns any text (Uzbek or Russian Cyrillic, old or new Uzbek Latin, English) into one rough
   * Latin "skeleton": the same word typed in either script gives the same skeleton, so a Cyrillic query
   * finds Latin titles and the other way round. Letters that are written differently in different
   * spellings are merged (x/h, q/k, y/i, w/v, o' and o, g' and g, sh and s, double letters). */
  var CYR = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'o', 'ж': 'j', 'з': 'z', 'и': 'i', 'й': 'y',
    'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f',
    'х': 'h', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'sh', 'ъ': '', 'ы': 'i', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya',
    'ў': 'o', 'қ': 'q', 'ғ': 'g', 'ҳ': 'h', 'і': 'i', 'ї': 'i', 'є': 'e', 'ґ': 'g', 'ә': 'a', 'ө': 'o', 'ү': 'u', 'ұ': 'u', 'ң': 'n', 'җ': 'j'
  };
  function fold(s) {
    var x = String(s == null ? '' : s).toLowerCase();
    x = x.replace(/[\u0400-\u04ff]/g, function (c) { return CYR.hasOwnProperty(c) ? CYR[c] : c; });
    x = x.replace(/[\u02bb\u02bc'\u2018\u2019`\u00b4]/g, '')            /* o' g' -> o g, and every apostrophe */
         .replace(/ş/g, 'sh').replace(/ç/g, 'ch').replace(/ö/g, 'o').replace(/ğ/g, 'g').replace(/ı/g, 'i');
    try { x = x.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { /* very old browser: keep accents */ }
    x = x.replace(/sh/g, 's').replace(/ch/g, '\u010d').replace(/ts/g, '\u02a6').replace(/kh/g, 'h').replace(/zh/g, 'j')
         .replace(/c/g, 'k').replace(/x/g, 'h').replace(/q/g, 'k').replace(/w/g, 'v').replace(/y/g, 'i')
         .replace(/([a-z\u010d\u02a6])\1+/g, '$1');
    return x.replace(/[^a-z0-9\u010d\u02a6\u0370-\uffff]+/g, ' ').replace(/^ | $/g, '');
  }
  function foldTokens(q) { var f = fold(q); return f ? f.split(' ') : []; }
  function libItems() {
    return ((DB && DB.books) || []).map(function (x) { var p = parseBook(x); return { id: x.id, fileId: x.fileId, author: x.author, by: x.by, mine: x.mine, c: p.c, s: KEY[p.c], ti: p.ti }; });
  }
  /* Without a search the chosen subject is shown. A search looks in every subject, because a book may have been filed elsewhere. */
  function libGrid() {
    var qs = foldTokens(libQ);
    var items = libItems().filter(function (b) {
      var hay = fold(b.ti + ' ' + (b.author || ''));
      return qs.every(function (w) { return hay.indexOf(w) >= 0; });
    });
    if (!qs.length) {
      var one = items.filter(function (b) { return b.s === curSub; });
      return one.length ? '<div class="libgrid">' + one.map(libCard).join('') + '</div>' : '<p class="muted">' + esc(ui('m.lib.emptySub')) + '</p>';
    }
    var html = SUBJ.concat('other').map(function (k) {
      var r = items.filter(function (b) { return b.s === k; });
      return r.length ? '<h3 class="cat">' + esc(subjName(k)) + ' <small>' + r.length + '</small></h3><div class="libgrid">' + r.map(libCard).join('') + '</div>' : '';
    }).join('');
    return html || '<p class="muted">' + esc(ui('m.lib.empty')) + '</p>';
  }
  function libraryHtml() {
    if (!S.tok) return lockHtml('books');
    var body;
    if (dbState === 'err' && !DB) body = '<p class="mform__err">' + esc(dbErr) + '</p><p><button type="button" class="btn btn--sm" data-m="retry">' + esc(ui('m.lib.retry')) + '</button></p>';
    else if (!DB) body = '<p class="muted">' + esc(ui('m.lib.loading')) + '</p>';
    else body = libGrid();
    return '<div class="lib"><p class="muted lib__intro">' + esc(ui('m.lib.intro')) + '</p>' + joinLine() + demoNote() +
      '<div class="lib__bar"><label class="sr" for="libQ">' + esc(ui('m.lib.search')) + '</label>' +
      '<input id="libQ" class="search" type="search" autocomplete="off" placeholder="' + esc(ui('m.lib.search')) + '" value="' + esc(libQ) + '">' +
      (isTeam() ? '<button type="button" class="btn btn--sm" data-m="upload">' + esc(ui('m.lib.upload')) + '</button>' : '') + '</div>' +
      '<div id="libGrid">' + body + '</div></div>';
  }

  /* ---------- upload ---------- */
  var UPQ = [];
  function uploadBox() {
    openModal('<h2 id="mTitle">' + esc(ui('m.lib.upload')) + '</h2>' + demoNote() +
      '<p class="hint rights">' + esc(ui('m.rights')) + '</p>' +
      '<form id="mUpForm" class="mform" novalidate>' +
        '<label class="fld"><span>' + esc(ui('m.lib.fTitle')) + '</span><input id="upTitle" autocomplete="off"></label>' +
        '<label class="fld"><span>' + esc(ui('m.lib.fAuthor')) + '</span><input id="upAuthor" autocomplete="off"></label>' +
        '<label class="fld"><span>' + esc(ui('m.lib.fCat')) + '</span><select id="upCat">' + SUBJ.map(function (k) { return '<option value="' + CODE[k] + '"' + (k === curSub ? ' selected' : '') + '>' + esc(subjName(k)) + '</option>'; }).join('') + '</select></label>' +
        '<label class="fld"><span>' + esc(ui('m.lib.fFiles')) + '</span><input id="upFiles" type="file" multiple accept=".pdf,application/pdf"></label>' +
        '<p class="hint">' + esc(ui('m.up.rule', { n: Math.round(MAX_PDF / 1048576) })) + '</p>' +
        '<p class="small up__pick" id="upPick" aria-live="polite"></p>' +
        '<p class="mform__err" id="mErr" role="alert" hidden></p>' +
        '<div id="upList" class="uplist" aria-live="polite"></div>' +
        '<button type="submit" class="btn">' + esc(ui('m.lib.go')) + '</button></form>');
    paintUploads();
  }
  function mb(n) { return (n / 1048576).toFixed(1); }
  /* A small panel in the corner that follows the uploads even when the dialog is closed. */
  var dockTimer = 0;
  function paintDock() {
    var d = document.getElementById('upDock');
    if (!UPQ.length) { if (d) d.remove(); return; }
    if (!d) {
      d = document.createElement('div'); d.id = 'upDock'; d.className = 'updock'; d.setAttribute('role', 'status'); d.setAttribute('aria-live', 'polite');
      document.body.appendChild(d);
    }
    var real = UPQ.filter(function (u) { return !u.skip; }); /* files refused on the page (wrong type) are listed but are not part of the progress */
    var total = real.length, ok = real.filter(function (u) { return u.st === 'ok'; }).length, bad = UPQ.filter(function (u) { return u.st === 'err'; }).length;
    var badReal = real.filter(function (u) { return u.st === 'err'; }).length;
    var running = UPQ.some(function (u) { return u.st === 'run' || u.st === 'wait'; });
    var size = 0, done = 0;
    real.forEach(function (u) { size += u.size || 1; done += u.st === 'ok' ? (u.size || 1) : Math.min(u.done || 0, u.size || 1); });
    var pct = size ? Math.round(done / size * 100) : 100;
    var head = running ? ui('m.up.run', { n: Math.min(total, ok + badReal + 1), t: total }) + ' &middot; ' + pct + '%' : bad ? '&#9888; ' + esc(ui('m.up.err')) : '&#10003; ' + esc(ui('m.up.done'));
    d.className = 'updock' + (bad && !running ? ' updock--bad' : '') + (!running && !bad ? ' updock--ok' : '');
    d.innerHTML = '<div class="updock__row"><b>' + head + '</b>' +
      '<button type="button" class="linkbtn" data-m="upopen">' + esc(ui('m.up.details')) + '</button>' +
      (running ? '<button type="button" class="linkbtn" data-m="upcancel-all">' + esc(ui('m.up.cancelAll')) + '</button>' : '') +
      (running ? '' : '<button type="button" class="updock__x" data-m="updock-x" aria-label="' + esc(ui('m.close')) + '">&times;</button>') + '</div>' +
      '<div class="up__bar"><i style="width:' + (running ? pct : 100) + '%"' + (bad && !running ? ' class="bad"' : '') + '></i></div>';
    clearTimeout(dockTimer);
    if (!running && !bad) dockTimer = setTimeout(function () { var x = document.getElementById('upDock'); if (x && !UPQ.some(function (u) { return u.st === 'run' || u.st === 'wait'; })) { UPQ = []; x.remove(); } }, 7000);
  }
  function eta(u) {
    if (!u.sp || u.st !== 'run' || u.waiting || u.retrying) return '';
    var left = Math.max(0, (u.size - u.done) / u.sp), un = String(ui('m.up.units')).split('|'), t;
    if (left < 90) t = Math.max(1, Math.round(left)) + ' ' + un[0]; else if (left < 5400) t = Math.round(left / 60) + ' ' + un[1]; else t = (left / 3600).toFixed(1) + ' ' + un[2];
    return ' &middot; ' + (u.sp / 1048576).toFixed(1) + ' ' + esc(ui('m.up.mbs')) + ' &middot; ' + esc(ui('m.up.left', { t: t }));
  }
  function paintUploads() {
    paintDock();
    var el = $('#upList'); if (!el) return;
    el.innerHTML = UPQ.map(function (u, i) {
      var pct = u.size ? Math.round(u.done / u.size * 100) : 100, live = u.st === 'run' || u.st === 'wait';
      var tx = u.st === 'err' ? '&#9888; ' + esc(u.msg) : u.st === 'ok' ? '&#10003; ' + mb(u.size) + ' MB' : u.st === 'wait' ? mb(u.size) + ' MB &middot; ' + esc(ui('m.up.queued')) :
        u.waiting ? esc(ui('m.up.offline')) : u.retrying ? esc(ui('m.up.retrying', { n: u.retrying })) : mb(u.done) + ' / ' + mb(u.size) + ' MB &middot; ' + pct + '%' + eta(u);
      var act = live ? '<button type="button" class="up__x" data-m="upcancel" data-i="' + i + '" aria-label="' + esc(ui('m.up.cancel') + ': ' + u.name) + '" title="' + esc(ui('m.up.cancel')) + '">&times;</button>' :
        u.st === 'err' && !u.skip ? '<button type="button" class="linkbtn up__retry" data-m="upretry" data-i="' + i + '">' + esc(ui('m.up.retry')) + '</button>' : '';
      return '<div class="up' + (u.st === 'err' ? ' up--bad' : '') + '"><span>' + esc(u.name) + '</span><b>' + tx + '</b>' + act + '<div class="up__bar"><i style="width:' + (u.st === 'ok' ? 100 : pct) + '%"' + (u.st === 'err' ? ' class="bad"' : '') + '></i></div></div>';
    }).join('');
  }
  function toB64(blob) {
    return new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(String(r.result).split(',')[1] || ''); }; r.onerror = rej; r.readAsDataURL(blob); });
  }
  function retry(fn, n) {
    return fn().then(null, function (e) { if (n > 0 && S.tok && e && e.net) return retry(fn, n - 1); throw e; }); /* only connection problems are worth retrying */
  }
  /* ---- PDF rules (the backend checks the same things again) ---- */
  function pdfReason(f) { /* quick check by name, type and size; '' when it looks fine */
    if (!/\.pdf$/i.test(String(f.name || '')) || (f.type && f.type !== 'application/pdf' && f.type !== 'application/x-pdf')) return ui('m.up.notPdf');
    if (!f.size) return ui('m.up.empty');
    if (f.size > MAX_PDF) return ui('m.up.big', { n: Math.round(MAX_PDF / 1048576) });
    return '';
  }
  function readHead(f) { /* the first KB of the file as text, to confirm it starts like a PDF */
    return new Promise(function (res) {
      try { var r = new FileReader(); r.onload = function () { res(String(r.result || '')); }; r.onerror = function () { res(''); }; r.readAsBinaryString(f.slice(0, 1024)); } catch (e) { res(''); }
    });
  }
  function checkFile(f) { /* resolves with a reason when the file must not be uploaded, '' when it is a real PDF */
    var why = pdfReason(f);
    if (why) return Promise.resolve(why);
    return readHead(f).then(function (h) { return h.indexOf('%PDF-') >= 0 ? '' : ui('m.up.fake'); });
  }
  var pickRun = 0;
  function paintPick() { /* what the person has chosen, checked at once (name, type, size and then the inside), before pressing the button */
    var el = $('#upPick'), inp = $('#upFiles'); if (!el || !inp) return;
    var fs = Array.prototype.slice.call(inp.files || []), run = ++pickRun;
    if (!fs.length) { el.innerHTML = ''; el.className = 'small up__pick'; return; }
    function paint(why) {
      var bad = fs.filter(function (f, i) { return why[i]; }), ok = fs.filter(function (f, i) { return !why[i]; }), sz = 0;
      ok.forEach(function (f) { sz += f.size; });
      el.className = 'small up__pick';
      el.innerHTML = (ok.length ? '<div>&#10003; ' + esc(ui('m.up.picked', { n: ok.length, s: mb(sz) })) + '</div>' : '') +
        fs.map(function (f, i) { return why[i] ? '<div class="up__bad">&#9888; ' + esc(f.name) + ': ' + esc(why[i]) + '</div>' : ''; }).join('');
    }
    paint(fs.map(pdfReason));
    Promise.all(fs.map(checkFile)).then(function (why) { if (run === pickRun && $('#upPick') === el) paint(why); });
  }

  /* ---- Browser -> Drive directly (real progress). The Apps Script only opens the session and records the book afterwards.
     It survives bad connections: every 8 MB piece is retried with growing pauses, after a break Drive is asked how much it already has,
     and when the connection is gone the upload waits for it to come back. If Drive cannot be reached at all from this browser, it falls
     back to the old way (pieces through Apps Script). ---- */
  var DIRECT_CH = 8388608; /* 8 MB = 32 x 256 KB (Drive wants multiples of 256 KB) */
  var directBroken = 0, paintAt = 0, paintTimer = 0;
  function directOff() { return directBroken && Date.now() - directBroken < 300000; } /* after a failure the other way is used for 5 minutes, then Drive is tried again */
  function paintSoon() { /* progress events fire many times a second: repaint at most ~5 times a second */
    var now = Date.now();
    if (now - paintAt >= 200) { paintAt = now; paintUploads(); return; }
    if (!paintTimer) paintTimer = setTimeout(function () { paintTimer = 0; paintAt = Date.now(); paintUploads(); }, 200);
  }
  function directFail(why, blocked) { var e = new Error(why); e.direct = true; e.blocked = !!blocked; return e; }
  function cancelled() { var e = new Error(ui('m.up.cancelled')); e.cancelled = true; return e; }
  function nap(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function whenOnline(u) { /* wait (up to 10 minutes) until the connection is back */
    return new Promise(function (res) {
      if (navigator.onLine !== false) { res(); return; }
      u.waiting = true; paintSoon();
      var t0 = Date.now(), iv = setInterval(function () {
        if (navigator.onLine !== false || u.cancel || Date.now() - t0 > 600000) { clearInterval(iv); u.waiting = false; res(); }
      }, 1000);
    });
  }
  function speed(u) { /* smoothed upload speed, for "MB/s" and "time left" */
    var now = Date.now();
    if (!u.lt) { u.lt = now; u.ld = u.done; return; }
    var dt = (now - u.lt) / 1000;
    if (dt >= 0.6 && u.done >= u.ld) { var v = (u.done - u.ld) / dt; u.sp = u.sp ? u.sp * 0.7 + v * 0.3 : v; u.lt = now; u.ld = u.done; }
  }
  function xhrPut(u, session, body, range, onLoaded) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest(); u.xhr = x;
      x.open('PUT', session);
      x.setRequestHeader('Content-Range', range);
      x.timeout = 600000; /* ten minutes for one piece: slow connections are fine */
      if (onLoaded) x.upload.onprogress = function (e) { if (e.lengthComputable) onLoaded(e.loaded); };
      x.onload = function () { u.xhr = null; var rg = null; try { rg = x.getResponseHeader('Range'); } catch (e) { rg = null; } resolve({ status: x.status, text: x.responseText, range: rg }); };
      x.onerror = function () { u.xhr = null; reject(directFail('network error', true)); };
      x.ontimeout = function () { u.xhr = null; reject(directFail('timed out')); };
      x.onabort = function () { u.xhr = null; reject(cancelled()); };
      x.send(body);
    });
  }
  function fileIdOf(text) {
    var meta; try { meta = JSON.parse(text); } catch (e) { throw directFail('bad response'); }
    if (!meta || !meta.id) throw directFail('no file id');
    return meta.id;
  }
  function sessionStatus(u, session, total) { /* ask Drive how much of the file it already holds */
    return xhrPut(u, session, null, 'bytes */' + total).then(function (r) {
      if (r.status === 200 || r.status === 201) return { done: true, id: fileIdOf(r.text) };
      if (r.status === 308) { var m = /bytes=0-(\d+)/.exec(r.range || ''); return m ? { pos: +m[1] + 1 } : {}; } /* the header is not readable: keep the last confirmed point */
      if (r.status === 404 || r.status === 410) { var e = directFail('Drive session expired'); e.restart = true; throw e; }
      throw directFail('status ' + r.status);
    });
  }
  function sendChunk(u, session, pos0, total) { /* one piece, with retries; resolves { id } when Drive has the whole file, else { pos } */
    var pos = pos0, fails = 0;
    function go() {
      if (u.cancel) return Promise.reject(cancelled());
      var end = Math.min(pos + DIRECT_CH, total), base = pos;
      return whenOnline(u).then(function () {
        u.retrying = 0;
        return xhrPut(u, session, u.f.slice(pos, end), 'bytes ' + pos + '-' + (end - 1) + '/' + total, function (loaded) { u.done = Math.min(total, base + loaded); speed(u); paintSoon(); });
      }).then(function (res) {
        if (res.status === 200 || res.status === 201) return { id: fileIdOf(res.text) };
        if (res.status === 308) { var m = /bytes=0-(\d+)/.exec(res.range || ''); return { pos: m ? +m[1] + 1 : end }; }
        if (res.status === 404 || res.status === 410) { var e = directFail('Drive session expired'); e.restart = true; throw e; }
        throw directFail('Drive answered ' + res.status);
      }).then(null, function (e) {
        if (u.cancel) throw cancelled();
        if (!e || e.cancelled || e.restart || !e.direct) throw e;
        fails++;
        if (fails > 6 || (pos0 === 0 && e.blocked && fails >= 2)) throw e; /* a blocked first piece means the browser cannot reach Drive at all */
        u.retrying = fails; paintSoon();
        return nap(Math.min(30000, 1000 * Math.pow(2, fails - 1))).then(function () { return whenOnline(u); }).then(function () {
          return sessionStatus(u, session, total).then(function (st) {
            if (st.done) return { id: st.id };
            if (typeof st.pos === 'number') pos = st.pos;
            return go();
          }, function (e2) { if (e2 && (e2.cancelled || e2.restart)) throw e2; return go(); });
        });
      });
    }
    return go();
  }
  function uploadDirect(u, session) {
    var total = u.f.size;
    function loop(pos) {
      if (u.cancel) return Promise.reject(cancelled());
      return sendChunk(u, session, pos, total).then(function (r) {
        if (r.id) return r.id;
        u.done = r.pos; speed(u); paintSoon();
        if (r.pos >= total) throw directFail('upload not confirmed');
        return loop(r.pos);
      });
    }
    return loop(0);
  }
  function uploadFile(u) {
    var title = u.cat + '::' + ((u.one && u.title) || u.name.replace(/\.[^.]+$/, ''));
    u.t0 = u.t0 || Date.now();
    /* fallback: pieces through Apps Script */
    function viaScript(r) {
      var pos = 0; u.done = 0; u.retrying = 0;
      function part() {
        if (u.cancel) throw cancelled();
        var end = Math.min(pos + CH, u.f.size);
        return toB64(u.f.slice(pos, end)).then(function (data) {
          return retry(function () { return call('upPart', { url: r.url, start: pos, size: u.f.size, b64: data, title: title, author: u.author }, 300000); }, 3);
        }).then(function (resp) { pos = end; u.done = pos; speed(u); paintSoon(); if (pos < u.f.size) return part(); return resp; });
      }
      return part();
    }
    var q = { fileName: u.name, mime: 'application/pdf', size: u.f.size };
    if (!M.demo && !directOff()) q.origin = location.origin;
    return retry(function () { return call('upStart', q); }, 2).then(function (r) {
      if (M.demo) return call('upPart', { url: r.url, start: 0, size: u.f.size, b64: '', title: title, author: u.author });
      if (r.direct && !directOff()) {
        return uploadDirect(u, r.url).then(function (id) {
          u.fileId = id; u.done = u.size; u.retrying = 0; paintUploads();
          return retry(function () { return call('upDone', { fileId: id, fileName: u.name, title: title, author: u.author }, 120000); }, 3);
        }, function (e) {
          if (e && e.restart && !u.restarted) { u.restarted = true; u.done = 0; return uploadFile(u); } /* Drive dropped the session: begin again with a new one */
          if (!e || !e.direct) throw e;
          if (e.blocked) directBroken = Date.now(); /* the browser cannot reach Drive: the other way from now on */
          u.done = 0; u.retrying = 0; paintUploads();
          if (window.console) console.warn('Direct upload failed, using the fallback:', e.message);
          return call('upStart', { fileName: u.name, mime: 'application/pdf', size: u.f.size }).then(viaScript);
        });
      }
      if (!r.direct) directBroken = Date.now();
      return viaScript(r);
    });
  }
  var upBatchErr = false;
  /* Close the upload dialog (whatever dialog is open is the upload one while a batch runs). */
  function closeUploadDialog() {
    try {
      if (modalEl && (modalEl.querySelector('#mUpForm') || modalEl.querySelector('#upList'))) closeModal();
    } catch (e) {
      /* last resort: remove the overlay directly so the page is never left locked */
      var m = document.querySelector('.modal'); if (m) m.remove();
      modalEl = null; document.body.classList.remove('modal-open');
    }
  }
  function endBatch() {
    if (!uploading) return;
    uploading = false;
    var fresh = UPQ.filter(function (x) { return x.st === 'ok' && !x.shown; });
    /* everything uploaded: close the dialog by itself first (it stays open when a file failed, so the error can be read) */
    var closing = !upBatchErr && !UPQ.some(function (x) { return x.st === 'err'; });
    if (closing) closeUploadDialog();
    try { paintDock(); } catch (e) { if (window.console) console.error(e); }
    try { if (fresh[0]) { curSub = KEY[codeOf(fresh[0].cat)]; out.onSubject(curSub); } } catch (e) { /* ignore */ }
    if (!fresh.length || !DB || !S.tok) { fetchedOnce = false; try { refresh(); } catch (e) { if (window.console) console.error(e); } return; }
    /* the new files go into the list we already have, and slide into the page once the dialog is gone; the server is asked quietly afterwards */
    var recs = fresh.map(function (x) { x.shown = true; return bookRec(x); });
    setTimeout(function () { showNew('book', recs); }, closing && !calm() ? 300 : 0);
  }
  function bookRec(u) { /* the record the server stored (it sends it back); if an older backend does not, a temporary one that the quiet check replaces */
    var r = u.resp && u.resp.rec, title = u.cat + '::' + ((u.one && u.title) || u.name.replace(/\.[^.]+$/, ''));
    return r && r.id ? { id: r.id, title: r.title, author: r.author || '', fileId: r.fileId, by: r.by || S.name, mine: true, temp: false } :
      { id: 'tmp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: title, author: u.author || '', fileId: u.fileId || '', by: S.name, mine: true, temp: true };
  }
  function listRec(resp, title, pl) {
    var r = resp && resp.rec;
    return r && r.id ? { id: r.id, title: r.title, pl: r.pl, by: r.by || S.name, mine: true, temp: false } :
      { id: 'tmp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: title, pl: pl, by: S.name, mine: true, temp: true };
  }
  /* ---------- a new item appears: it is added to the data we hold, the page repaints at once, and the new item grows / fades in
     while the others slide aside. Then the server is asked quietly; the page is redrawn only if the server's list really differs. ---------- */
  function showNew(kind, recs) {
    if (!DB) { fetchedOnce = false; refresh(); return; }
    var arr = kind === 'book' ? (DB.books = DB.books || []) : (DB.lists = DB.lists || []), ids = [], temp = false;
    recs.forEach(function (r) {
      for (var i = 0; i < arr.length; i++) if (String(arr[i].id) === String(r.id)) return;
      if (r.temp) temp = true;
      arr.push({ id: r.id, title: r.title, author: r.author, fileId: r.fileId, pl: r.pl, by: r.by, mine: true }); ids.push(r.id);
    });
    store('dc', JSON.stringify(DB));
    changed('add', ids);
    quietRefresh(temp ? 600 : 2500);
  }
  function sameIds(a, b) {
    a = (a || []).map(function (x) { return String(x.id); }).sort().join(','); b = (b || []).map(function (x) { return String(x.id); }).sort().join(',');
    return a === b;
  }
  function quietRefresh(delay) {
    setTimeout(function () {
      if (!S.tok || dbState === 'loading') return;
      call('data').then(function (r) {
        if (!r || !S.tok) return;
        if (r.role && r.role !== S.role) { fetchedOnce = false; refresh(); return; }
        var same = DB && sameIds(DB.books, r.books) && sameIds(DB.lists, r.lists);
        DB = r; store('dc', JSON.stringify(r));
        if (!same) { try { out.onData(r); } catch (e) { /* ignore */ } changed('data'); } /* somebody else added or removed something: show it */
      }, function () { /* the next normal load will catch up */ });
    }, delay);
  }
  function snapshot() { var m = {}; qa('[data-fid]').forEach(function (n) { m[n.getAttribute('data-fid')] = n.getBoundingClientRect(); }); return m; }
  function reveal(snap, ids) { /* new items fade / grow in, the others slide to their new places */
    ids = ids || []; snap = snap || {};
    var first = null, k = 0, quiet = calm();
    qa('[data-fid]').forEach(function (n) {
      var id = n.getAttribute('data-fid'), isNew = ids.indexOf(id) >= 0, grid = n.parentNode && window.getComputedStyle(n.parentNode).display.indexOf('grid') >= 0;
      if (isNew) {
        if (!first) first = n;
        n.classList.add('is-new'); setTimeout(function () { n.classList.remove('is-new'); }, 2600);
        if (quiet || !n.animate) return;
        var delay = (k++) * 90;
        if (grid) { n.animate([{ opacity: 0, transform: 'translateY(10px) scale(.95)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: delay, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'backwards' }); return; }
        var h = n.getBoundingClientRect().height, gone = false;
        n.style.overflow = 'hidden';
        var a = n.animate([{ opacity: 0, height: '0px', marginTop: '0px', marginBottom: '0px', paddingTop: '0px', paddingBottom: '0px' }, { opacity: 1, height: h + 'px' }], { duration: 340, delay: delay, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'backwards' });
        var fin = function () { if (!gone) { gone = true; n.style.overflow = ''; } };
        a.onfinish = fin; setTimeout(fin, 340 + delay + 150);
      } else if (grid && snap[id] && !quiet && n.animate) {
        var r = n.getBoundingClientRect(), dx = snap[id].left - r.left, dy = snap[id].top - r.top;
        if (dx || dy) n.animate([{ transform: 'translate(' + dx + 'px, ' + dy + 'px)' }, { transform: 'none' }], { duration: 380, easing: 'cubic-bezier(.16, 1, .3, 1)' });
      }
    });
    if (first && first.getBoundingClientRect) { /* bring it into view if it landed off screen */
      var b = first.getBoundingClientRect();
      if (b.top < 72 || b.bottom > (window.innerHeight || 700) - 24) { try { first.scrollIntoView({ behavior: quiet ? 'auto' : 'smooth', block: 'center' }); } catch (e) { /* ignore */ } }
    }
  }
  function startOne(u) {
    u.st = 'run'; u.cancel = false; u.msg = '';
    try { paintUploads(); } catch (e) { /* ignore */ }
    uploadFile(u).then(function (resp) {
      u.resp = resp; u.st = 'ok'; u.done = u.size; u.retrying = 0;
    }, function (e) {
      if (e && e.cancelled) { UPQ = UPQ.filter(function (x) { return x !== u; }); return; }
      u.st = 'err'; u.msg = (e && e.message) || String(e); u.retrying = 0; upBatchErr = true;
    }).then(function () {
      try { paintUploads(); } catch (e) { /* ignore */ }
      pump();
    });
  }
  function pump() { /* keep up to UP_PAR files going; when nothing runs and nothing waits, the batch is over */
    var active = UPQ.filter(function (x) { return x.st === 'run'; }).length;
    while (active < UP_PAR) {
      var u = UPQ.filter(function (x) { return x.st === 'wait'; })[0];
      if (!u) break;
      startOne(u); active++;
    }
    if (!active) endBatch();
  }
  function runUploads() {
    if (!uploading) { uploading = true; upBatchErr = false; }
    pump();
  }
  function cancelUpload(u) {
    if (!u) return;
    if (u.st === 'wait') { UPQ = UPQ.filter(function (x) { return x !== u; }); paintUploads(); if (!UPQ.some(function (x) { return x.st === 'run' || x.st === 'wait'; })) endBatch(); return; }
    if (u.st === 'run') { u.cancel = true; if (u.xhr) { try { u.xhr.abort(); } catch (e) { /* ignore */ } } }
  }
  function onUploadSubmit() {
    var files = Array.prototype.slice.call($('#upFiles').files || []);
    if (!files.length) { showErr(ui('m.lib.pick')); return; }
    showErr(''); busy(true);
    var meta = { title: ($('#upTitle').value || '').trim(), author: ($('#upAuthor').value || '').trim(), cat: $('#upCat').value };
    Promise.all(files.map(checkFile)).then(function (why) {
      var good = files.filter(function (f, i) { return !why[i]; });
      meta.one = good.length === 1;
      var items = files.map(function (f, i) {
        return why[i] ? { f: f, name: f.name, size: f.size, done: 0, st: 'err', skip: true, msg: why[i] } :
          { f: f, name: f.name, size: f.size, done: 0, st: 'wait', title: meta.title, author: meta.author, cat: meta.cat, one: meta.one };
      });
      UPQ = UPQ.filter(function (u) { return u.st === 'run' || u.st === 'wait'; }).concat(items);
      busy(false); var inp = $('#upFiles'); if (inp) inp.value = ''; paintPick(); paintUploads();
      if (good.length) runUploads();
    });
  }
  window.addEventListener('beforeunload', function (e) { if (uploading) { e.preventDefault(); e.returnValue = ''; } });

  /* ---------- shared playlists (lectures page) ---------- */
  /* Only YouTube videos and playlists are accepted here: a link on youtube.com / youtu.be, or a bare video id (11 characters) or playlist id.
     A bare video id is then checked with YouTube itself (ytInfo), so a random word cannot be added as a "video". */
  var RE_PLID = /^(PL|UU|FL|OL|LL|RD)[\w-]{10,64}$/;
  function parseYT(u) {
    u = String(u || '').trim(); if (!u) return '';
    if (/^[\w-]{11}$/.test(u)) return 'v:' + u;
    if (RE_PLID.test(u)) return u;
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    var host; try { host = new URL(u).hostname.toLowerCase().replace(/^(www|m|music)\./, ''); } catch (e) { return ''; }
    if (host !== 'youtube.com' && host !== 'youtu.be' && host !== 'youtube-nocookie.com') return '';
    var l = u.match(/[?&]list=((?:PL|UU|FL|OL|LL|RD)[\w-]{10,64})(?![\w-])/);
    if (l) return l[1];
    var v = u.match(/(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([\w-]{11})(?![\w-])/);
    return v ? 'v:' + v[1] : '';
  }
  function ytUrl(pl) { return String(pl).indexOf('v:') === 0 ? 'https://www.youtube.com/watch?v=' + pl.slice(2) : 'https://www.youtube.com/playlist?list=' + pl; }
  /* Asks YouTube about the video / playlist. state: 'ok' (title and picture), 'gone' (not found or private), 'blocked' (cannot be played on other
     sites) or 'unknown' (YouTube did not answer: the link is accepted anyway). */
  function ytInfo(pl) {
    if (M.demo) return Promise.resolve({ state: 'unknown', title: '' });
    return new Promise(function (resolve) {
      var done = false, to = setTimeout(function () { fin({ state: 'unknown', title: '' }); }, 6000);
      function fin(o) { if (!done) { done = true; clearTimeout(to); resolve(o); } }
      try {
        fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(ytUrl(pl))).then(function (r) {
          if (r.status === 404 || r.status === 400) { fin({ state: 'gone' }); return null; }
          if (r.status === 401 || r.status === 403) { fin({ state: 'blocked' }); return null; }
          return r.json();
        }).then(function (j) { if (j) fin({ state: 'ok', title: j.title || '', thumb: j.thumbnail_url || '' }); }, function () { fin({ state: 'unknown', title: '' }); });
      } catch (e) { fin({ state: 'unknown', title: '' }); }
    });
  }
  function allLists() { return (DB && DB.lists) || []; }
  /* The sheet has one table for shared entries. Rows whose link starts with "u:" are web links for the Books page; the rest are YouTube items. */
  function lists() { return allLists().filter(function (x) { return String(x.pl).indexOf('u:') !== 0; }); }
  function listById(id) { return lists().filter(function (x) { return x.id === id; })[0]; }
  function listByPl(pl) { return lists().filter(function (x) { return x.pl === pl; })[0]; }
  /* The sheet appends a row each time progress is saved, so the last row is the most recent thing watched. */
  function lastKey() {
    var p = (DB && DB.prog) || [];
    for (var i = p.length - 1; i >= 0; i--) if (p[i] && p[i].pl && String(p[i].pl).charAt(0) !== '@') return String(p[i].pl);
    return '';
  }
  function serverProg() { var m = {}; ((DB && DB.prog) || []).forEach(function (p) { m[p.pl] = { i: +p.i || 0, t: +p.t || 0 }; }); return m; }
  /* A single video is one row. A playlist is shown like a course: its title, then one row per video (a "topic").
   * The topics come from SiteYT (YouTube Data API when config has youtubeApiKey, otherwise the YouTube player).
   * rowsFn(items, currentVideoId) is supplied by app.js and draws the same rows as the course lectures above. */
  function isSingle(x) { return String(x.pl).indexOf('v:') === 0; }
  function delBtn(x) {
    return x.mine && isTeam() ? '<button type="button" class="mls__del" data-m="del-list" data-id="' + esc(x.id) + '" aria-label="' + esc(ui('m.delete') + ': ' + x.title) + '" title="' + esc(ui('m.delete')) + '">&times;</button>' : '';
  }
  function listRow(x, embed, curId) {
    var single = isSingle(x);
    var inner = '<span class="lec__n">' + ICON_PLAY + '</span><span class="lec__t"><b>' + esc(x.title) + '</b><small>' + esc(ui(single ? 'm.pl.kindVideo' : 'm.pl.kindList')) + (x.by ? ' &middot; ' + esc(x.by) : '') + '</small></span>';
    var main = embed
      ? '<button type="button" class="lec" data-mplay="' + esc(x.id) + '" data-key="' + esc(x.pl) + '" data-list="' + (single ? '0' : '1') + '"' + (curId === x.id ? ' aria-current="true"' : '') + '>' + inner + '<span class="lec__d"></span><span class="lec__bar" aria-hidden="true"></span></button>'
      : '<a class="lec" data-last="' + esc(x.pl) + '" href="' + esc(ytUrl(x.pl)) + '" target="_blank" rel="noopener noreferrer">' + inner + '<span class="lec__d"></span><span class="lec__go">' + ICON_EXT + '</span></a>';
    return '<li' + (single ? ' data-fid="' + esc(x.id) + '"' : '') + '>' + main + delBtn(x) + '</li>';
  }
  function packBlock(x, embed, curId, curVid, rowsFn) {
    var SY = window.SiteYT, r = SY && rowsFn ? SY.ensure(x.pl) : null;
    var items = r && r.items ? r.items : [];
    var meta = esc(ui('m.pl.kindList')) + (x.by ? ' &middot; ' + esc(x.by) : '') + (items.length ? ' &middot; ' + esc(ui('m.pl.count', { n: items.length })) : '');
    var body;
    if (items.length) body = '<ol class="lecs">' + rowsFn(items, curVid) + '</ol>';
    else if (r && r.state === 'loading') body = '<p class="muted" role="status">' + esc(ui('m.pl.loading')) + '</p>';
    else body = '<p class="muted">' + esc(ui('m.pl.noTopics')) + '</p><ol class="lecs mls">' + listRow(x, embed, curId) + '</ol>';
    return '<section class="mpl" data-fid="' + esc(x.id) + '" id="mpl-' + esc(x.id) + '"><div class="mpl__head"><h3>' + esc(x.title) + '</h3>' + delBtn(x) + '</div>' +
      '<p class="meta">' + meta + '</p>' + body + '</section>';
  }
  function playlistsHtml(embed, curId, curVid, rowsFn) {
    if (!S.tok) return '';
    var rows;
    if (!DB) rows = '<p class="muted">' + esc(dbState === 'err' ? dbErr : ui('m.lib.loading')) + '</p>' + (dbState === 'err' ? '<p><button type="button" class="btn btn--sm" data-m="retry">' + esc(ui('m.lib.retry')) + '</button></p>' : '');
    else if (!lists().length) rows = '<p class="muted">' + esc(ui('m.pl.empty')) + '</p>';
    else {
      var singles = lists().filter(isSingle), packs = lists().filter(function (x) { return !isSingle(x); });
      rows = (singles.length ? (packs.length ? '<h3 class="sub">' + esc(ui('m.pl.videos')) + '</h3>' : '') + '<ol class="lecs mls">' + singles.map(function (x) { return listRow(x, embed, curId); }).join('') + '</ol>' : '') +
        packs.map(function (x) { return packBlock(x, embed, curId, curVid, rowsFn); }).join('');
    }
    return '<section class="course pls" id="course-members"><div class="pls__head"><h2>' + esc(ui('m.pl.title')) + '</h2>' +
      (isTeam() ? '<button type="button" class="btn btn--sm" data-m="addlist">' + esc(ui('m.pl.add')) + '</button>' : '') + '</div><p>' + esc(ui('m.pl.intro')) + '</p>' + joinLine() + rows + '</section>';
  }
  function addListBox() {
    openModal('<h2 id="mTitle">' + esc(ui('m.pl.add')) + '</h2>' +
      '<p class="hint rights">' + esc(ui('m.rights')) + '</p>' +
      '<form id="mListForm" class="mform" novalidate>' +
        '<label class="fld"><span>' + esc(ui('m.pl.url')) + '</span><input id="plUrl" autocomplete="off" inputmode="url" placeholder="https://youtu.be/…"></label>' +
        '<div id="plPrev" class="plprev" aria-live="polite" hidden></div>' +
        '<label class="fld"><span>' + esc(ui('m.pl.name')) + '</span><input id="plName" autocomplete="off"></label>' +
        '<p class="mform__err" id="mErr" role="alert" hidden></p>' +
        '<button type="submit" class="btn">' + esc(ui('m.pl.save')) + '</button></form>');
  }
  /* As soon as a link is pasted, show what it is (picture and title), or why it cannot be added. */
  var prevTimer = 0, prevSeq = 0, prevState = null;
  function previewList() {
    var inp = $('#plUrl'), box = $('#plPrev'); if (!inp || !box) return;
    var raw = (inp.value || '').trim(), seq = ++prevSeq; prevState = null;
    function say(cls, html) { box.className = 'plprev ' + cls; box.innerHTML = html; box.hidden = false; }
    if (!raw) { box.hidden = true; box.innerHTML = ''; return; }
    var pl = parseYT(raw);
    if (!pl) { say('plprev--bad', '&#9888; ' + esc(ui('m.pl.bad'))); return; }
    if (listByPl(pl)) { say('plprev--bad', '&#9888; ' + esc(ui('m.pl.dup'))); return; }
    say('', '<span class="spin" aria-hidden="true"></span> ' + esc(ui('m.pl.checking')));
    ytInfo(pl).then(function (inf) {
      if (seq !== prevSeq || !$('#plPrev')) return;
      prevState = { pl: pl, info: inf };
      if (inf.state === 'gone') { say('plprev--bad', '&#9888; ' + esc(ui('m.pl.gone'))); return; }
      if (inf.state === 'blocked') { say('plprev--bad', '&#9888; ' + esc(ui('m.pl.blocked'))); return; }
      var video = pl.indexOf('v:') === 0, thumb = inf.thumb || (video ? 'https://i.ytimg.com/vi/' + pl.slice(2) + '/mqdefault.jpg' : '');
      say('plprev--ok', (thumb ? '<img src="' + esc(thumb) + '" alt="" loading="lazy">' : '') +
        '<span><b>' + esc(inf.title || ui(video ? 'm.pl.kindVideo' : 'm.pl.kindList')) + '</b><small>&#10003; ' + esc(ui(video ? 'm.pl.kindVideo' : 'm.pl.kindList')) + ' &middot; YouTube</small></span>');
      var nm = $('#plName'); if (nm && inf.title) nm.placeholder = inf.title;
    });
  }
  function onListSubmit() {
    var pl = parseYT(($('#plUrl').value || '').trim());
    if (!pl) { showErr(ui('m.pl.bad')); return; }
    if (listByPl(pl)) { showErr(ui('m.pl.dup')); return; }
    showErr(''); busy(true);
    var typed = ($('#plName').value || '').trim();
    var info = prevState && prevState.pl === pl ? Promise.resolve(prevState.info) : ytInfo(pl);
    info.then(function (inf) {
      if (inf.state === 'gone') throw new Error(ui('m.pl.gone'));
      if (inf.state === 'blocked') throw new Error(ui('m.pl.blocked'));
      var ttl = typed || inf.title || ui(pl.indexOf('v:') === 0 ? 'm.pl.kindVideo' : 'm.pl.kindList') + ' (YouTube)';
      return call('addList', { title: ttl, pl: pl }).then(function (resp) { return { resp: resp, title: ttl }; });
    }).then(function (x) {
      closeModal();
      var rec = listRec(x.resp, x.title, pl);
      setTimeout(function () { showNew('list', [rec]); }, calm() ? 0 : 300); /* after the dialog has faded out */
    }).then(null, function (e) { busy(false); showErr(e.message); });
  }

  /* ---------- internet resources added by members (Books page) ---------- */
  function safeUrl(u) { return /^https?:\/\/[^\s<>"']+$/i.test(String(u)); }
  function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
  function webItems() {
    return allLists().filter(function (x) { return String(x.pl).indexOf('u:') === 0; }).map(function (x) {
      var m = /^(\d)::([\s\S]*)$/.exec(x.title || ''), url = String(x.pl).slice(2);
      return { id: x.id, url: url, ti: m ? m[2] : (x.title || hostOf(url)), by: x.by, mine: x.mine, s: KEY[m ? codeOf(m[1]) : 3] };
    }).filter(function (w) { return safeUrl(w.url); });
  }
  function webRow(w) {
    var sub = esc(hostOf(w.url)) + (w.by ? ' &middot; ' + esc(ui('m.lib.addedBy', { name: w.by })) : '');
    return '<li class="weblink" data-fid="' + esc(w.id) + '"><a class="weblink__a" href="' + esc(w.url) + '" target="_blank" rel="noopener noreferrer"><span class="weblink__t"><b>' + esc(w.ti) + '</b><small>' + sub + '</small></span><span class="weblink__go">' + ICON_EXT + '</span></a>' +
      (w.mine && isTeam() ? '<button type="button" class="mls__del" data-m="del-list" data-id="' + esc(w.id) + '" aria-label="' + esc(ui('m.delete') + ': ' + w.ti) + '" title="' + esc(ui('m.delete')) + '">&times;</button>' : '') + '</li>';
  }
  function webHtml() {
    if (!S.tok) return '';
    var body;
    if (dbState === 'err' && !DB) body = '<p class="mform__err">' + esc(dbErr) + '</p>';
    else if (!DB) body = '<p class="muted">' + esc(ui('m.lib.loading')) + '</p>';
    else {
      var r = webItems().filter(function (w) { return w.s === curSub; });
      body = r.length ? '<ul class="weblinks">' + r.map(webRow).join('') + '</ul>' : '<p class="muted">' + esc(ui('m.web.empty')) + '</p>';
    }
    return '<section class="shelf" id="webLinks"><div class="shelf__bar"><h3 class="shelf__h">' + esc(ui('m.web.title')) + '</h3>' +
      (isTeam() ? '<button type="button" class="btn btn--sm" data-m="addlink">' + esc(ui('m.web.add')) + '</button>' : '') + '</div><p class="muted small">' + esc(ui('m.web.intro')) + '</p>' + joinLine() + body + '</section>';
  }
  function addLinkBox() {
    var cur = curSub === 'other' ? 'gr' : curSub;
    openModal('<h2 id="mTitle">' + esc(ui('m.web.add')) + '</h2>' + demoNote() +
      '<p class="hint rights">' + esc(ui('m.rights')) + '</p>' +
      '<form id="mLinkForm" class="mform" novalidate>' +
        '<label class="fld"><span>' + esc(ui('m.web.url')) + '</span><input id="wlUrl" autocomplete="off" inputmode="url" placeholder="https://…"></label>' +
        '<label class="fld"><span>' + esc(ui('m.web.name')) + '</span><input id="wlName" autocomplete="off"></label>' +
        '<label class="fld"><span>' + esc(ui('m.lib.fCat')) + '</span><select id="wlSub">' + SUBJ.map(function (k) { return '<option value="' + k + '"' + (k === cur ? ' selected' : '') + '>' + esc(subjName(k)) + '</option>'; }).join('') + '</select></label>' +
        '<p class="mform__err" id="mErr" role="alert" hidden></p>' +
        '<button type="submit" class="btn">' + esc(ui('m.pl.save')) + '</button></form>');
  }
  function onLinkSubmit() {
    var u = ($('#wlUrl').value || '').trim();
    if (u && !/^[a-z][a-z0-9+.-]*:/i.test(u)) u = 'https://' + u;
    var host = hostOf(u), sub = $('#wlSub').value;
    if (!safeUrl(u) || host.indexOf('.') < 0 || !CODE.hasOwnProperty(sub)) { showErr(ui('m.web.bad')); return; }
    showErr(''); busy(true);
    var ti = ($('#wlName').value || '').trim() || host;
    var wt = CODE[sub] + '::' + ti;
    call('addList', { title: wt, pl: 'u:' + u }).then(function (resp) {
      curSub = sub; try { out.onSubject(sub); } catch (e) { /* ignore */ } closeModal();
      var rec = listRec(resp, wt, 'u:' + u);
      setTimeout(function () { showNew('list', [rec]); }, calm() ? 0 : 300);
    }).then(null, function (e) { busy(false); showErr(e.message); });
  }

  /* ---------- events ---------- */
  document.addEventListener('click', function (e) {
    var el = e.target.closest ? e.target.closest('[data-m]') : null;
    if (!el) return;
    var act = el.getAttribute('data-m');
    if (act === 'signin') { signInBox('in'); return; }
    if (act === 'signup') { signInBox('up'); return; }
    if (act === 'account') { accountBox(); return; }
    if (act === 'close') { closeModal(); return; }
    if (act === 'signout') { closeModal(true); signOut(); return; }
    if (act === 'members') { membersBox(); return; }
    if (act === 'joinask') { if (S.tok && !isTeam()) joinBox(); return; }
    if ((act === 'upload' || act === 'upopen' || act === 'addlist' || act === 'addlink') && !isTeam()) return; /* group members only; the backend refuses it too */
    if (act === 'upload' || act === 'upopen') { uploadBox(); return; }
    if (act === 'updock-x') { UPQ = UPQ.filter(function (u) { return u.st === 'run' || u.st === 'wait'; }); paintDock(); return; }
    if (act === 'upcancel') { cancelUpload(UPQ[+el.getAttribute('data-i')]); return; }
    if (act === 'upcancel-all') { UPQ.slice().forEach(cancelUpload); return; }
    if (act === 'upretry') {
      var ru = UPQ[+el.getAttribute('data-i')];
      if (ru && ru.st === 'err' && !ru.skip) { ru.st = 'wait'; ru.done = 0; ru.msg = ''; ru.restarted = false; ru.cancel = false; paintUploads(); runUploads(); }
      return;
    }
    if (act === 'addlist') { addListBox(); return; }
    if (act === 'addlink') { addLinkBox(); return; }
    if (act === 'retry') { fetchedOnce = false; dbState = 'idle'; refresh(); return; }
    if (act === 'eye') {
      var inp = document.getElementById(el.getAttribute('data-for'));
      if (inp) { var show = inp.type === 'password'; inp.type = show ? 'text' : 'password'; el.setAttribute('aria-pressed', String(show)); el.setAttribute('aria-label', ui(show ? 'm.hide' : 'm.show')); }
      return;
    }
    if (act === 'setrole') {
      if (el.disabled) return;
      var nm = el.getAttribute('data-name'), rl = el.getAttribute('data-role');
      pend(el, true); showErr('');
      call('setRole', { name: nm, role: rl }).then(function () {
        var u = userByName(nm);
        if (u) { if (u.role === 'ask' && DB && +DB.waiting > 0) DB.waiting = +DB.waiting - 1; u.role = rl; }
        memFlash = nm; listDirty = true; changed('dot');
        morphBox(paintMembers);
      }, function (er) { pend(el, false); showErr(er.message); });
      return;
    }
    if (act === 'del-user') {
      if (el.disabled || !armed(el)) return;
      var dn = el.getAttribute('data-name');
      pend(el, true); showErr('');
      call('delUser', { name: dn }).then(function () {
        var u = userByName(dn);
        if (u && u.role === 'ask' && DB && +DB.waiting > 0) DB.waiting = +DB.waiting - 1;
        memUsers = (memUsers || []).filter(function (x) { return String(x.name) !== String(dn); });
        listDirty = true; changed('dot');
        morphBox(paintMembers);
      }, function (er) { pend(el, false); showErr(er.message); });
      return;
    }
    if (act === 'del-book' || act === 'del-list') { askDelete(el); return; }
    if (act === 'del-yes') { doDelete(el.getAttribute('data-kind'), el.getAttribute('data-id'), el.getAttribute('data-title') || ''); return; }
  });
  document.addEventListener('submit', function (e) {
    var f = e.target, id = f && f.id;
    if (id === 'mForm') { e.preventDefault(); onAuthSubmit(f); }
    else if (id === 'mPassForm') { e.preventDefault(); onPassSubmit(); }
    else if (id === 'mUpForm') { e.preventDefault(); onUploadSubmit(); }
    else if (id === 'mJoinForm') { e.preventDefault(); onJoinSubmit(); }
    else if (id === 'mListForm') { e.preventDefault(); onListSubmit(); }
    else if (id === 'mLinkForm') { e.preventDefault(); onLinkSubmit(); }
  });
  document.addEventListener('input', function (e) {
    if (e.target && e.target.id === 'libQ') { libQ = e.target.value; var g = $('#libGrid'); if (g && DB) g.innerHTML = libGrid(); }
    if (e.target && e.target.id === 'plUrl') { clearTimeout(prevTimer); prevTimer = setTimeout(previewList, 350); }
  });
  document.addEventListener('change', function (e) {
    if (e.target && e.target.id === 'upFiles') paintPick();
  });
  document.addEventListener('keydown', function (e) {
    if (!modalEl) return;
    if (e.key === 'Escape' && !uploading) { closeModal(); return; }
    if (e.key === 'Tab') {
      var f = $$all('button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), a[href]', modalEl);
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  if (S.tok) schedulePoll();

  window.SiteMembers = {
    enabled: enabled,
    demo: !!M.demo,
    out: out,
    signedIn: function () { return !!S.tok; },
    isTeam: isTeam,
    canBooks: function () { return true; }, /* the Books page is open to every signed-in guest; the lock screen covers signed-out visitors */
    user: function () { return { name: S.name, role: S.role }; },
    needsLogin: needsLogin,
    lockHtml: lockHtml,
    accountButton: accountButton,
    ensureData: ensureData,
    libraryHtml: libraryHtml,
    setSearch: function (q) { libQ = String(q || ''); },
    setSubject: function (k) { if (k === 'other' || CODE.hasOwnProperty(k)) curSub = k; },
    snapshot: snapshot,
    reveal: reveal,
    groupCount: function (k) { return DB ? libItems().filter(function (b) { return b.s === k; }).length : null; },
    webHtml: webHtml,
    webCount: function (k) { return DB ? webItems().filter(function (w) { return w.s === k; }).length : 0; },
    playlistsHtml: playlistsHtml,
    lists: lists,
    fold: fold,
    listById: listById,
    listByPl: listByPl,
    lastKey: lastKey,
    serverProg: serverProg,
    saveProg: saveProg,
    ytUrl: ytUrl,
    open: function (mode) { signInBox(mode === 'up' ? 'up' : 'in'); }
  };
})();
