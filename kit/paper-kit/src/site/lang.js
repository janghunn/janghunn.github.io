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

  document.addEventListener('DOMContentLoaded', function () {
    if (english && requested === 'en') {
      var brand = document.querySelector('header a[href="/"]');
      if (brand) brand.href = '/' + location.search;
    }
    var link = document.querySelector('[data-pk="lang-link"]');
    if (!link) return;
    if (korean) {
      // SiteHeader rebuilds the link from data-twin on theme, hash and click events.
      link.setAttribute('data-twin', '/?lang=en');
      var twin = new URL(link.href, location.href);
      twin.searchParams.set('lang', 'en');
      link.href = twin.pathname + twin.search + twin.hash;
    }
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
