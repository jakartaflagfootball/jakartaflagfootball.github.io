"""Copy Reclub player IDs from osz4_player_id_map.csv into data/reclub_rosters.csv.

Usage (from the repo root):
    python3 scripts/fill_osz4_player_ids.py scripts/osz4_player_id_map.csv data/reclub_rosters.csv
Roster rows are matched on competition_participant_id = "osz4:<roster_key>".
Only rows with a reclub_player_id filled in the map are touched; re-running is safe.
"""
import csv, sys
mp, rp = sys.argv[1], sys.argv[2]
ids = {'osz4:' + r['roster_key']: r['reclub_player_id'].strip() for r in csv.DictReader(open(mp)) if r['reclub_player_id'].strip()}
with open(rp, newline='') as f:
    rows = list(csv.DictReader(f)); cols = rows[0].keys()
n = 0
for r in rows:
    pid = ids.get(r['competition_participant_id'])
    if pid and r['player_id'] != pid: r['player_id'] = pid; n += 1
with open(rp, 'w', newline='') as f:
    w = csv.DictWriter(f, fieldnames=list(cols), lineterminator='\r\n'); w.writeheader(); w.writerows(rows)
print(f'{n} roster rows updated; {len(ids)} IDs in map')
