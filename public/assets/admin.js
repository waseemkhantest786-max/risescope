'use strict';
/* RiseScope admin panel — vanilla JS + fetch, no external CDNs.
 * Login/setup go to the auth plumbing in server.js (/api/admin/login,
 * /api/admin/setup); business data goes to /api/admin/stats,
 * /api/admin/licences and /api/admin/plans. Any 401 shows the login form. */
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var errorBox = $('error');
  var successBox = $('success');
  var loginView = $('login-view');
  var adminView = $('admin-view');
  var logoutLink = $('logout-link');
  var plansCache = [];

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtNum(n) { return Number(n || 0).toLocaleString('en-US'); }
  function fmtDate(s) {
    if (!s) return 'Never';
    var d = new Date(s);
    return isNaN(d) ? esc(s) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function showError(msg) {
    errorBox.textContent = msg; errorBox.classList.add('show');
    successBox.classList.remove('show');
  }
  function showSuccess(msg) {
    successBox.textContent = msg; successBox.classList.add('show');
    errorBox.classList.remove('show');
  }
  function clearMessages() {
    errorBox.classList.remove('show'); successBox.classList.remove('show');
  }
  function showLogin() {
    adminView.classList.add('hidden');
    logoutLink.classList.add('hidden');
    loginView.classList.remove('hidden');
  }
  function showAdmin() {
    loginView.classList.add('hidden');
    adminView.classList.remove('hidden');
    logoutLink.classList.remove('hidden');
  }

  // fetch wrapper: 401 → back to the login form; other errors → thrown Error.
  function api(path, opts) {
    return fetch(path, opts).then(function (res) {
      if (res.status === 401) { showLogin(); throw { status: 401, message: 'Admin login required.' }; }
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data && (data.message || data.error)) || ('Request failed (' + res.status + ')'));
        return data;
      });
    });
  }
  function postJson(path, body) {
    return api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function loadStats() {
    return api('/api/admin/stats').then(function (s) {
      $('stat-total').textContent = fmtNum(s.licences_total);
      $('stat-active').textContent = fmtNum(s.licences_active);
      $('stat-units').textContent = fmtNum(s.units_used_this_month);
      $('stat-jobs').textContent = fmtNum(s.jobs_total);
      $('stat-revenue').textContent = 'Rs ' + fmtNum(s.revenue_pkr);
    });
  }

  function loadPlans() {
    return api('/api/admin/plans').then(function (data) {
      plansCache = data.plans || [];
      var sel = $('f-plan');
      sel.innerHTML = plansCache.map(function (p) {
        return '<option value="' + esc(p.id) + '">' + esc(p.name) + ' — Rs ' +
          fmtNum(p.price_pkr) + ' / ' + esc(p.billing) + '</option>';
      }).join('');
      $('plans-body').innerHTML = plansCache.length ? plansCache.map(function (p) {
        return '<tr><td><kbd>' + esc(p.id) + '</kbd></td><td>' + esc(p.name) + '</td>' +
          '<td class="num">' + fmtNum(p.price_pkr) + '</td>' +
          '<td class="num">' + fmtNum(p.units_monthly) + '</td>' +
          '<td class="num">' + fmtNum(p.max_channels) + '</td>' +
          '<td>' + esc(p.billing) + '</td><td>' + (p.active ? 'Yes' : 'No') + '</td></tr>';
      }).join('') : '<tr><td colspan="7" class="empty">No plans yet.</td></tr>';
    });
  }

  function loadLicences() {
    return api('/api/admin/licences').then(function (data) {
      var rows = data.licences || [];
      $('licences-body').innerHTML = rows.length ? rows.map(function (l) {
        var left = Math.max(0, (l.units_monthly || 0) - (l.units_used || 0));
        var actions = '';
        if (l.status === 'active') {
          actions += '<button class="btn secondary btn-sm" data-act="suspended" data-key="' + esc(l.key) + '">Block</button>';
        } else if (l.status === 'suspended') {
          actions += '<button class="btn btn-sm" data-act="active" data-key="' + esc(l.key) + '">Unblock</button>';
        }
        if (l.status !== 'revoked') {
          actions += '<button class="btn danger btn-sm" data-act="revoked" data-key="' + esc(l.key) + '">Revoke</button>';
        }
        actions += '<button class="btn danger btn-sm" data-act="delete" data-key="' + esc(l.key) + '">Delete</button>';
        return '<tr><td><kbd>' + esc(l.key) + '</kbd></td>' +
          '<td>' + esc(l.buyer_name || '—') +
          (l.buyer_contact ? '<br><small>' + esc(l.buyer_contact) + '</small>' : '') + '</td>' +
          '<td>' + esc(l.plan_name || l.plan_id) + '</td>' +
          '<td><span class="pill ' + esc(l.status) + '">' + esc(l.status) + '</span></td>' +
          '<td class="num">' + fmtNum(l.units_used) + ' / ' + fmtNum(left) + '</td>' +
          '<td>' + fmtDate(l.expires_at) + '</td>' +
          '<td class="num">' + fmtNum(l.device_count || 0) + ' / ' + fmtNum(l.device_limit) + '</td>' +
          '<td><div class="row-actions">' + actions + '</div></td></tr>';
      }).join('') : '<tr><td colspan="8" class="empty">No licences yet.</td></tr>';
    });
  }

  function refreshAll() {
    clearMessages();
    return loadStats().then(loadPlans).then(loadLicences).catch(function (err) {
      if (err && err.status !== 401) showError('Could not load admin data: ' + (err.message || 'unknown error'));
    });
  }

  // Licence row actions (event delegation).
  $('licences-body').addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-act]');
    if (!btn) return;
    var status = btn.getAttribute('data-act');
    var key = btn.getAttribute('data-key');
    // Delete: two-tap confirm (first tap arms the button, second deletes).
    if (status === 'delete') {
      if (!btn.dataset.armed) {
        btn.dataset.armed = '1';
        btn.textContent = 'Tap again to delete';
        setTimeout(function () {
          if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = 'Delete'; }
        }, 5000);
        return;
      }
      btn.disabled = true;
      api('/api/admin/licences/' + encodeURIComponent(key), { method: 'DELETE' }).then(function () {
        showSuccess('Licence ' + key + ' deleted permanently (account removed).');
        return refreshAll();
      }).catch(function (err) {
        if (!err || err.status !== 401) showError('Could not delete licence: ' + (err.message || 'unknown error'));
        btn.disabled = false;
      });
      return;
    }
    var verb = status === 'active' ? 'unblock' : (status === 'suspended' ? 'block' : status);
    if (status === 'revoked' && !window.confirm('Revoke licence ' + key + '? This cannot be undone from here.')) return;
    if (status === 'suspended' && !window.confirm('Block licence ' + key + '? It will stop working immediately.')) return;
    btn.disabled = true;
    api('/api/admin/licences/' + encodeURIComponent(key), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: status }),
    }).then(function () {
      showSuccess('Licence ' + key + ' ' + (status === 'active' ? 'unblocked' : status === 'suspended' ? 'blocked' : status) + '.');
      return refreshAll();
    }).catch(function (err) {
      if (!err || err.status !== 401) showError('Could not ' + verb + ' licence: ' + (err.message || 'unknown error'));
      btn.disabled = false;
    });
  });

  // Create licence.
  $('create-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearMessages();
    $('new-key-panel').classList.add('hidden');
    postJson('/api/admin/licences', {
      buyer_name: $('f-buyer').value.trim(),
      buyer_contact: $('f-contact').value.trim() || null,
      plan_id: $('f-plan').value,
      device_limit: Number($('f-devices').value),
      expires_in: $('f-expiry').value,
      note: $('f-note').value.trim() || null,
    }).then(function (data) {
      var lic = data.licence || {};
      $('new-key').textContent = lic.key || '';
      $('new-key-panel').classList.remove('hidden');
      $('new-key-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
      showSuccess('Licence created for ' + (lic.buyer_name || '') + '. Copy the key above — it is shown once.');
      $('create-form').reset();
      $('f-devices').value = '2'; $('f-expiry').value = '30d';
      return refreshAll();
    }).catch(function (err) {
      if (!err || err.status !== 401) showError('Could not create licence: ' + (err.message || 'unknown error'));
    });
  });

  // Copy the newly created key.
  $('copy-key').addEventListener('click', function () {
    var key = $('new-key').textContent;
    if (!key) return;
    function done() { showSuccess('Key copied to clipboard.'); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(key).then(done, function () { fallbackCopy(key); done(); });
    } else { fallbackCopy(key); done(); }
  });
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e) { /* clipboard unavailable */ }
    document.body.removeChild(ta);
  }

  // Create / update plan.
  $('plan-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearMessages();
    postJson('/api/admin/plans', {
      id: $('p-id').value.trim() || undefined,
      name: $('p-name').value.trim(),
      price_pkr: Number($('p-price').value),
      units_monthly: Number($('p-units').value),
      max_channels: Number($('p-max').value),
      billing: $('p-billing').value,
    }).then(function (data) {
      showSuccess('Plan saved: ' + (data.plan && data.plan.name ? data.plan.name : ''));
      $('plan-form').reset();
      $('p-price').value = '1500'; $('p-units').value = '30000'; $('p-max').value = '10';
      return refreshAll();
    }).catch(function (err) {
      if (!err || err.status !== 401) showError('Could not save plan: ' + (err.message || 'unknown error'));
    });
  });

  // Login.
  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearMessages();
    postJson('/api/admin/login', {
      username: $('login-username').value.trim(),
      password: $('login-password').value,
    }).then(function () {
      $('login-password').value = '';
      showAdmin();
      return refreshAll();
    }).catch(function (err) {
      if (!err || err.status !== 401) showError('Login failed: ' + (err.message || 'unknown error'));
      else showError('Login failed: invalid username or password.');
    });
  });

  // First-run setup.
  $('show-setup').addEventListener('click', function (e) {
    e.preventDefault();
    $('setup-panel').classList.toggle('hidden');
  });
  $('setup-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearMessages();
    postJson('/api/admin/setup', {
      username: $('setup-username').value.trim(),
      password: $('setup-password').value,
    }).then(function () {
      showSuccess('Admin account created. Log in below with your new credentials.');
      $('setup-panel').classList.add('hidden');
      $('setup-form').reset();
      $('login-username').value = '';
      $('login-username').focus();
    }).catch(function (err) {
      if (err && err.message && /already/i.test(err.message)) {
        showError('An admin account already exists — please log in instead.');
        $('setup-panel').classList.add('hidden');
      } else if (!err || err.status !== 401) {
        showError('Setup failed: ' + (err.message || 'unknown error'));
      }
    });
  });

  // Log out.
  logoutLink.addEventListener('click', function (e) {
    e.preventDefault();
    postJson('/api/admin/logout', {}).catch(function () { /* still show login */ })
      .then(function () { showLogin(); });
  });

  // Boot: if an admin session already exists, stats loads and we show the
  // panel; otherwise the 401 handler shows the login form.
  loadStats().then(function () {
    showAdmin();
    return loadPlans().then(loadLicences);
  }).catch(function (err) {
    if (!err || err.status !== 401) showError('Could not load admin data: ' + (err.message || 'unknown error'));
  });
})();
