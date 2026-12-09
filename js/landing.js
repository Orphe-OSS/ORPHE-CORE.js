// Landing page behaviour: language toggle and copy buttons.
// The initial language is applied by the inline script in <head> (before first paint).
(function () {
  'use strict';

  var STORAGE_KEY = 'orphe-core-js-language';
  var root = document.documentElement;

  function applyLanguage(next, persist) {
    var lang = next === 'ja' ? 'ja' : 'en';
    root.lang = lang;
    root.dataset.lang = lang;
    if (!persist) return;
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      // Ignore storage failures in private or restricted browser contexts.
    }
  }

  function toggleLanguage() {
    applyLanguage(root.dataset.lang === 'ja' ? 'en' : 'ja', true);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(area);
      if (ok) resolve();
      else reject(new Error('copy failed'));
    });
  }

  document.querySelectorAll('[data-lang-toggle]').forEach(function (button) {
    button.addEventListener('click', toggleLanguage);
  });

  document.querySelectorAll('[data-copy-target]').forEach(function (button) {
    var label = button.classList.contains('lp-copy-icon') ? button.title : button.textContent;
    button.addEventListener('click', function () {
      var target = document.getElementById(button.dataset.copyTarget);
      if (!target) return;
      // Code comments carry both languages; copy only the visible one.
      var clone = target.cloneNode(true);
      var hidden = root.dataset.lang === 'ja' ? '.en' : '.ja';
      clone.querySelectorAll(hidden).forEach(function (node) { node.remove(); });
      // アイコンだけのボタンは、文字を書きかえず見た目（チェック）と title で知らせる
      var icon = button.classList.contains('lp-copy-icon');
      var show = function (text, cls) {
        if (icon) { button.classList.add(cls); button.title = text; } else button.textContent = text;
        setTimeout(function () {
          if (icon) { button.classList.remove(cls); button.title = label || 'Copy'; } else button.textContent = label;
        }, 1200);
      };
      copyText(clone.textContent).then(function () { show(icon ? 'Copied' : 'COPIED', 'is-done'); }).catch(function () { show(icon ? 'Failed' : 'FAILED', 'is-failed'); });
    });
  });

  // Quick start: save the shown code as a file (e.g. index.html) that opens as is in Chrome or Edge.
  document.querySelectorAll('[data-download-target]').forEach(function (button) {
    var label = button.textContent;
    button.addEventListener('click', function () {
      var target = document.getElementById(button.dataset.downloadTarget);
      if (!target) return;
      var clone = target.cloneNode(true);
      var hidden = root.dataset.lang === 'ja' ? '.en' : '.ja';
      clone.querySelectorAll(hidden).forEach(function (node) { node.remove(); });
      var html = '<!DOCTYPE html>\n<meta charset="utf-8">\n' + clone.textContent + '\n';
      var url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      var a = document.createElement('a');
      a.href = url;
      a.download = button.dataset.downloadName || 'index.html';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      button.textContent = 'SAVED';
      setTimeout(function () { button.textContent = label; }, 1200);
    });
  });

  // 数字の帯: 説明が数字の横に入らないマスだけ、数字の下に 1 行で回す（.is-below）
  var stats = document.querySelectorAll('.lp-stats > div');
  function layoutStats() {
    stats.forEach(function (cell) { cell.classList.remove('is-below', 'is-below-wrap'); });
    stats.forEach(function (cell) {
      var num = cell.querySelector('.lp-stat-num');
      var text = cell.querySelector('.lp-stat-text');
      if (!num || !text || text.offsetTop <= num.offsetTop + num.offsetHeight / 2) return;
      cell.classList.add('is-below');
      // 下に回した 1 行にも入らないときは、変なところで折れないよう、元の 2 行の区切りで折る
      var line = parseFloat(getComputedStyle(text).lineHeight) || 20;
      if (text.offsetHeight > line * 1.5) cell.classList.add('is-below-wrap');
    });
  }
  if (stats.length) {
    layoutStats();
    // 幅が変わったときだけ並べ直す（高さの変化で何度も呼ばれないように）
    var lastWidth = 0;
    var onResize = function () {
      var w = stats[0].parentNode.clientWidth;
      if (w !== lastWidth) { lastWidth = w; layoutStats(); }
    };
    if (window.ResizeObserver) new ResizeObserver(onResize).observe(stats[0].parentNode);
    else window.addEventListener('resize', onResize);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(layoutStats);
  }

  // Kept for links or bookmarks that call the old global.
  window.toggleLanguage = toggleLanguage;
})();
