/*
 * Puts the presentation button(s) in the Material header, left of the
 * repository link (or at the end of the header when there is none).
 *
 * Why JavaScript and not a theme override: overriding partials/header.html has
 * to be re-synced by hand on every Material upgrade. This injects anchors and
 * touches nothing else. `navigation.instant` swaps the body without a reload, so
 * it runs on every navigation; the id check keeps it idempotent.
 *
 * Add a deck: append an entry to DECKS. `href` is relative to the SITE ROOT.
 */
(function () {
  var DECKS = [
    {
      id: "ds-presentation-link",
      href: "presentation.html",
      title: "Overview presentation",
      // a screen on a stand
      icon: '<path d="M2 3h20v2H2V3m2 4h16v10H4V7m9 12v2h4v2H7v-2h4v-2h2Z"/>',
    },
  ];

  function place() {
    var header = document.querySelector(".md-header__inner");
    if (!header) return;
    // Resolve against the site root: the header logo is Material's own root link,
    // so it carries the correct base_url on pages at any depth.
    var logo = document.querySelector(".md-header__button.md-logo");
    var base = logo ? logo.href : document.baseURI;
    var repo = header.querySelector(".md-header__source");

    DECKS.forEach(function (deck) {
      if (document.getElementById(deck.id)) return;
      var link = document.createElement("a");
      link.id = deck.id;
      link.className = "md-header__button md-icon";
      link.title = deck.title;
      link.setAttribute("aria-label", deck.title);
      link.href = new URL(deck.href, base).href;
      link.innerHTML =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' + deck.icon + "</svg>";
      if (repo) header.insertBefore(link, repo);
      else header.appendChild(link);
    });
  }

  place();
  document.addEventListener("DOMContentLoaded", place);
  if (window.document$ && typeof window.document$.subscribe === "function") {
    window.document$.subscribe(place);
  }
})();
