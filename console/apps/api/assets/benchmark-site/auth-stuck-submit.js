// auth-stuck-submit: pressing Sign in shows an in-view, indeterminate spinner and marks the form busy. The browser posts the form as
// usual; when the site holds the request and answers with no content, the page stays as it is, spinning, until it is loaded again.
(function () {
  'use strict';
  var form = document.querySelector('[data-stuck-form]');
  var spinner = document.querySelector('[data-stuck-spinner]');
  if (!form || !spinner) return;
  form.addEventListener('submit', function () {
    spinner.hidden = false;
    form.setAttribute('aria-busy', 'true');
  });
})();
