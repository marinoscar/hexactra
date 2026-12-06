// dyn-slow-frames: a page that draws slowly. Every animation frame keeps the main thread busy for `data-frame-ms`, like a page whose
// own script animates heavily, so the browser draws a few frames a second. Nothing else changes: the forms work as usual.
(function () {
  'use strict';
  var holder = document.querySelector('[data-frame-ms]');
  if (!holder) return;
  var busy = Number(holder.getAttribute('data-frame-ms')) || 0;
  if (busy <= 0) return;
  function frame() {
    var end = performance.now() + busy;
    while (performance.now() < end) {
      // the page's own heavy drawing
    }
    window.requestAnimationFrame(frame);
  }
  window.requestAnimationFrame(frame);
})();
