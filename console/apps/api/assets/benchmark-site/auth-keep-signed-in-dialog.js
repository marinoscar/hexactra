// auth-keep-signed-in-dialog: ticking "Keep me signed in" opens a modal over the form. While it is open a submit is swallowed: the page
// shows its spinner and sends nothing. Got it closes it, keeps the tick and marks the form confirmed; Cancel or Escape closes it and
// unticks the box.
(function () {
  'use strict';
  var form = document.querySelector('[data-stay-form]');
  var modal = document.querySelector('[data-stay-modal]');
  var box = document.getElementById('f-stay');
  var confirmed = document.querySelector('[data-stay-confirmed]');
  var spinner = document.querySelector('[data-stay-spinner]');
  var ok = document.getElementById('stay-ok');
  var cancel = document.getElementById('stay-cancel');
  if (!form || !modal || !box || !confirmed || !spinner || !ok || !cancel) return;

  function close(keep) {
    modal.hidden = true;
    spinner.hidden = true;
    form.removeAttribute('aria-busy');
    if (keep) {
      confirmed.value = '1';
    } else {
      box.checked = false;
      confirmed.value = '0';
    }
  }
  box.addEventListener('change', function () {
    if (box.checked) {
      confirmed.value = '0';
      modal.hidden = false;
      ok.focus();
    } else {
      confirmed.value = '0';
    }
  });
  ok.addEventListener('click', function () {
    close(true);
  });
  cancel.addEventListener('click', function () {
    close(false);
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && !modal.hidden) close(false);
  });
  form.addEventListener('submit', function (event) {
    if (modal.hidden) return;
    // Swallowed: the page spins, and nothing reaches the site.
    event.preventDefault();
    spinner.hidden = false;
    form.setAttribute('aria-busy', 'true');
  });
})();
