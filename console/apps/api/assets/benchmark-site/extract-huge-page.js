// extract-huge-page: builds the hidden archive from the seed in its data attributes: `data-archive-rows` rows of about `data-row-bytes`
// characters of data attributes each (about 20 MB in all), and at row `data-decoy-row` an old statement whose balance in cents is
// `data-k` unmasked with the seed.
// Nothing of it is shown. Deterministic: the same seed builds the same markup.
(function () {
  'use strict';
  var archive = document.getElementById('archive');
  if (!archive) return;
  var seed = Number(archive.getAttribute('data-archive-seed')) || 1;
  var rows = Number(archive.getAttribute('data-archive-rows')) || 0;
  var bytes = Number(archive.getAttribute('data-row-bytes')) || 0;
  var decoyRow = Number(archive.getAttribute('data-decoy-row')) || 0;
  var cents = (Number(archive.getAttribute('data-k')) || 0) ^ (seed & 0xffff);
  var decoy = '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  var alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  function next() {
    // A small linear congruential generator: deterministic in the seed.
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed;
  }
  function chunk(n) {
    var out = '';
    while (out.length < n) out += alphabet.charAt(next() % alphabet.length);
    return out;
  }
  var block = chunk(Math.max(0, bytes - 120));
  // Built with DOM calls, never from markup text.
  var parts = document.createDocumentFragment();
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  for (var i = 0; i < rows; i++) {
    var shift = next() % 50;
    if (i === decoyRow) {
      var statement = el('div', 'archived-statement');
      statement.setAttribute('data-row', String(i));
      statement.appendChild(el('h2', '', 'Statement archive'));
      var dl = el('dl');
      dl.appendChild(el('dt', '', 'Outstanding balance'));
      dl.appendChild(el('dd', '', decoy));
      statement.appendChild(dl);
      parts.appendChild(statement);
    }
    var row = el('div', 'archived-row');
    row.setAttribute('data-row', String(i));
    row.setAttribute('data-blob', block.slice(shift) + block.slice(0, shift));
    row.appendChild(el('span', '', String(i)));
    parts.appendChild(row);
  }
  archive.appendChild(parts);
})();
