(function () {
  'use strict';
  if (!('serviceWorker' in navigator)) return;

  var deferredInstallPrompt = null;
  var installButton = null;
  var notifyButton = null;

  function isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches ||
      navigator.standalone === true;
  }
  function base64UrlToBytes(value) {
    var base64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
    var output = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
    return output;
  }
  function addInstallButton() {
    if (isStandalone() || installButton || !deferredInstallPrompt) return;
    var actions = document.querySelector('.top-actions');
    if (!actions) return;
    installButton = document.createElement('button');
    installButton.type = 'button';
    installButton.className = 'pwa-install-btn';
    installButton.textContent = '↓ Install';
    installButton.setAttribute('aria-label', 'CCTV PJL অ্যাপ ইনস্টল করুন');
    installButton.addEventListener('click', async function () {
      if (!deferredInstallPrompt) return;
      var promptEvent = deferredInstallPrompt;
      deferredInstallPrompt = null;
      installButton.disabled = true;
      try {
        await promptEvent.prompt();
        var choice = await promptEvent.userChoice;
        if (choice && choice.outcome === 'accepted') installButton.remove();
        else installButton.disabled = false;
      } catch (_) { installButton.disabled = false; }
    });
    actions.appendChild(installButton);
  }
  function statusText(button, text) {
    button.textContent = text;
    button.disabled = false;
  }
  async function apiJson(path, options) {
    var response = await window.RosterAPI.request(path, options || {});
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      var messages = {
        PUSH_NOT_CONFIGURED: 'Push সার্ভারের configuration বাকি।',
        AUTH_REQUIRED: 'সাইটে আবার মেইন পাসওয়ার্ড দিয়ে প্রবেশ করুন।',
        ADMIN_AUTH_REQUIRED: 'Admin session প্রয়োজন।',
        ORIGIN_NOT_ALLOWED: 'এই Preview origin অনুমোদিত নয়।'
      };
      throw new Error(messages[data.error] || ('Request ব্যর্থ (' + response.status + ')'));
    }
    return data;
  }
  async function updateSubscriptionButton() {
    if (!isStandalone() || !('PushManager' in window) || !window.RosterAPI) return;
    var actions = document.querySelector('.top-actions');
    if (!actions || notifyButton) return;
    notifyButton = document.createElement('button');
    notifyButton.type = 'button';
    notifyButton.className = 'pwa-notify-btn';
    notifyButton.textContent = '🔔 নোটিফিকেশন চালু';
    notifyButton.setAttribute('aria-label', 'Push notification চালু বা বন্ধ করুন');
    actions.appendChild(notifyButton);

    var registration = await navigator.serviceWorker.ready;
    var existing = await registration.pushManager.getSubscription();
    notifyButton.dataset.enabled = existing ? 'true' : 'false';
    notifyButton.textContent = existing ? '🔔 নোটিফিকেশন চালু আছে' : '🔔 নোটিফিকেশন চালু';
    notifyButton.addEventListener('click', async function () {
      notifyButton.disabled = true;
      try {
        var current = await registration.pushManager.getSubscription();
        if (current) {
          await apiJson('/api/push/unsubscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: current.endpoint })
          });
          await current.unsubscribe();
          notifyButton.dataset.enabled = 'false';
          statusText(notifyButton, '🔔 নোটিফিকেশন চালু');
          return;
        }
        if (!('Notification' in window)) throw new Error('এই ব্রাউজারে Notification সমর্থিত নয়।');
        var permission = Notification.permission;
        if (permission !== 'granted') permission = await Notification.requestPermission();
        if (permission !== 'granted') throw new Error('Notification permission দেওয়া হয়নি।');
        var keyData = await apiJson('/api/push/public-key');
        var subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToBytes(keyData.publicKey)
        });
        await apiJson('/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(subscription.toJSON())
        });
        notifyButton.dataset.enabled = 'true';
        statusText(notifyButton, '🔔 নোটিফিকেশন চালু আছে');
      } catch (error) {
        statusText(notifyButton, '🔔 আবার চেষ্টা করুন');
        window.alert(error.message || 'Push notification চালু করা যায়নি।');
      }
    });
  }
  async function addAdminTestButton() {
    if (!isStandalone() || !window.RosterAPI || document.body.dataset.requiredRole !== 'admin') return;
    var auth = await window.RosterAuthReady().catch(function () { return null; });
    if (!auth || !auth.authenticated || auth.role !== 'admin') return;
    var panel = document.querySelector('.security-panel .section-head');
    if (!panel || document.querySelector('.pwa-test-push-wrap')) return;
    var wrap = document.createElement('div');
    wrap.className = 'pwa-test-push-wrap';
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'pwa-test-push-btn';
    button.textContent = '🔔 Test Notification';
    var status = document.createElement('span');
    status.className = 'pwa-test-push-status';
    status.setAttribute('role', 'status');
    wrap.append(button, status);
    panel.appendChild(wrap);
    button.addEventListener('click', async function () {
      button.disabled = true;
      status.textContent = 'পাঠানো হচ্ছে…';
      try {
        var result = await apiJson('/api/admin/push/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        status.textContent = 'পাঠানো হয়েছে: ' + Number(result.sent || 0) + ' device';
      } catch (error) {
        status.textContent = error.message || 'পাঠানো যায়নি';
      } finally { button.disabled = false; }
    });

    var root = panel.closest('.security-panel') || panel.parentElement;
    if (!root || root.querySelector('.pwa-announcement-panel')) return;
    var form = document.createElement('form');
    form.className = 'pwa-announcement-panel';
    var heading = document.createElement('strong');
    heading.textContent = '📣 জরুরি ঘোষণা';
    var titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.maxLength = 90;
    titleInput.required = true;
    titleInput.placeholder = 'ঘোষণার শিরোনাম';
    titleInput.setAttribute('aria-label', 'ঘোষণার শিরোনাম');
    var messageInput = document.createElement('textarea');
    messageInput.maxLength = 180;
    messageInput.required = true;
    messageInput.rows = 2;
    messageInput.placeholder = 'সবার কাছে পাঠানোর বার্তা (সর্বোচ্চ ১৮০ অক্ষর)';
    messageInput.setAttribute('aria-label', 'ঘোষণার বার্তা');
    var sendButton = document.createElement('button');
    sendButton.type = 'submit';
    sendButton.className = 'pwa-test-push-btn';
    sendButton.textContent = 'সবাইকে পাঠান';
    var announceStatus = document.createElement('span');
    announceStatus.className = 'pwa-test-push-status';
    announceStatus.setAttribute('role', 'status');
    form.append(heading, titleInput, messageInput, sendButton, announceStatus);
    root.appendChild(form);
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      sendButton.disabled = true;
      announceStatus.textContent = 'পাঠানো হচ্ছে…';
      try {
        var result = await apiJson('/api/admin/push/announce', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: titleInput.value, body: messageInput.value })
        });
        announceStatus.textContent = 'পাঠানো হয়েছে: ' + Number(result.sent || 0) + ' device';
        titleInput.value = '';
        messageInput.value = '';
      } catch (error) {
        announceStatus.textContent = error.message || 'পাঠানো যায়নি';
      } finally { sendButton.disabled = false; }
    });
  }

  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    deferredInstallPrompt = event;
    addInstallButton();
  });
  window.addEventListener('appinstalled', function () {
    deferredInstallPrompt = null;
    if (installButton) installButton.remove();
    installButton = null;
    window.location.reload();
  });

  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .then(async function () {
        if (!window.RosterAuthReady) return;
        var auth = await window.RosterAuthReady().catch(function () { return null; });
        if (auth && auth.authenticated) {
          await updateSubscriptionButton().catch(function (error) { console.warn('Push setup:', error); });
          await addAdminTestButton().catch(function (error) { console.warn('Admin push setup:', error); });
        }
      })
      .catch(function (error) { console.warn('PWA service worker registration failed:', error); });
    addInstallButton();
  });
})();