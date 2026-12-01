/* RiseScope — shared frontend helpers. Vanilla JS + fetch only. No CDNs. */
(function () {
  'use strict';

  /* ---------- device id: generated once per browser, persisted ---------- */
  function getDeviceId() {
    try {
      var id = localStorage.getItem('rs_device_id');
      if (!id) {
        var bytes = new Uint8Array(16);
        if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
        else for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
        id = 'dev-' + Array.prototype.map.call(bytes, function (b) {
          return ('0' + b.toString(16)).slice(-2);
        }).join('');
        localStorage.setItem('rs_device_id', id);
      }
      return id;
    } catch (e) {
      return 'dev-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
  }

  /* ---------- fetch wrapper: JSON, credentials, 401 -> login ---------- */
  function api(path, opts) {
    opts = opts || {};
    var headers = { 'Content-Type': 'application/json' };
    if (opts.headers) for (var k in opts.headers) headers[k] = opts.headers[k];
    return fetch(path, {
      method: opts.method || 'GET',
      headers: headers,
      credentials: 'same-origin',
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) {
      if (res.status === 401) {
        if (window.location.pathname.indexOf('login.html') === -1 &&
            window.location.pathname !== '/' &&
            window.location.pathname.indexOf('index.html') === -1) {
          window.location.href = '/login.html';
        }
        var err = new Error('UNAUTHORIZED');
        err.status = 401;
        throw err;
      }
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var e = new Error((data && data.error) || ('HTTP ' + res.status));
          e.status = res.status;
          e.data = data;
          throw e;
        }
        return data;
      });
    });
  }

  /* ---------- "Demo data" badge from /api/status ---------- */
  function loadStatus() {
    var badges = document.querySelectorAll('[data-demo-badge]');
    if (!badges.length) return Promise.resolve(null);
    return fetch('/api/status', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (s) {
        var demo = !s || s.engine === 'demo';
        badges.forEach(function (b) {
          if (demo) {
            b.classList.remove('hidden');
            b.textContent = 'Demo data';
            b.title = 'Demo engine is active — results are sample data, not live YouTube data.';
          } else {
            b.classList.add('hidden');
          }
        });
        return s;
      })
      .catch(function () {
        badges.forEach(function (b) { b.classList.remove('hidden'); b.textContent = 'Demo data'; });
        return null;
      });
  }

  /* ---------- auth guard for app pages ---------- */
  function requireAuth() {
    return api('/api/auth/me').catch(function (e) {
      if (e.status === 401 || e.message === 'UNAUTHORIZED') {
        window.location.href = '/login.html';
      }
      throw e;
    });
  }

  /* ---------- small helpers ---------- */
  function esc(v) {
    if (v === null || v === undefined) return '';
    return String(v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtNum(n) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    return Number(n).toLocaleString('en-US');
  }
  function fmtDate(s) {
    if (!s) return '—';
    var d = new Date(s);
    if (isNaN(d.getTime())) return esc(s);
    return d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function fmtDateOnly(s) {
    if (!s) return 'Never';
    var d = new Date(s);
    if (isNaN(d.getTime())) return esc(s);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }
  function showError(el, msg) {
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
  }
  function hideError(el) { if (el) el.classList.remove('show'); }
  function setActiveNav() {
    var page = window.location.pathname.split('/').pop() || 'index.html';
    document.querySelectorAll('.nav a[data-page]').forEach(function (a) {
      if (a.getAttribute('data-page') === page) a.classList.add('active');
    });
  }

  /* ---------- logout (used by nav on app pages) ---------- */
  function logout() {
    return api('/api/auth/logout', { method: 'POST' })
      .catch(function () {})
      .then(function () { window.location.href = '/login.html'; });
  }

  window.RiseScope = {
    getDeviceId: getDeviceId,
    api: api,
    loadStatus: loadStatus,
    requireAuth: requireAuth,
    esc: esc,
    fmtNum: fmtNum,
    fmtDate: fmtDate,
    fmtDateOnly: fmtDateOnly,
    showError: showError,
    hideError: hideError,
    setActiveNav: setActiveNav,
    logout: logout
  };

  document.addEventListener('DOMContentLoaded', function () {
    setActiveNav();
    loadStatus();
    document.querySelectorAll('[data-logout]').forEach(function (btn) {
      btn.addEventListener('click', function (e) { e.preventDefault(); logout(); });
    });
  });
})();
