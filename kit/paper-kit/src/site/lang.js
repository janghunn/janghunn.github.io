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

  function move(language) {
    location.replace((language === 'ko' ? '/ko/' : '/') + location.search + location.hash);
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
    event.preventDefault();
    location.assign((language === 'ko' ? '/ko/' : '/') +
      (validTheme(theme) ? '?theme=' + theme : '') + location.hash);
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

  var requested = queryValue('lang');
  if (english && (requested === 'ko' || (!validLanguage(requested) && saved('ws-lang') === 'ko'))) {
    move('ko');
    return;
  }
  if (korean && requested === 'en') {
    move('en');
    return;
  }

  if (english) {
    if (requested === 'en' && saved('ws-lang') === 'en') {
      try {
        var current = new URL(location.href);
        current.searchParams.delete('lang');
        history.replaceState(history.state, '', current);
      } catch (error) {
        // Keep the explicit language if history is unavailable.
      }
    }
    document.addEventListener('click', updateBrand, true);
    document.addEventListener('auxclick', updateBrand, true);
    document.addEventListener('contextmenu', updateBrand, true);
  }

  document.addEventListener('click', switchLanguage, true);

  window.addEventListener('storage', function (event) {
    if (event.key === 'ws-lang' && !validLanguage(queryValue('lang')) &&
        event.newValue === (english ? 'ko' : 'en')) move(event.newValue);
  });

  var root = document.documentElement;
  var printMedia = matchMedia('print');
  var printEventActive = false;
  var printing = false;
  var printTheme = new MutationObserver(forceLight);

  function forceLight() {
    if (printing && root.dataset.theme !== 'light') root.dataset.theme = 'light';
  }

  function startPrint() {
    if (!printing) {
      printing = true;
      printTheme.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    }
    forceLight();
  }

  function endPrint() {
    if (!printing) return;
    printing = false;
    printTheme.disconnect();
    var requestedTheme = queryValue('theme');
    var savedTheme = saved('paper-kit-theme');
    var theme = validTheme(requestedTheme) ? requestedTheme : validTheme(savedTheme) ? savedTheme
      : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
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
