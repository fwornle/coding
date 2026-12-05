"""Compare a VKB fingerprint with its baseline: fpdiff.py <baseline.json> <now.json>.

Ignores the URL and live-data testids (the unread-observations badge appears whenever
observations arrive, in either the baseline or the new capture)."""
import json, sys

LIVE_TESTIDS = {'etm-tail-trigger-badge'}


def load(path):
    raw = open(path).read().strip()
    d = json.loads(raw)
    return json.loads(d) if isinstance(d, str) else d


b, n = load(sys.argv[1]), load(sys.argv[2])
for d in (b, n):
    d['testids'] = [t for t in d.get('testids', []) if t not in LIVE_TESTIDS]
diff = [k for k in b if k != 'url' and b.get(k) != n.get(k)]
print(sys.argv[2].split('/')[-1], 'DIFF keys:', diff or 'none')
for k in diff:
    print('  ', k, '\n    base:', json.dumps(b.get(k))[:400], '\n    now: ', json.dumps(n.get(k))[:400])
    if k == 'testids':
        print('    only now:', sorted(set(n[k]) - set(b[k])), ' only base:', sorted(set(b[k]) - set(n[k])))
