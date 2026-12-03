(function () {
  'use strict';

  function validLanguage(value) {
    return value === 'en' || value === 'ko';
  }

  function requestedLanguage() {
    try {
      return new URLSearchParams(location.search).get('lang');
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
    } catch (error) {
      // The language link and explicit query work with storage disabled.
    }
  }

  function move(language) {
    location.replace((language === 'ko' ? '/ko/' : '/') + location.search + location.hash);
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
      if (theme === 'light' || theme === 'dark') pins.push('theme=' + theme);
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
    if (oldTheme === 'light' || oldTheme === 'dark') save('paper-kit-theme', oldTheme);
  }

  var requested = requestedLanguage();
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

  document.addEventListener('DOMContentLoaded', function () {
    var link = document.querySelector('[data-pk="lang-link"]');
    if (!link) return;
    link.addEventListener('click', function () {
      var language = link.getAttribute('hreflang');
      if (validLanguage(language)) save('ws-lang', language);
    });
  });

  window.addEventListener('storage', function (event) {
    if (event.key === 'ws-lang' && !validLanguage(requestedLanguage()) &&
        event.newValue === (english ? 'ko' : 'en')) move(event.newValue);
  });
})();
