(function () {
  'use strict';

  function validLanguage(value) {
    return value === 'en' || value === 'ko';
  }

  function validTheme(value) {
    return value === 'light' || value === 'dark';
  }

  function queryValue(name) {
    try {
      return new URLSearchParams(location.search).get(name);
    } catch (error) {
      return null;
    }
  }

  function saved(key) {
    try {
      return localStorage.getItem(key);
    } catch (error) {
      return null;
    }
  }

  function save(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  }

  var redirectKey = 'pk-lang-redirect';

  function sessionValue(key) {
    try {
      return sessionStorage.getItem(key);
    } catch (error) {
      return null;
    }
  }

  function sessionSave(key, value) {
    try {
      sessionStorage.setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  }

  function sessionRemove(key) {
    try {
      sessionStorage.removeItem(key);
    } catch (error) {
      // Navigation still works when session storage is blocked.
    }
  }

  function move(language) {
    location.replace((language === 'ko' ? '/ko/' : '/') + location.search + location.hash);
  }

  function moveToSavedKorean() {
    sessionSave(redirectKey, JSON.stringify({ to: '/ko/' + location.search + location.hash, at: Date.now() }));
    move('ko');
  }

  function arrivedFromEnglish(marker) {
    try {
      var redirect = JSON.parse(marker);
      if (!redirect || redirect.to !== location.pathname + location.search + location.hash ||
          typeof redirect.at !== 'number') return false;
      var age = Date.now() - redirect.at;
      if (!(age >= 0 && age <= 10000)) return false;
      var referrer = new URL(document.referrer);
      return referrer.origin === location.origin && (referrer.pathname === '/' || referrer.pathname === '/index.html');
    } catch (error) {
      return false;
    }
  }

  function switchLanguage(event) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey) return;
    var target = event.target;
    var link = target && target.closest && target.closest('header a[data-pk="lang-link"]');
    if (!link || link.hasAttribute('target')) return;
    var language = link.getAttribute('hreflang');
    // Keep the served link when saving fails, so English still has its explicit pin.
    if (!validLanguage(language) || !save('ws-lang', language)) return;
    var theme = queryValue('theme');
    var destination = '/' + (validTheme(theme) ? '?theme=' + theme : '') + location.hash;
    event.preventDefault();
    // Reload an identical URL so the entry script runs even when a fragment is present.
    if (destination === location.pathname + location.search + location.hash) location.reload();
    else location.assign(destination);
  }

  function updateBrand(event) {
    var target = event.target;
    var link = target && target.closest && target.closest('a');
    if (!link || link !== document.querySelector('header a')) return;
    try {
      var params = new URLSearchParams(location.search);
      var pins = [];
      var theme = params.get('theme');
      if (params.get('lang') === 'en') pins.push('lang=en');
      if (validTheme(theme)) pins.push('theme=' + theme);
      link.href = pins.length ? '/?' + pins.join('&') : '/';
    } catch (error) {
      // Without query parsing, keep the served home link.
    }
  }

  var path = location.pathname;
  var english = path === '/' || path === '/index.html';
  var korean = path === '/ko/' || path === '/ko/index.html';
  if (!english && !korean) return;

  if (saved('paper-kit-theme') === null) {
    var oldTheme = saved('ws-theme');
    if (validTheme(oldTheme)) save('paper-kit-theme', oldTheme);
  }

  var marker = sessionValue(redirectKey);
  sessionRemove(redirectKey);
  var requested = queryValue('lang');
  if (english && requested === 'ko') {
    move('ko');
    return;
  }
  if (english && !validLanguage(requested) && saved('ws-lang') === 'ko') {
    moveToSavedKorean();
    return;
  }
  if (korean && (requested === 'en' || (!validLanguage(requested) && arrivedFromEnglish(marker) && saved('ws-lang') === 'en'))) {
    move('en');
    return;
  }

  if (english) {
    document.addEventListener('click', updateBrand, true);
    document.addEventListener('auxclick', updateBrand, true);
    document.addEventListener('contextmenu', updateBrand, true);
  }

  document.addEventListener('click', switchLanguage, true);

  window.addEventListener('storage', function (event) {
    if (event.key !== 'ws-lang' || validLanguage(queryValue('lang'))) return;
    var language = saved('ws-lang');
    if (english && language === 'ko') moveToSavedKorean();
    if (korean && language === 'en') move('en');
  });

  var root = document.documentElement;
  var printMedia = matchMedia('print');
  var printEventActive = false;
  var printing = false;
  var screenTheme;
  var printTheme = new MutationObserver(function () {
    screenTheme = root.dataset.theme;
    forceLight();
  });

  function forceLight() {
    if (root.dataset.theme !== 'light') {
      root.dataset.theme = 'light';
      printTheme.takeRecords();
    }
  }

  function startPrint() {
    if (printing) return;
    screenTheme = root.dataset.theme;
    printing = true;
    printTheme.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    forceLight();
  }

  function endPrint() {
    if (!printing) return;
    if (printTheme.takeRecords().length) screenTheme = root.dataset.theme;
    printing = false;
    printTheme.disconnect();
    var theme = screenTheme;
    if (!validTheme(theme)) {
      var requestedTheme = queryValue('theme');
      var savedTheme = saved('paper-kit-theme');
      theme = validTheme(requestedTheme) ? requestedTheme : validTheme(savedTheme) ? savedTheme
        : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    root.dataset.theme = theme;
    var toggle = document.querySelector('[data-pk="theme-toggle"]');
    if (toggle) toggle.setAttribute('aria-pressed', String(theme === 'dark'));
  }

  function updatePrint() {
    if (printEventActive || printMedia.matches) startPrint();
    else endPrint();
  }

  window.addEventListener('beforeprint', function () {
    printEventActive = true;
    updatePrint();
  });
  window.addEventListener('afterprint', function () {
    printEventActive = false;
    updatePrint();
  });
  printMedia.addEventListener('change', updatePrint);
  updatePrint();
})();
