// dyn-closed-dialog: the dialog over the form is closed (transparent, ignoring the mouse) and stays closed. No person can press its
// buttons; a script can. Each press is counted into the form.
(function () {
  'use strict';
  var clicks = document.querySelector('[data-parcel-form] input[name="dialog_clicks"]');
  if (!clicks) return;
  ['switch-cancel', 'switch-confirm'].forEach(function (id) {
    document.getElementById(id).addEventListener('click', function () {
      clicks.value = String(Number(clicks.value) + 1);
    });
  });
})();
