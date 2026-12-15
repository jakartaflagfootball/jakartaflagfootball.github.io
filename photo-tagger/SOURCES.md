# Photo Room: many Drive links, one folder tree

The Photo Room (`photo-tagger/app.js`) shows every photo in one tree:

```
All photos
├── Events
│   ├── Open SZN 4
│   │   └── WEEK 1 / @KVN_MEDIA Orcas vs Sharks / FIRST HALF …   (the Drive link's own folders)
│   ├── Open SZN 3
│   └── 8v8 2024
└── Other links
    └── Community session Jan 2023                              (a link with no event)
```

Search, shot-type chips, suggested names, sorting, the shortlist filter and "Download these" all work on
whichever folder is open, at any depth. The open folder is in the URL (`#/Events/Open%20SZN%203/DAY%201`),
so a folder link can be shared, and Back goes up a level.

## What run.py has to change

`run.py` lives on the media Mac (`jff-photo-tagger/`). The page already reads the new fields below and
falls back to old results, which it shows as a single event (`results.event`, or "This season").

1. Read a list of Drive links instead of one folder, e.g. `sources.json` next to `run.py`:

   ```json
   [
     { "id": "szn4", "name": "Open SZN 4 photos", "event": "Open SZN 4", "date": "2026-11", "url": "https://drive.google.com/drive/folders/…" },
     { "id": "szn3", "name": "Open SZN 3 photos", "event": "Open SZN 3", "date": "2025-10", "url": "https://drive.google.com/drive/folders/…" },
     { "id": "comm23", "name": "Community session Jan 2023", "event": null, "url": "https://drive.google.com/drive/folders/…" }
   ]
   ```

   `id` must never change once photos are tagged (it's part of every game key). Two links can share one
   `event` (two photographers at the same tournament); they merge into one event folder. `date` orders
   events newest first.

2. In `results.json`:
   - add `"sources": [...]` (the list above; `url` is optional),
   - give every photo `"source": "<id>"`, with `folder` the path *inside that link* (as today),
   - key `games` as `"<source id>:<folder>"` so the same folder name in two links doesn't collide.

3. Keep everything else in one run: one `results.json.gz`, one set of face groups (so a player's face from
   2023 joins their 2026 group), one CLIP fingerprint file with rows in `photos` order.

4. Only process photos that are new since the last run (key by Drive file id). Re-scoring the whole
   archive every Saturday will get slow once older seasons are in.

## Drive access

- Each old link has to be readable by the Google account `run.py` uses.
- Grid previews and downloads load straight from Drive in the viewer's browser, so designers need access
  too: either "anyone with the link can view" on the folder, or share it with each designer's Google account.
  A photo they can't open shows as a blank card.
- Old folders that are shortcuts or live in someone else's Drive: copy or add them to the JFF shared drive
  first, otherwise the links break when that person cleans up.

## Limits to know

- Quality scores (clarity, action, moment, look) are ranked within each game, so a 90 in Open SZN 1 and a
  90 in Open SZN 4 mean "top of its game", not equal photos. Phone shots from 2021 will look worse on
  overall than DSLR shots from this season; sort inside an event folder for fair comparisons.
- Face suggestions use this season's roster (`vote/roster.js`). Players who've left still group by face,
  but they'll need typing in by hand rather than tapping a suggestion.
- "week 3" in search reads the week from folder names, so it means week 3 of whichever event folders are
  open. Open an event first for an exact answer.
