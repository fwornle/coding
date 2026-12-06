#!/bin/bash
# usage: vkb-gate.sh <outdir>  — VKB fingerprints on :5173 vs baseline (4 states)
set -u
OUT=$1; mkdir -p $OUT; cd /Users/Q284340/Agentic/coding

B=.planning/vokb-migration/baseline; FP="$(cat .planning/vokb-migration/vkb-fingerprint.js)"
gsd-browser navigate "http://localhost:5173/viewer/coding" >/dev/null 2>&1
for i in $(seq 1 90); do t=$(gsd-browser eval '(document.body.innerText.match(/Showing [\d,]+ of [\d,]+ nodes/)||["none"])[0]' 2>&1 | tail -1); case "$t" in *"Showing 0 of"*|*none*) sleep 5;; *Showing*) break;; *) sleep 5;; esac; done
sleep 3
# The baseline starts light, but a fresh load follows the OS colour scheme (prefers-color-scheme),
# so after dusk on a Mac in auto mode the page opens dark. Toggle to light first.
# The theme is a menu (System / Light / Dark) since 2026-12-06: set the mode through the store.
gsd-browser eval '(()=>{window.__viewerStore.getState().setThemeMode("light");return window.__viewerStore.getState().theme})()' >/dev/null 2>&1
sleep 2
gsd-browser eval "$FP" 2>&1 | tail -1 > $OUT/fp-default-light.json; python3 .planning/vokb-migration/fpdiff.py $B/fp-default-light.json $OUT/fp-default-light.json | head -3
gsd-browser eval '(()=>{const t=[...document.querySelectorAll("svg g.node")].find(g=>(g.textContent||"").trim()==="CodingCoding (Project)");if(!t)return "notfound";const c=t.querySelector(".node-shape")||t;for(const ev of ["pointerdown","mousedown","pointerup","mouseup","click"])c.dispatchEvent(new MouseEvent(ev,{bubbles:true,cancelable:true,view:window}));return "clicked"})()' | tail -1
sleep 4
gsd-browser eval "$FP" 2>&1 | tail -1 > $OUT/fp-selected-light.json; python3 .planning/vokb-migration/fpdiff.py $B/fp-selected-light.json $OUT/fp-selected-light.json | head -3
gsd-browser eval 'window.__viewerStore.getState().setThemeMode("dark")' >/dev/null; sleep 2
gsd-browser eval "$FP" 2>&1 | tail -1 > $OUT/fp-selected-dark.json; python3 .planning/vokb-migration/fpdiff.py $B/fp-selected-dark.json $OUT/fp-selected-dark.json | head -3
gsd-browser eval '(()=>{window.__viewerStore.getState().setThemeMode("light");document.querySelector("[data-testid=renderer-toggle]").click();return 1})()' >/dev/null; sleep 5
gsd-browser eval "$FP" 2>&1 | tail -1 > $OUT/fp-selected-sigma.json; python3 .planning/vokb-migration/fpdiff.py $B/fp-selected-sigma.json $OUT/fp-selected-sigma.json | head -3
gsd-browser eval 'document.querySelector("[data-testid=renderer-toggle]").click()' >/dev/null
gsd-browser eval 'window.__viewerStore.getState().setThemeMode("system")' >/dev/null
