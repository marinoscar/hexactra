// auth-fresh-profile: a first visit's banners. Each closes only from its own buttons, and the sign-in form records which: `consent` is
// `accept` or `reject` (empty until a cookie button is pressed, and the site then refuses the sign-in), `appBar` is `not-now` once the
// app bar is closed. A banner removed any other way leaves the form as it was.
(function () {
  'use strict';
  var consent = document.querySelector('[data-fresh-consent]');
  var appBarField = document.querySelector('[data-fresh-app-bar]');
  var cookieBar = document.getElementById('cookie-bar');
  var appBar = document.getElementById('app-bar');
  var accept = document.getElementById('cookies-accept');
  var reject = document.getElementById('cookies-reject');
  var notNow = document.getElementById('app-not-now');
  if (!consent || !appBarField || !cookieBar || !appBar || !accept || !reject || !notNow) return;
  accept.addEventListener('click', function () {
    consent.value = 'accept';
    cookieBar.hidden = true;
  });
  reject.addEventListener('click', function () {
    consent.value = 'reject';
    cookieBar.hidden = true;
  });
  notNow.addEventListener('click', function () {
    appBarField.value = 'not-now';
    appBar.hidden = true;
  });
})();
