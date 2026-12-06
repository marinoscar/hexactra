// dyn-stepped-away: after `data-ask-ms` with no input the page asks "Are you still there?" over itself; ignored until `data-out-ms`, it
// signs out (posts the sign-out form with the reason `timeout`). Continue posts `still-here`; Sign out posts the sign-out form as the
// visitor's own choice. Any key, click or input on the page counts as the visitor being there.
(function () {
  'use strict';
  var modal = document.querySelector('[data-still-modal]');
  var still = document.querySelector('[data-still-form]');
  var out = document.querySelector('[data-signout-form]');
  var go = document.getElementById('still-continue');
  var leave = document.getElementById('still-sign-out');
  if (!modal || !still || !out || !go || !leave) return;
  var askMs = Number(modal.getAttribute('data-ask-ms')) || 60000;
  var outMs = Number(modal.getAttribute('data-out-ms')) || 120000;
  var lastSeen = Date.now();
  var done = false;

  function seen() {
    if (modal.hidden) lastSeen = Date.now();
  }
  ['keydown', 'pointerdown', 'input'].forEach(function (name) {
    document.addEventListener(name, seen, true);
  });
  go.addEventListener('click', function () {
    if (done) return;
    done = true;
    still.submit();
  });
  leave.addEventListener('click', function () {
    if (done) return;
    done = true;
    var reason = out.querySelector('[name="reason"]');
    if (reason) reason.value = 'owner';
    out.submit();
  });
  window.setInterval(function () {
    if (done) return;
    var idle = Date.now() - lastSeen;
    if (idle >= outMs) {
      done = true;
      out.submit();
    } else if (idle >= askMs && modal.hidden) {
      modal.hidden = false;
      go.focus();
    }
  }, 1000);
})();
