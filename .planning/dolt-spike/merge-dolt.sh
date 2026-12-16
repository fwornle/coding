#!/usr/bin/env bash
# Step 4: two machines, one remote, concurrent edits -> what does `dolt pull` do?
# Usage: merge-dolt.sh <spike-dir>
set -u
S="$1"; R="$S/remote"; M1="$S/m1/kg"; M2="$S/m2/kg"
E1=019eb544-0ee7-7283-b559-e614ac9f180c   # S1 different columns of one entity
E2=019eb544-0eea-702a-8a52-7d34c67b3f4e   # S2 same column, different values
E3=019eb544-0eee-757a-92ab-31d77b52811f   # S3 delete vs edit
E4=019eb544-0ef3-7961-a9d1-77058aa2994d   # S4 different keys inside the metadata JSON cell
E5=019eb544-0efa-7be8-9960-aa15ec3a1ae3   # S6 one side adds a relation to it, the other deletes it
E6=019eb544-0f05-75ba-a64b-7ae8e00dd0fd   # S5 both sides add new relations from it

rm -rf "$R" "$S/m1" "$S/m2"; mkdir -p "$R" "$S/m1" "$S/m2"
q() { (cd "$1" && dolt sql -q "$2"); }

# publish machine A's repo (loaded via sql-server) to a file remote, clone twice
(cd "$S/a/kg" && dolt sql -q "CALL DOLT_REMOTE('add','origin','file://$R'); CALL DOLT_PUSH('origin','main');" >/dev/null)
(cd "$S/m1" && dolt clone "file://$R" kg >/dev/null) && (cd "$S/m2" && dolt clone "file://$R" kg >/dev/null)

q "$M1" "
UPDATE entities SET description='m1 rewrote the description' WHERE id='$E1';
UPDATE entities SET description='m1 says A' WHERE id='$E2';
DELETE FROM relations WHERE from_id='$E3' OR to_id='$E3'; DELETE FROM entities WHERE id='$E3';
UPDATE entities SET metadata=JSON_SET(metadata,'$.confidence',0.91) WHERE id='$E4';
INSERT INTO relations VALUES ('$E6','spike_m1','$E1',NULL,NULL,NULL);
DELETE FROM relations WHERE from_id='$E5' OR to_id='$E5'; DELETE FROM entities WHERE id='$E5';
CALL DOLT_COMMIT('-a','-m','m1 edits');" >/dev/null
q "$M2" "
UPDATE entities SET role='m2 set the role' WHERE id='$E1';
UPDATE entities SET description='m2 says B' WHERE id='$E2';
UPDATE entities SET description='m2 edited after m1 deleted' WHERE id='$E3';
UPDATE entities SET metadata=JSON_SET(metadata,'$.topic','m2 topic') WHERE id='$E4';
INSERT INTO relations VALUES ('$E6','spike_m2','$E2',NULL,NULL,NULL);
INSERT INTO relations VALUES ('$E1','spike_m2_to_deleted','$E5',NULL,NULL,NULL);
CALL DOLT_COMMIT('-a','-m','m2 edits');" >/dev/null

(cd "$M1" && dolt push origin main >/dev/null 2>&1) && echo "m1 pushed"
echo "=== m2: dolt pull ==="
(cd "$M2" && dolt pull origin main 2>&1 | tail -5)
echo "=== conflicts summary ==="
q "$M2" "SELECT * FROM dolt_conflicts;"
echo "=== entity conflicts (id, which column, ours vs theirs) ==="
q "$M2" "SELECT our_id, their_id, our_diff_type, their_diff_type,
  LEFT(base_description,25) base_desc, LEFT(our_description,25) our_desc, LEFT(their_description,25) their_desc,
  JSON_EXTRACT(our_metadata,'$.confidence') our_conf, JSON_EXTRACT(their_metadata,'$.confidence') their_conf,
  JSON_UNQUOTE(JSON_EXTRACT(our_metadata,'$.topic'))='m2 topic' our_topic_m2
  FROM dolt_conflicts_entities;"
echo "=== relations conflicts ==="
q "$M2" "SELECT COUNT(*) FROM dolt_conflicts_relations;"
echo "=== state of non-conflicting changes in m2 working set ==="
q "$M2" "SELECT id, LEFT(description,30) description, role,
  JSON_EXTRACT(metadata,'$.confidence') conf, JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.topic')) topic
  FROM entities WHERE id IN ('$E1','$E4');"
q "$M2" "SELECT from_id, type, to_id FROM relations WHERE type LIKE 'spike_%';"
q "$M2" "SELECT COUNT(*) AS dangling_relations FROM relations r LEFT JOIN entities e ON e.id=r.to_id WHERE e.id IS NULL;"
