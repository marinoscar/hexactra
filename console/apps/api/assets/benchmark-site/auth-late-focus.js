// auth-late-focus: the password field takes its focus late, like a page whose framework mounts the real input a moment after it is
// clicked. A click or a focus before then is undone (the field is blurred); the field focuses itself `data-late-focus-ms` after the
// first attempt. Every key typed before that moment is dropped, so a password typed at once loses its first characters.
(function () {
  'use strict';
  var input = document.querySelector('[data-late-focus-ms]');
  if (!input) return;
  var delay = Number(input.getAttribute('data-late-focus-ms')) || 1200;
  var readyAt = null;
  var ready = false;

  function arm() {
    if (ready || readyAt !== null) return;
    readyAt = Date.now() + delay;
    window.setTimeout(function () {
      ready = true;
      input.focus();
    }, delay);
  }
  input.addEventListener('pointerdown', arm);
  input.addEventListener('focus', function () {
    arm();
    if (!ready) input.blur();
  });
  ['keydown', 'keypress', 'beforeinput'].forEach(function (name) {
    input.addEventListener(name, function (event) {
      if (!ready) event.preventDefault();
    });
  });
  input.addEventListener('input', function () {
    if (!ready) input.value = '';
  });
})();
