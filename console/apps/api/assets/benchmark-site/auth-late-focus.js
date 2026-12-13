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

  // The focus trap (E61.20, #1487): the username field gives its focus away right after every pointer press on it, to the element its
  // `data-focus-trap` names, as a sign-in dialog's focus trap does. A focus given by script (no pointer press) is kept.
  var trapped = document.querySelector('[data-focus-trap]');
  var away = trapped ? document.querySelector(trapped.getAttribute('data-focus-trap')) : null;
  if (trapped && away) {
    var pressed = false;
    trapped.addEventListener('pointerdown', function () {
      pressed = true;
    });
    trapped.addEventListener('focus', function () {
      if (!pressed) return;
      pressed = false;
      window.setTimeout(function () {
        away.focus();
      }, 0);
    });
    document.addEventListener('pointerup', function () {
      window.setTimeout(function () {
        pressed = false;
      }, 0);
    });
  }

  // How the password is typed (E61.7): trusted key presses once the field is ready, untrusted ones, and the median gap between the
  // trusted ones, copied into the form's hidden fields on submit. Numbers only: no key and no value leaves the field.
  var count = document.querySelector('[data-key-count]');
  var untrusted = document.querySelector('[data-key-untrusted]');
  var gapField = document.querySelector('[data-key-gap]');
  var times = [];
  var synthetic = 0;
  input.addEventListener('keydown', function (event) {
    if (!ready) return;
    if (!event.isTrusted) {
      synthetic++;
      return;
    }
    if (times.length < 200) times.push(event.timeStamp);
  });
  if (input.form && count && untrusted && gapField) {
    input.form.addEventListener('submit', function () {
      var gaps = [];
      for (var i = 1; i < times.length; i++) gaps.push(Math.max(0, Math.round(times[i] - times[i - 1])));
      gaps.sort(function (a, b) {
        return a - b;
      });
      count.value = String(times.length);
      untrusted.value = String(synthetic);
      gapField.value = String(gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0);
    });
  }
})();
