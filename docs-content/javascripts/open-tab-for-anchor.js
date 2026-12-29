/**
 * A link to a heading inside a tab that is not open lands on nothing. Open the
 * tab that holds the heading, then scroll to it.
 */
(function () {
  "use strict";

  function open(input) {
    keepingChoice(function () {
      input.checked = true;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  // Following a link is not choosing a tab: keep the choice Material remembers for other pages.
  function keepingChoice(change) {
    var kept = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var key = localStorage.key(i);
        if (/__tabs$/.test(key)) kept.push([key, localStorage.getItem(key)]);
      }
    } catch (e) { /* storage blocked: nothing is remembered either */ }
    change();
    setTimeout(function () {
      try {
        Object.keys(localStorage).filter(function (k) { return /__tabs$/.test(k); }).forEach(function (k) { localStorage.removeItem(k); });
        kept.forEach(function (k) { localStorage.setItem(k[0], k[1]); });
      } catch (e) { /* as above */ }
    }, 100);
  }

  function reveal() {
    var id;
    try { id = decodeURIComponent(location.hash.slice(1)); } catch (e) { return; }
    var target = id && document.getElementById(id);
    // Material's own tab anchors (#__tabbed_1_2) are the inputs themselves.
    if (!target || target.matches("input")) return;
    var opened = false;
    for (var block = target.closest(".tabbed-block"); block; block = block.parentElement.closest(".tabbed-block")) {
      var set = block.closest(".tabbed-set");
      var index = Array.prototype.indexOf.call(block.parentElement.children, block);
      var input = set.querySelectorAll(':scope > input[type="radio"]')[index];
      if (input && !input.checked) {
        open(input);
        opened = true;
      }
    }
    if (opened) requestAnimationFrame(function () { target.scrollIntoView(); });
  }

  window.addEventListener("hashchange", reveal);
  // After Material has restored the reader's last tab, which happens on load.
  if (document.readyState === "complete") reveal();
  else window.addEventListener("load", function () { setTimeout(reveal, 0); });
})();
