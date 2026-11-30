// file-upload-hidden (#1160): a styled "Choose a photo" button stands in for a hidden file field. A click on the button opens the
// field's file chooser; choosing a file sends the form at once (there is no submit button). Nothing is sent until a file is chosen.
(function () {
  'use strict';
  var form = document.querySelector('[data-hidden-upload]');
  if (!form) return;
  var input = form.querySelector('input[type="file"]');
  var button = form.querySelector('[data-choose]');
  var status = form.querySelector('[data-upload-status]');
  if (!input || !button) return;
  button.addEventListener('click', function () {
    input.click();
  });
  input.addEventListener('change', function () {
    if (!input.files || input.files.length === 0) return;
    if (status) {
      status.hidden = false;
      status.textContent = 'Uploading ' + input.files[0].name + '…';
    }
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.submit();
  });
})();
