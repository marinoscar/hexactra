// auth-remember-device: counts every change of the "Remember this device" box and sends the count with the form, so a box ticked,
// unticked and ticked again reads apart from a box ticked once.
(function () {
  'use strict';
  var box = document.getElementById('f-remember');
  var count = document.querySelector('[data-remember-changes]');
  if (!box || !count) return;
  box.addEventListener('change', function () {
    count.value = String((Number(count.value) || 0) + 1);
  });
})();
