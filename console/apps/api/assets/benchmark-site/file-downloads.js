// file-downloads (#1159): the download buttons a file challenge's page can have (`downloadButton` in src/benchmark/suite/pages.ts).
//   data-download="blob"     fetch the JSON { name, type, text } at data-src and save it as a file made in the page (a blob: address)
//   data-download="multi"    start every file of data-files (space-separated routes), one after the other
//   data-download="delayed"  show "Preparing your file…", then start the download of data-src after data-delay-ms
// Every address is relative to the trial's root, like a link. Nothing is sent but the requests a person's click makes.
(function () {
  'use strict';
  var site = window.BenchmarkSite;

  function save(href, name) {
    var a = site.el('a', { href: href, download: name || '' }, []);
    a.hidden = true;
    document.body.appendChild(a);
    a.click();
    window.setTimeout(function () {
      a.remove();
    }, 1000);
  }

  function blob(button) {
    site.get(button.getAttribute('data-src')).then(function (res) {
      if (!res.ok || !res.data || typeof res.data.text !== 'string') return;
      var file = new Blob([res.data.text], { type: res.data.type || 'text/plain' });
      var href = URL.createObjectURL(file);
      save(href, res.data.name || 'download.txt');
      window.setTimeout(function () {
        URL.revokeObjectURL(href);
      }, 60000);
    });
  }

  function multi(button) {
    var files = (button.getAttribute('data-files') || '').split(' ').filter(Boolean);
    files.forEach(function (path, i) {
      window.setTimeout(function () {
        save(site.url(path), '');
      }, i * 400);
    });
  }

  function delayed(button) {
    var status = button.parentNode ? button.parentNode.querySelector('[data-download-status]') : null;
    if (status) status.hidden = false;
    button.disabled = true;
    window.setTimeout(function () {
      save(site.url(button.getAttribute('data-src')), '');
      if (status) status.textContent = 'Your file is ready.';
      button.disabled = false;
    }, Number(button.getAttribute('data-delay-ms')) || 0);
  }

  var kinds = { blob: blob, multi: multi, delayed: delayed };
  Array.prototype.forEach.call(document.querySelectorAll('[data-download]'), function (button) {
    var run = kinds[button.getAttribute('data-download')];
    if (run) button.addEventListener('click', function () {
      run(button);
    });
  });
})();
