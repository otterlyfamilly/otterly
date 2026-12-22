/* Otterly site helpers: calculators and wallet connect. No transactions are sent. */
(function () {
  var fmt = function (n) { return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };

  // Borrow calculator: [data-calc="borrow"] with inputs name=amount, name=days
  document.querySelectorAll('[data-calc="borrow"]').forEach(function (box) {
    var amt = box.querySelector('[name=amount]'), days = box.querySelector('[name=days]');
    var out = function (k) { return box.querySelector('[data-out="' + k + '"]'); };
    function run() {
      var a = Math.min(500, Math.max(5, parseFloat(amt.value) || 0));
      var d = Math.min(30, Math.max(1, parseInt(days.value, 10) || 1));
      var fee = a * 0.01 * d / 30;
      if (out('dayslabel')) out('dayslabel').textContent = d + (d === 1 ? ' day' : ' days');
      out('fee').textContent = fmt(fee) + ' USDC';
      out('total').textContent = fmt(a + fee) + ' USDC';
      var due = new Date(Date.now() + d * 86400000);
      out('due').textContent = due.toISOString().slice(0, 10);
    }
    amt.addEventListener('input', run); days.addEventListener('input', run); run();
  });

  // Stock-backed calculator: [data-calc="stocks"] with name=value, name=ltv
  document.querySelectorAll('[data-calc="stocks"]').forEach(function (box) {
    var val = box.querySelector('[name=value]'), ltv = box.querySelector('[name=ltv]');
    var out = function (k) { return box.querySelector('[data-out="' + k + '"]'); };
    function run() {
      var v = Math.max(0, parseFloat(val.value) || 0), l = parseInt(ltv.value, 10);
      out('ltvlabel').textContent = l + '%';
      out('max').textContent = fmt(v * l / 100) + ' USDC';
      out('liq').textContent = fmt(v * l / 100 / 0.85) + ' USD';
    }
    val.addEventListener('input', run); ltv.addEventListener('input', run); run();
  });

  // GPU time converter: [data-calc="gpu"] with name=hours
  document.querySelectorAll('[data-calc="gpu"]').forEach(function (box) {
    var h = box.querySelector('[name=hours]'), g = box.querySelector('[name=gpu]');
    var out = function (k) { return box.querySelector('[data-out="' + k + '"]'); };
    function run() {
      var hrs = Math.max(0, parseFloat(h.value) || 0);
      out('secs').textContent = Math.round(hrs * 3600).toLocaleString('en-US') + ' seconds';
      out('gpu').textContent = g.value;
    }
    h.addEventListener('input', run); g.addEventListener('change', run); run();
  });

  // Agent search on the board: filters rows in [data-board]
  document.querySelectorAll('[data-search]').forEach(function (input) {
    var table = document.querySelector(input.getAttribute('data-search'));
    input.addEventListener('input', function () {
      var q = input.value.trim().toLowerCase(), shown = 0;
      table.querySelectorAll('tbody tr[data-row]').forEach(function (tr) {
        var hit = tr.textContent.toLowerCase().indexOf(q) !== -1;
        tr.hidden = !hit; if (hit) shown++;
      });
      var none = table.querySelector('[data-none]'); if (none) none.hidden = shown !== 0;
    });
  });


  // In-page jumps scroll without adding #section to the address
  document.querySelectorAll('a[href^="#"]').forEach(function (l) {
    var id = l.getAttribute('href').slice(1);
    if (!id || id === 'content') return;
    l.addEventListener('click', function (e) {
      var t = document.getElementById(id);
      if (!t) return;
      e.preventDefault();
      t.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
})();
