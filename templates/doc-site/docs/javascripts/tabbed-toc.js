/**
 * Synchronises the right-sidebar TOC with the active content tab.
 *
 * The long pages on this site are tiered: the whole body sits in one pymdownx.tabbed set
 * with a "Quick" block and a "Deep Dive" block. Markdown does not know about tabs, so the
 * `toc` extension emits headings from BOTH tiers into a single sidebar list — a reader on
 * the 3-minute Quick tab would otherwise be looking at a contents list mostly made of
 * headings that are not on screen and cannot be scrolled to.
 *
 * This hides the TOC entries whose anchors live in an inactive tab, so the sidebar always
 * describes what is actually being read.
 *
 * Originally from the `coding` repo (docs-content/javascripts/tabbed-toc.js), which
 * runs 3-tier pages; nothing here is tier-count-specific, because the logic keys off which
 * radio input is checked rather than off the tier labels. It also leaves non-tier tab sets
 * alone for the same reason. The href fragment is decoded before being compared to the
 * heading id, because Material percent-encodes non-ASCII anchors in the TOC while the id
 * attribute itself is literal.
 */
(function () {
  "use strict";

  function updateToc() {
    var tocs = document.querySelectorAll(".md-nav--secondary");
    if (!tocs.length) return;

    var tabbedSets = document.querySelectorAll(".tabbed-set");
    if (!tabbedSets.length) return;

    // A heading is hidden if it lives in an unchecked tab. It is visible if it lives in a
    // checked one, or in no tab at all. Both sets are collected because a page may hold
    // several tabbed sets, and an id that is visible anywhere must stay visible.
    var hiddenIds = new Set();
    var visibleIds = new Set();

    tabbedSets.forEach(function (set) {
      var inputs = set.querySelectorAll(':scope > input[type="radio"]');
      var blocks = set.querySelectorAll(":scope > .tabbed-content > .tabbed-block");

      inputs.forEach(function (input, idx) {
        var block = blocks[idx];
        if (!block) return;

        block.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach(function (h) {
          if (!h.id) return;
          (input.checked ? visibleIds : hiddenIds).add(h.id);
        });
      });
    });

    // Material renders the TOC twice — once for the desktop sidebar, once for the mobile
    // drawer. Updating only the first leaves the drawer showing every tier.
    tocs.forEach(function (toc) {
      toc.querySelectorAll("a.md-nav__link").forEach(function (link) {
        var href = link.getAttribute("href");
        if (!href) return;

        // The fragment is taken from the LAST "#", not by assuming the href starts with one.
        // With `navigation.instant` enabled — as it is on this site, unlike the `coding` repo
        // this was ported from — Material rewrites TOC links to ABSOLUTE urls
        // ("http://host/page/#heading"), so the original `href.charAt(0) !== "#"` guard
        // skipped every link and the sidebar was never filtered at all. Measured in the live
        // DOM: 44 of 44 entries visible with Quick active.
        var hash = href.indexOf("#");
        if (hash === -1) return;

        var id = href.slice(hash + 1);
        try {
          id = decodeURIComponent(id);
        } catch (e) {
          // Malformed escape sequence — compare the raw fragment rather than throwing and
          // leaving the rest of the TOC unprocessed.
        }

        var li = link.closest("li");
        if (!li) return;

        li.style.display = hiddenIds.has(id) && !visibleIds.has(id) ? "none" : "";
      });
    });
  }

  // Material exposes `document$` as an RxJS subject that emits on EVERY page render,
  // including the ones `navigation.instant` performs by swapping content without a document
  // load. DOMContentLoaded alone fires once per real navigation, so on an instant-navigated
  // page the sidebar would keep whatever filtering the previous page left behind.
  if (typeof window.document$ !== "undefined" && window.document$ && window.document$.subscribe) {
    window.document$.subscribe(function () {
      requestAnimationFrame(updateToc);
    });
  } else if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", updateToc);
  } else {
    updateToc();
  }

  // Delegated, because the radio inputs are replaced whenever Material swaps page content.
  document.addEventListener("change", function (e) {
    if (e.target && e.target.matches && e.target.matches('.tabbed-set > input[type="radio"]')) {
      requestAnimationFrame(updateToc);
    }
  });

  // content.tabs.link syncs the tier across every tabbed set on the page and persists the
  // choice between pages; it navigates by hash rather than firing `change` on each input.
  window.addEventListener("hashchange", function () {
    requestAnimationFrame(updateToc);
  });
})();
