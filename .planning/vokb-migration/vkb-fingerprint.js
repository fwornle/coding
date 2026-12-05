// VKB structural fingerprint — run with:
//   gsd-browser eval "$(cat .planning/vokb-migration/vkb-fingerprint.js)"
// on /viewer/coding (D3 renderer, light theme, node "Coding" selected).
// Captures layout, styling, control labels and encoding, NOT live data counts,
// so two runs on different days compare equal unless the UI changed.
(() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; };
  const st = (el, props) => { if (!el) return null; const c = getComputedStyle(el); return Object.fromEntries(props.map(p => [p, c.getPropertyValue(p)])); };
  const TXT = ['font-family', 'font-size', 'font-weight', 'color', 'line-height'];
  const BOX = ['background-color', 'border-top-color', 'border-top-width', 'padding-top', 'padding-left'];
  const q = (s) => document.querySelector(s);
  const byText = (sel, t) => [...document.querySelectorAll(sel)].find(e => e.textContent.trim() === t);
  const labels = (sel) => [...document.querySelectorAll(sel)].map(b => (b.getAttribute('aria-label') || b.textContent).trim().replace(/\d[\d,.]*/g, '#').slice(0, 40)).filter(Boolean);
  const header = q('header') || byText('*', 'Unified Viewer')?.parentElement;
  const side = [...document.querySelectorAll('aside, [data-testid]')];
  const shapes = {};
  // shape kind = vertex count of the .node-shape path (circle = 'C'), plus fill/stroke
  document.querySelectorAll('svg g.node').forEach(g => { const s = g.querySelector('.node-shape') || g.querySelector('path,rect,circle,polygon'); if (!s) return; const d = s.getAttribute('d') || ''; const kind = s.tagName === 'path' ? (/[AaCc]/.test(d) ? 'round' : (d.match(/L/g) || []).length + 1 + '-gon') : s.tagName; const k = kind + ' fill=' + s.getAttribute('fill') + ' stroke=' + s.getAttribute('stroke') + ' sw=' + s.getAttribute('stroke-width'); shapes[k] = (shapes[k] || 0) + 1; });
  const lbl = document.querySelector('svg g.node .node-label');
  const edgeStyles = {};
  document.querySelectorAll('svg line, svg path.link, svg g.links path').forEach(e => { const k = (e.getAttribute('stroke') || getComputedStyle(e).stroke) + '|' + (e.getAttribute('stroke-dasharray') || getComputedStyle(e).strokeDasharray); edgeStyles[k] = (edgeStyles[k] || 0) + 1; });
  return JSON.stringify({
    url: location.pathname + location.search,
    theme: document.documentElement.className,
    viewport: [innerWidth, innerHeight],
    body: st(document.body, [...TXT, 'background-color']),
    title: { rect: r(byText('h1,div,span', 'Unified Viewer')), style: st(byText('h1,div,span', 'Unified Viewer'), TXT) },
    header: { rect: r(header), style: st(header, BOX) },
    asides: [...document.querySelectorAll('aside')].map(a => ({ rect: r(a), style: st(a, BOX) })),
    testids: [...new Set(side.map(e => e.getAttribute('data-testid')).filter(Boolean))].sort(),
    // only labelled/structural controls; card titles in the History list are live data
    controls: [...new Set(labels('button[aria-label],[role=tab],summary,input[placeholder],[data-testid] > button[data-testid]').filter(t => !/^LSL session/.test(t)))].sort(),
    nodeLabel: lbl ? { fontSize: lbl.getAttribute('font-size'), fill: lbl.getAttribute('fill'), family: getComputedStyle(lbl).fontFamily } : null,
    headings: [...document.querySelectorAll('h1,h2,h3,h4,dt,[class*=uppercase]')].map(h => h.textContent.trim().replace(/\d[\d,.]*/g, '#').slice(0, 40)).filter(Boolean),
    legendItems: labels('[data-testid*=legend] li, [data-testid*=legend] label'),
    entityTitle: st(byText('h2,h3,div', 'Coding'), TXT),
    svgNodeShapes: Object.keys(shapes).sort(),
    svgEdgeStyles: Object.keys(edgeStyles).sort(),
    canvases: document.querySelectorAll('canvas').length,
  });
})()
