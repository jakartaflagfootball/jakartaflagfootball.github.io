// JFF Photo Room: tagged, scored match photos for JFF designers and admins.
// Data comes from jff-photo-tagger/run.py (on the media Mac), which uploads one file per event, a small
// list of years and events (events/index.json), and face
// pictures to the private Supabase bucket "photo-tagger". Shortlist, names and face fixes are shared
// tables (see jff-photo-tagger/supabase/photo-tagger.sql); access is limited by potw_is_media()
// to JFF admins and the designer list on /vote/admin.html.
//
// Demo mode (no Supabase): open with ?demo=http://localhost:3010 while jff-photo-tagger/serve.py runs.
(function () {
  const BUCKET = 'photo-tagger';
  const PAGE = 120, PEOPLE_SHOWN = 40, REFRESH_MS = 300000, RETURN_MS = 60000;
  // Preview sizes fetched from Drive. Full-resolution originals load only via "Download original".
  const GRID_PX = 480, VIEW_PX = 1280;
  const KEYS = [['overall', 'Overall'], ['faces', 'Faces'], ['clarity', 'Clarity'], ['action', 'Action'], ['framing', 'Framing'], ['moment', 'Moment'], ['look', 'Look']];
  const LABEL = Object.fromEntries(KEYS);
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const color = (v) => (v >= 70 ? 'var(--ok)' : v >= 40 ? 'var(--gold)' : 'var(--hard)');
  const driveImg = (id, w) => `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w${w}`;
  // the original file, from the one address Google lets a web page read (the download link refuses)
  const driveOriginal = (id) => `https://lh3.googleusercontent.com/d/${encodeURIComponent(id)}=s0`;
  const driveDownload = (id) => `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download`;

  function toast(msg, kind) {
    const t = $('#toast');
    t.textContent = msg; t.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(toast.t); toast.t = setTimeout(() => (t.className = 'toast'), 2600);
  }

  async function gunzipJson(blob) {
    const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    if (head[0] !== 0x1f || head[1] !== 0x8b) return JSON.parse(await blob.text()); // already decompressed
    const text = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
    return JSON.parse(text);
  }

  async function cachedBytes(key, get, store = 'pt-search') {
    let cache = null;
    try { cache = await caches.open(store); const hit = await cache.match('/' + key); if (hit) return hit.arrayBuffer(); } catch {}
    const buf = await get();
    try {
      const same = (x) => x.replace(/^\//, '').replace(/-[0-9a-f]+\.\w+$/, '');  // the event without its version
      for (const k of await cache.keys()) if (same(new URL(k.url).pathname) === same(key)) await cache.delete(k); // older versions of this event
      await cache.put('/' + key, new Response(buf.slice(0)));
    } catch {}
    return buf;
  }

  // An event's photo list is kept by the browser; its file name changes whenever run.py made a new one.
  const cachedEvent = async (file, get) => gunzipJson(new Blob([await cachedBytes(file, get, 'pt-events')]));
  caches?.delete?.('pt-index').catch(() => {}); // the old all-events list
  const forgetCaches = async () => { // signing out leaves no photo or face data behind
    try { localStorage.removeItem('pt-face-urls'); await Promise.all(['pt-events', 'pt-search'].map((c) => caches.delete(c))); } catch {}
  };

  // ─── BACKENDS ───────────────────────────────────────────
  function onlineBackend() {
    const cfg = window.JFF_CONFIG;
    const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, { auth: JFFAuth.options() });
    const ok = ({ data, error }) => { if (error) throw error; return data; };
    // Signed face-picture addresses last 6 hours. Reusing them lets the browser reuse the pictures too.
    const faceCache = {}, FACE_URL_MS = 6 * 3600e3;
    let faceSaved = {};
    try {
      faceSaved = JSON.parse(localStorage.getItem('pt-face-urls')) || {};
      for (const [p, [url, until]] of Object.entries(faceSaved)) { if (until > Date.now() + 1800e3) faceCache[p] = url; else delete faceSaved[p]; }
    } catch { faceSaved = {}; }
    let user = null;
    const toUser = (u) => u && { id: u.id, email: u.email };
    const now = () => new Date().toISOString();
    return {
      demo: false,
      async getUser() { const { data } = await sb.auth.getSession(); return (user = toUser(data.session?.user)); },
      onAuthChange(cb) { sb.auth.onAuthStateChange((_e, s) => cb((user = toUser(s?.user)))); },
      mountSignIn(el) {
        return JFFAuth.mountSignIn(el, {
          sb, clientId: cfg.GOOGLE_CLIENT_ID,
          fallback: (slot) => {
            slot.innerHTML = '<button class="btn primary" type="button">Sign in with Google</button>';
            slot.firstChild.onclick = () => sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.href } });
          },
          onError: (e) => toast(e?.message || String(e), 'error'),
        });
      },
      async signOut() { await forgetCaches(); JFFAuth.signOutGoogle(); await sb.auth.signOut(); },
      async allowed() { return !!ok(await sb.rpc('potw_is_media')); },
      async index() { return JSON.parse(await ok(await sb.storage.from(BUCKET).download('events/index.json')).text()); },
      async event(file) { return cachedEvent(file, async () => ok(await sb.storage.from(BUCKET).download(`${file}.gz`)).arrayBuffer()); },
      // search fingerprints: downloaded once per version, then kept by the browser
      async searchData(file) { return cachedBytes(file, async () => ok(await sb.storage.from(BUCKET).download(file)).arrayBuffer()); },
      async faceUrls(paths) {
        const need = [...new Set(paths)].filter((p) => p && !faceCache[p]);
        if (need.length) {
          const rows = ok(await sb.storage.from(BUCKET).createSignedUrls(need, 6 * 3600));
          rows.forEach((r) => { if (r.signedUrl) { faceCache[r.path] = r.signedUrl; faceSaved[r.path] = [r.signedUrl, Date.now() + FACE_URL_MS]; } });
          try { localStorage.setItem('pt-face-urls', JSON.stringify(faceSaved)); } catch {}
        }
        return faceCache;
      },
      async shortlist() { return ok(await sb.from('pt_shortlist').select('photo_id,added_by,added_at')); },
      async star(id, on) {
        if (on) ok(await sb.from('pt_shortlist').upsert({ photo_id: id, added_by: user.email, added_at: now() }));
        else ok(await sb.from('pt_shortlist').delete().eq('photo_id', id));
      },
      async names() { return ok(await sb.from('pt_names').select('group_id,name')); },
      async setName(gid, name) { ok(await sb.from('pt_names').upsert({ group_id: gid, name, updated_by: user.email, updated_at: now() })); },
      async labels() { // 1,000 rows at a time is all Supabase hands out
        const out = [];
        for (let n = 0; ; n += 1000) {
          const rows = ok(await sb.from('pt_labels').select('photo_id,label,is_on,added_by').order('photo_id').order('label').range(n, n + 999));
          out.push(...rows); if (rows.length < 1000) return out;
        }
      },
      async setLabel(photo_id, label, is_on) { // is_on null = back to what the computer says
        if (is_on == null) ok(await sb.from('pt_labels').delete().eq('photo_id', photo_id).eq('label', label));
        else ok(await sb.from('pt_labels').upsert({ photo_id, label, is_on, added_by: user.email, added_at: now() }));
      },
      async fixes() { return ok(await sb.from('pt_face_fixes').select('photo_id,face_idx,group_id')); },
      async setFix(photoId, idx, gid) {
        ok(await sb.from('pt_face_fixes').upsert({ photo_id: photoId, face_idx: idx, group_id: gid, updated_by: user.email, updated_at: now() }));
      },
    };
  }

  // Local preview against jff-photo-tagger/serve.py; edits are kept in this browser only.
  function demoBackend(base) {
    const load = (k, d) => { try { return JSON.parse(localStorage.getItem('pt-demo-' + k)) ?? d; } catch { return d; } };
    const save = (k, v) => { try { localStorage.setItem('pt-demo-' + k, JSON.stringify(v)); } catch {} };
    const user = { id: 'demo', email: 'demo@localhost' };
    return {
      demo: true,
      async getUser() { return user; },
      onAuthChange() {},
      mountSignIn() {},
      async signOut() { toast('Demo mode has no sign-in'); },
      async allowed() { return true; },
      async index() { const r = await fetch(base + '/data/events/index.json', { cache: 'no-store' }); if (!r.ok) throw new Error('Run publish.py and start serve.py first'); return r.json(); },
      async event(file) { return cachedEvent(file, async () => { const r = await fetch(`${base}/data/${file}`); if (!r.ok) throw new Error('This event has a newer version'); return r.arrayBuffer(); }); },
      async faceUrls(paths) { return Object.fromEntries(paths.map((p) => [p, base + '/data/' + p])); },
      async searchData(file) { const r = await fetch(base + '/data/' + file); if (!r.ok) throw new Error('No search data; run analyze.py'); return r.arrayBuffer(); },
      async shortlist() { return load('shortlist', []); },
      async star(id, on) {
        const l = load('shortlist', []).filter((r) => r.photo_id !== id);
        if (on) l.push({ photo_id: id, added_by: user.email, added_at: new Date().toISOString() });
        save('shortlist', l);
      },
      async names() { return Object.entries(load('names', {})).map(([group_id, name]) => ({ group_id: +group_id, name })); },
      async setName(gid, name) { const n = load('names', {}); n[gid] = name; save('names', n); },
      async labels() { return load('labels', []); },
      async setLabel(photo_id, label, is_on) {
        const l = load('labels', []).filter((r) => !(r.photo_id === photo_id && r.label === label));
        if (is_on != null) l.push({ photo_id, label, is_on, added_by: user.email });
        save('labels', l);
      },
      async fixes() { return load('fixes', []); },
      async setFix(photo_id, face_idx, group_id) {
        const l = load('fixes', []).filter((r) => !(r.photo_id === photo_id && r.face_idx === face_idx));
        l.push({ photo_id, face_idx, group_id }); save('fixes', l);
      },
    };
  }

  const demoBase = new URLSearchParams(location.search).get('demo');
  const api = demoBase ? demoBackend(demoBase.replace(/\/$/, '')) : onlineBackend();

  // ─── STATE ──────────────────────────────────────────────
  const S = {
    data: null, byId: {}, num: {}, photoById: {}, faces: {}, star: {}, inEvent: {},
    sort: 'overall', bestOnly: true, starOnly: false, person: null, path: [], q: null, tags: new Set(), allPeople: false,
    list: [], shown: 0, idx: -1, fixing: null, user: null,
  };

  // ─── ROSTER (vote/roster.js) ────────────────────────────
  // Teams, names and jersey numbers only exist for the event the roster is for. Outside it (community
  // sessions, other events) faces are just names: no roster picks, jersey or team matching, or roster checks.
  const ROSTER_EVENT = window.JFF_ROSTER_EVENT || 'Open SZN IV';
  const inRoster = (p) => folderInfo(p.folder).event === ROSTER_EVENT;
  const TEAMS = Object.fromEntries((window.JFF_TEAMS || []).map((t) => [t.id, t]));
  const PLAYERS = Object.fromEntries((window.JFF_PLAYERS || []).map((p) => [p.id, p]));
  const nick = (p) => (p.nickname || p.full_name.split(' ')[0]).trim();
  const nickCount = {};
  Object.values(PLAYERS).forEach((p) => { const k = nick(p).toLowerCase(); nickCount[k] = (nickCount[k] || 0) + 1; });
  // name used for a face group: the nickname, plus the number when two players share a nickname
  const rosterName = (p) => (nickCount[nick(p).toLowerCase()] > 1 ? `${nick(p)} #${p.number}` : nick(p));
  const BY_NAME = Object.fromEntries(Object.values(PLAYERS).map((p) => [rosterName(p).toLowerCase(), p]));
  const teamName = (id) => TEAMS[id]?.name || id;
  const byNumber = (a, b) => (a.number === '' ? 999 : +a.number) - (b.number === '' ? 999 : +b.number);
  const teamPlayers = (tid) => Object.values(PLAYERS).filter((p) => p.team === tid).sort(byNumber);

  // "Not a player" is saved as a reserved name; run.py never merges groups on it
  const HIDDEN = '~not a player';
  const isHidden = (p) => !!p?.name && p.name.startsWith('~');
  const personLabel = (id) => { const p = S.byId[id]; return !p ? 'Unknown' : isHidden(p) ? 'Not a player' : p.name || `Person ${S.num[id]}`; };
  const personKey = (id) => { const p = S.byId[id]; return p && p.name && !isHidden(p) ? 'n:' + p.name.toLowerCase() : 'g:' + id; };
  const linked = (p) => (p?.name && !isHidden(p) ? BY_NAME[p.name.toLowerCase()] : null); // roster player a name points to
  // face groups belong to one event (run.py splits them); roster details only for the roster's event
  const rosterGroup = (p) => !!p && (p.event ? p.event === ROSTER_EVENT : !!S.inEvent[p.id]);
  const rosterOf = (p) => (rosterGroup(p) ? linked(p) : null);
  // named, but the name isn't one roster player, or that player's team never played in this face's games
  const needsCheck = (p) => !!p.name && !isHidden(p) && rosterGroup(p) && (!linked(p) || ((p.teams || []).length > 0 && !p.teams.includes(linked(p).team)));
  // A typed name → the roster's name for that player when it's clearly one player.
  function canonicalName(typed, p) {
    const t = typed.trim(), lt = t.toLowerCase();
    if (!t || t.startsWith('~')) return { name: t };
    if (BY_NAME[lt]) return { name: rosterName(BY_NAME[lt]) };
    let c = Object.values(PLAYERS).filter((pl) => nick(pl).toLowerCase() === lt || pl.full_name.toLowerCase() === lt);
    if (c.length > 1 && (p?.teams || []).length) { const inGames = c.filter((pl) => p.teams.includes(pl.team)); if (inGames.length) c = inGames; }
    if (c.length === 1) return { name: rosterName(c[0]) };
    return c.length > 1 ? { name: t, choices: c } : { name: t };
  }
  // Week and game from folder names: "… WEEK 3 …" or "2. DAY 3" (a day is that week's match day).
  // A game is the folder without its "FIRST HALF"/"SECOND HALF" part, so both halves count as one.
  const WEEK_RE = /\b(?:week|day)\s*(\d+)/i, HALF_RE = /^(first|second)\s+half$/i;
  const clean = (s) => s.replace(/^\s*\d+\.\s*/, '').trim();
  // Community sessions have no week, only a date in the folder name: "WNF 9 DEC 26", "JFF 29 July 2026",
  // "@courtshutter JFF 18-11-2026", "@KVN_MEDIA 20261111 - …", "JFF Wednesday Oct 14 2026".
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const MON = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
  const DATE_RES = [
    [new RegExp(`\\b(\\d{1,2})[\\s-]+${MON}[\\s,-]+(\\d{4}|\\d{2})\\b`, 'i'), (m) => [m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[1]]],
    [new RegExp(`\\b${MON}\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, 'i'), (m) => [m[3], MONTHS.indexOf(m[1].toLowerCase()) + 1, m[2]]],
    [/\b(\d{1,2})[-.\/](\d{1,2})[-.\/](20\d{2})\b/, (m) => [m[3], m[2], m[1]]],
    [/\b(20\d{2})(\d{2})(\d{2})\b/, (m) => [m[1], m[2], m[3]]],
  ];
  function dateIn(s) {
    for (const [re, f] of DATE_RES) {
      const m = s.match(re); if (!m) continue;
      let [y, mo, d] = f(m).map(Number); if (y < 100) y += 2000;
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return { y, mo, d, text: m[0] };
    }
    return null;
  }
  const pad = (n) => String(n).padStart(2, '0');
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const monthName = (ym) => { const [y, m] = ym.split('-'); return `${MONTHS[m - 1][0].toUpperCase()}${MONTHS[m - 1].slice(1)} ${y}`; };
  // Events are read from folder names. An upload folder that names its event once ("OPEN SZN IV 2026 BY …")
  // passes it to subfolders that don't ("@paulusarde/1. DAY 2/…"). Dated folders without one are community sessions.
  const EVENTS = [
    [/open\s*-?\s*szn|opnszn/i, 'Open SZN'],
    [/\b8\s*v\s*8\b/i, '8v8 League'],
    [/dev\s*-?\s*zone/i, 'Devzone'],
    [/\b(wnf|tnf|community session|jff session)\b/i, 'Community sessions'],
  ];
  const EVENT_ORDER = ['Open SZN', '8v8 League', 'Devzone', 'Community sessions'];
  function eventIn(f) {
    for (const [re, name] of EVENTS) if (re.test(f)) {
      const ed = name === 'Open SZN' ? f.match(/open\s*-?\s*szn\s+([ivx]+)\b/i) : name === 'Devzone' && f.match(/dev\s*-?\s*zone\s+(\d)\b/i);
      return ed ? `${name} ${ed[1].toUpperCase()}` : name;
    }
    return '';
  }
  let FOLDERS = {};
  function folderInfo(f) {
    if (FOLDERS[f]) return FOLDERS[f];
    const parts = f.split('/');
    const wi = parts.findIndex((s) => WEEK_RE.test(s));
    const week = wi >= 0 ? +parts[wi].match(WEEK_RE)[1] : 0;
    const gameParts = parts.filter((s, i) => !(i === parts.length - 1 && HALF_RE.test(s.trim())));
    // photographer: the @handles a folder name starts with ("@KVN_MEDIA 20261122 … @DM SPORT" → @KVN_MEDIA)
    const by = [...new Set(parts.flatMap((s) => { const t = s.trim().split(/\s+/), k = t.findIndex((x) => !x.startsWith('@')); return t.slice(0, k < 0 ? t.length : k); }))].join(' ');
    const di = parts.findIndex((s) => dateIn(s)), dt = di >= 0 ? dateIn(parts[di]) : null;
    const yr = f.match(/\b(20\d\d)\b/);
    const base = { event: eventIn(f), year: dt ? dt.y : yr ? +yr[1] : 0, by };
    if (wi < 0 && dt) {
      // a session: one game per date folder; MEN/WOMEN subfolders stay apart, numbered batches ("1", "2") merge
      const keep = parts.slice(0, di + 1).concat(parts.slice(di + 1).filter((s) => !/^\d+$/.test(s.trim()) && !HALF_RE.test(s.trim())));
      const day = new Date(dt.y, dt.mo - 1, dt.d);
      const name = parts[di].replace(dt.text, ' ').replace(/^(\s*@\S+)+/, ' ').replace(/@/g, '').replace(/\b(jff|session|community session|wednesday|thursday)\b/gi, ' ').replace(/[\[\]()]/g, ' ').replace(/\s+-\s*|\s+/g, ' ').trim();
      const date = `${dt.y}-${pad(dt.mo)}-${pad(dt.d)}`;
      const dayLabel = `${DAYS[day.getDay()]} ${dt.d} ${monthName(date.slice(0, 7)).slice(0, 3)}`;
      const sub = keep.slice(di + 1).map(clean);
      return (FOLDERS[f] = { ...base, event: base.event || 'Community sessions', week: 0, month: date.slice(0, 7), date,
        game: keep.join('/'), label: [dayLabel, name, ...sub, by].filter(Boolean).join(' · '),
        rest: [{ label: monthName(date.slice(0, 7)).split(' ')[0], sort: date.slice(0, 7), desc: true },
          { label: [dayLabel, name].filter(Boolean).join(' · '), sort: date, desc: true },
          ...(by ? [{ label: by }] : []), ...sub.map((x) => ({ label: x }))] });
    }
    // halves and numbered batches inside a game ("FINAL MATCH/SECOND HALF/2") belong to that game
    const inner = parts.slice(wi + 1).filter((s) => wi < 0 || !(HALF_RE.test(s.trim()) || /^\d+$/.test(s.trim())));
    if (wi >= 0) gameParts.splice(wi + 1, Infinity, ...inner);
    let rest = gameParts.slice(wi + 1).map(clean);
    // what's left of the week folder's name once the week, event and @handles are gone ("1. DAY 1 FIELD 3" → "FIELD 3")
    // 8v8 weeks: "WEEK8 210626 JFF PLAYOFFS JIS" → "PLAYOFFS JIS", "WEEK3 100526 JFF 8V8 AT AIS" → "AIS"
    let extra = wi >= 0 ? clean(parts[wi]).replace(WEEK_RE, '').trim() : '';
    if (base.event === '8v8 League') extra = extra.replace(/\b(week\s*\d+|\d{6}|20\d\d|jff|8\s*v\s*8|at)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    const levels = wi >= 0
      ? [{ label: `Week ${week}`, sort: week }, ...(by ? [{ label: by }] : []),
        ...(extra && !/@|szn|\d{8}/i.test(extra) ? [{ label: extra }] : []), ...rest.map((x) => ({ label: x }))]
      : gameParts.map((x) => ({ label: clean(x) }));
    if (!rest.length) rest = [clean(parts[wi] || parts[parts.length - 1]).replace(WEEK_RE, '').trim() || 'All'];
    return (FOLDERS[f] = { ...base, week, game: gameParts.join('/'), label: rest.join(' › '), rest: levels });
  }
  // Everything loaded belongs to one event and year (publish.py sorts that out); each folder's levels are
  // year › event › week (or month › session date) › photographer › the folder's own subfolders.
  function indexFolders(photos) {
    FOLDERS = {}; EVENT_WORDS = FOLDER_WORDS = null;
    const { year, event } = S.data;
    for (const f of new Set(photos.map((p) => p.folder))) {
      const i = folderInfo(f);
      i.event = event; i.year = year;
      i.levels = [{ label: String(year || 'Undated') }, { label: event }, ...i.rest];
    }
  }
  const inFolder = (p) => { const l = folderInfo(p.folder).levels; return S.path.every((x, i) => l[i]?.label === x); };
  const inGame = inFolder;
  const recomputePeople = (p) => { p.people = [...new Set(p.faces.map((f) => f.person).filter((g) => g != null))]; };

  // ─── GATE ───────────────────────────────────────────────
  async function boot() {
    if (api.demo) $('#sub').innerHTML = `<span class="demo">Demo mode: data from ${esc(demoBase)}, edits stay in this browser</span>`;
    S.user = await api.getUser();
    if (!S.user) {
      $('#gate').innerHTML = `<h2>Sign in</h2><p>Match photos, face tags and the shared shortlist are for JFF designers and admins. Sign in with the Google account JFF added as a designer.</p><div class="slot" id="signin"></div>`;
      api.mountSignIn($('#signin'));
      api.onAuthChange((u) => { if (u && !S.user) { S.user = u; boot(); } });
      return;
    }
    let allowed = false;
    try { allowed = await api.allowed(); } catch (e) { console.error(e); }
    if (!allowed) {
      $('#gate').innerHTML = `<h2>No access</h2><p><b>${esc(S.user.email)}</b> isn't on JFF's designer list. Ask a JFF admin to add this email on the vote admin page.</p><button class="btn" id="out">Sign out</button>`;
      $('#out').onclick = async () => { await api.signOut(); location.reload(); };
      return;
    }
    if (!api.demo) $('#sub').innerHTML = `Signed in as <b>${esc(S.user.email)}</b> <button class="btn" id="signOut">Sign out</button>`;
    $('#signOut')?.addEventListener('click', async () => { await api.signOut(); location.reload(); });
    addEventListener('hashchange', route);
    await route();
    setInterval(refresh, REFRESH_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - (S.refreshed || 0) > RETURN_MS) refresh(); });
  }

  // ─── EVENTS ─────────────────────────────────────────────
  // The first page lists years and events; nothing else is loaded until one is opened. The address keeps
  // the open event (#2026-open-szn-iv), so reload, back and shared links work.
  const slugNow = () => decodeURIComponent(location.hash.slice(1));
  const show = (id) => ['gate', 'home', 'app'].forEach((x) => ($('#' + x).hidden = x !== id));
  const gate = (html) => { $('#gate').innerHTML = html; show('gate'); };
  async function loadIndex() { S.index = await api.index(); S.indexAt = Date.now(); }
  function closePanels() {
    if ($('#lb').classList.contains('open')) closeLb();
    if (S.fp) closeFace();
    ['fv', 'pk', 'lk'].forEach((x) => ($('#' + x).hidden = true));
    $('#fix').classList.remove('open'); S.fixing = null; document.body.style.overflow = '';
  }
  async function route() {
    const slug = slugNow();
    if (S.data && S.slug === slug) return;
    closePanels();
    S.data = null; S.slug = slug; $('#stats').innerHTML = '';
    if (!S.index || Date.now() - S.indexAt > RETURN_MS) {
      if (!S.index) gate('<h2>Loading…</h2>');
      try { await loadIndex(); } catch (e) {
        console.error(e);
        if (!S.index) return gate(`<h2>Couldn't load photos</h2><p>${esc(e.message || e)}</p><p>If nothing has been uploaded yet, run <span class="mono">run.py</span> on the media Mac.</p>`);
      }
      if (S.slug !== slug) return;
    }
    const ev = S.index.events.find((e) => e.slug === slug);
    if (!ev) { if (slug) history.replaceState(null, '', location.pathname + location.search); S.slug = ''; return renderHome(); }
    await openEvent(ev);
  }
  async function openEvent(ev) {
    gate(`<h2>${esc(ev.event)} ${ev.year || ''}</h2><p>Loading ${ev.photos.toLocaleString('en')} photos…</p>`);
    const file = async () => {
      try { return await api.event(ev.file); }
      catch (e) { // a new run replaced it since the list was read
        const was = ev.file; await loadIndex(); ev = S.index.events.find((x) => x.slug === ev.slug);
        if (!ev || ev.file === was) throw e;
        return api.event(ev.file);
      }
    };
    try {
      const [data, names, fixes, star, labels] = await Promise.all([file(), api.names(), api.fixes(), api.shortlist(),
        api.labels().catch((e) => { console.warn(e); return null; })]); // null: the labels table isn't set up yet
      if (S.slug !== ev.slug) return; // another event was opened meanwhile
      Object.assign(S, { data, path: [], q: null, person: null, tags: new Set(), starOnly: false, allPeople: false, bursts: null, list: [], shown: 0, idx: -1, faces: {} });
      S.data.links.bad = S.index.links.bad; S.data.links.checked = S.index.links.checked;
      $('#q').value = ''; LK.failed.clear();
      prepare(names, fixes);
      S.fv = { ...S.fv, filter: data.people.some((p) => openSugg(p).length) ? 'sugg' : 'all', q: '' }; $('#fvSearch').value = '';
      setLabels(labels);
      setShortlist(star);
    } catch (e) {
      console.error(e);
      if (S.slug === ev.slug) { S.data = null; gate(`<h2>Couldn't load this event</h2><p>${esc(e.message || e)}</p><a class="btn" href="#">← All events</a>`); }
      return;
    }
    show('app'); scrollTo(0, 0);
    renderNote(); renderAll();
    recheckLinks();
    S.refreshed = Date.now();
  }
  function renderHome() {
    const years = [...new Set(S.index.events.map((e) => e.year))];
    $('#home').innerHTML = S.index.events.length ? years.map((y) => `
      <section aria-labelledby="y${y}"><h2 id="y${y}">${y || 'Undated'}</h2><div class="events">${S.index.events.filter((e) => e.year === y).map((e) => `
        <a class="event" href="#${esc(e.slug)}">
          ${e.cover ? `<img src="${driveImg(e.cover, GRID_PX * 1.5)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
          <span class="event-text"><b>${esc(e.event)}</b><small>${e.photos.toLocaleString('en')} photos</small></span>
        </a>`).join('')}</div></section>`).join('') : '<p class="empty">No photos yet.</p>';
    show('home');
  }

  function prepare(names, fixes) {
    const d = S.data;
    S.byId = Object.fromEntries(d.people.map((p) => [p.id, p]));
    S.num = Object.fromEntries(d.people.map((p, n) => [p.id, n + 1]));
    names.forEach((r) => { if (S.byId[r.group_id]) S.byId[r.group_id].name = r.name; });
    d.photos.forEach((p, i) => (p._i = i)); // row in the search fingerprints
    indexFolders(d.photos);
    S.everyPhoto = d.photos;
    d.photos = d.photos.filter((p) => !p.off); // Drive link doesn't open: see Check links
    // face groups seen in the roster's event (only those are checked against the roster)
    S.inEvent = {};
    d.photos.forEach((p) => { if (inRoster(p)) p.faces.forEach((f) => { if (f.person != null) S.inEvent[f.person] = true; }); });
    S.photoById = Object.fromEntries(S.everyPhoto.map((p) => [p.id, p]));
    fixes.forEach((r) => {
      const p = S.photoById[r.photo_id], f = p?.faces[r.face_idx];
      if (!f || (r.group_id != null && !S.byId[r.group_id])) return;
      f.person = r.group_id; f.fixed = true; recomputePeople(p);
    });
  }

  function setShortlist(rows) { S.star = Object.fromEntries(rows.filter((r) => S.photoById[r.photo_id]).map((r) => [r.photo_id, r])); } // this event's

  async function refresh() {
    if (document.hidden || !S.data) return;
    const open = S.data;
    S.refreshed = Date.now();
    try {
      const [star, labels] = await Promise.all([api.shortlist(), S.labels ? api.labels() : null]);
      if (S.data !== open) return;
      setShortlist(star);
      if (labels && !LB.saving) { setLabels(labels); renderTags(); }
      $('#starOnly').textContent = `★ Shortlist (${Object.keys(S.star).length})`;
      document.querySelectorAll('.card').forEach((c) => {
        const on = !!S.star[c.dataset.id];
        c.classList.toggle('starred', on); c.querySelector('.star').setAttribute('aria-pressed', on);
        const p = S.photoById[c.dataset.id]; c.querySelector('.tags').innerHTML = cardTags(p);
        if (+c.dataset.mark !== (p.mark || 0)) syncMark(p);
      });
    } catch (e) { console.warn(e); }
  }

  // ─── SEARCH, SHOT TYPES, BULK DOWNLOAD ──────────────────
  // Tags come from run.py (tags.py). Typed words that name a player, team, week, number or shot type
  // become exact filters; any other words go to AI search: the browser turns them into a CLIP
  // fingerprint (model loaded free from Hugging Face, cached by the browser) and ranks photos by
  // how close their fingerprints are.
  const TAGS = [['catch', 'Catch'], ['ball', 'With the ball'], ['celebration', 'Celebration'], ['huddle', 'Huddle'],
    ['team', 'Team photo'], ['crowd', 'Sideline & crowd'], null,
    ['closeup', 'Close-up'], ['solo', 'Solo'], ['portrait', 'Portrait'], ['landscape', 'Landscape']];
  // Labels only people add; with the action tags above they are the quick buttons on each photo
  const PLAYS = [['interception', 'Interception'], ['deflag', 'Deflag'], ['touchdown', 'Touchdown']];
  const QUICK = ['catch', 'interception', 'deflag', 'touchdown', 'ball', 'celebration', 'huddle', 'team', 'crowd'];
  const TAG_LABEL = Object.fromEntries([...TAGS.filter(Boolean), ...PLAYS]);
  const labelName = (t) => TAG_LABEL[t] || t.charAt(0).toUpperCase() + t.slice(1);
  const TAG_WORDS = {
    catch: 'catch', catches: 'catch', catching: 'catch', caught: 'catch', reception: 'catch', receiver: 'catch',
    throw: 'ball', throws: 'ball', throwing: 'ball', pass: 'ball', passing: 'ball', qb: 'ball', quarterback: 'ball',
    run: 'ball', running: 'ball', runner: 'ball', carry: 'ball', 'with the ball': 'ball', 'with ball': 'ball',
    celebration: 'celebration', celebrations: 'celebration', celebrate: 'celebration', celebrating: 'celebration',
    cheer: 'celebration', cheering: 'celebration', 'high five': 'celebration',
    huddle: 'huddle', huddles: 'huddle', 'team talk': 'huddle', coach: 'huddle', coaching: 'huddle',
    'team photo': 'team', 'team photos': 'team', 'group photo': 'team', 'team picture': 'team', posing: 'team', posed: 'team',
    crowd: 'crowd', fans: 'crowd', sideline: 'crowd', sidelines: 'crowd', spectators: 'crowd', supporters: 'crowd', audience: 'crowd',
    closeup: 'closeup', 'close-up': 'closeup', 'close up': 'closeup', solo: 'solo', alone: 'solo',
    portrait: 'portrait', vertical: 'portrait', story: 'portrait', stories: 'portrait',
    landscape: 'landscape', horizontal: 'landscape',
  };
  const PLAY_WORDS = {
    interception: 'interception', interceptions: 'interception', intercepted: 'interception', intercept: 'interception', 'pick six': 'interception',
    deflag: 'deflag', deflags: 'deflag', deflagged: 'deflag', deflagging: 'deflag', 'flag pull': 'deflag', 'flag pulls': 'deflag', 'pulling flag': 'deflag',
    touchdown: 'touchdown', touchdowns: 'touchdown', td: 'touchdown', tds: 'touchdown',
  };

  // ─── LABELS ─────────────────────────────────────────────
  // p.auto = tags from run.py; p.labels = what designers set ({label: {on, by}}); p.tags = both together.
  const LB = { saving: 0, used: {} };
  // Extra points for everyone, up or down; stored as labels nobody can type. At most one per photo.
  const BAD = '~bad', GOOD = '~good', POSTED = '~posted', MARK = 25, INSTA = 'Instagram'; // run on the Mac: photos JFF already posted
  const handLabels = (p) => Object.keys(p.labels || {}).filter((t) => t[0] !== '~' && p.labels[t].on);
  const points = (p, k) => p.scores[k] + (p.mark || 0) * MARK;                 // for sorting
  let hidePosted = false; try { hidePosted = localStorage.getItem('pt-hide-posted') === '1'; } catch {}
  const unposted = (p) => !(hidePosted && p.posted);                            // "Hide already posted"
  const score = (p, k) => Math.min(100, Math.max(0, points(p, k)));             // for showing
  const signed = (m) => `${m > 0 ? '+' : '−'}${MARK}`;
  function mixTags(p) {
    p.auto ||= p.tags || [];
    const l = p.labels || {};
    p.tags = [...p.auto.filter((t) => !l[t] || l[t].on), ...handLabels(p).filter((t) => !p.auto.includes(t))];
    p.posted = !!l[POSTED]?.on;
    const was = p.mark || 0; p.mark = l[BAD]?.on ? -1 : l[GOOD]?.on ? 1 : 0;
    if (was !== p.mark) pickBest(p.burst);
  }
  // Best frame of a burst: run.py's choice, unless it is marked down and another frame now scores higher.
  function pickBest(burst) {
    S.bursts ||= S.everyPhoto.reduce((m, p) => { const l = m.get(p.burst); l ? l.push(p) : m.set(p.burst, [p]); return m; }, new Map());
    const ps = S.bursts.get(burst) || [];
    ps.forEach((p) => (p.first ??= !!p.best_in_burst)); // run.py's own choice
    const best = ps.reduce((a, b) => { const d = (!!a.off - !!b.off) || points(b, 'overall') - points(a, 'overall') || b.first - a.first; return d > 0 ? b : a; });
    ps.forEach((p) => (p.best_in_burst = p === best));
  }
  const markBy = (p) => p.labels?.[p.mark < 0 ? BAD : GOOD]?.by || 'a designer';
  async function setMark(p, m) { // tapping the mark it already has takes it off
    const now = p.mark === m ? 0 : m, old = p.mark;
    if (old && !(await setLabel(p, old < 0 ? BAD : GOOD, false))) return;
    if (now && !(await setLabel(p, now < 0 ? BAD : GOOD, true))) return;
    toast(now ? `${signed(now)} points for everyone` : 'Extra points removed');
  }
  const markUp = (p) => setMark(p, 1), markDown = (p) => setMark(p, -1);
  const markText = (p) => markBy(p) === INSTA ? `${signed(p.mark)}: used on JFF's Instagram` : `${signed(p.mark)} by ${markBy(p)}`;
  const markTitle = (p, m) => p.mark === m ? `${markText(p)}. Tap to undo` : m > 0 ? `Great photo? Add ${MARK} points for everyone` : `Bad photo? Take off ${MARK} points for everyone`;
  const markBtn = (p, m) => `<button type="button" data-act="${m > 0 ? 'up' : 'down'}" aria-pressed="${p.mark === m}" title="${esc(markTitle(p, m))}" aria-label="${m > 0 ? 'Add' : 'Take off'} ${MARK} points">${signed(m)}</button>`;
  function countLabels() {
    LB.used = {};
    S.everyPhoto.forEach((p) => { if (p.labels) handLabels(p).forEach((t) => (LB.used[t] = (LB.used[t] || 0) + 1)); });
  }
  function setLabels(rows) {
    S.labels = !!rows;
    S.everyPhoto.forEach((p) => { if (p.labels) { delete p.labels; mixTags(p); } });
    (rows || []).forEach((r) => { const p = S.photoById[r.photo_id]; if (p) (p.labels ||= {})[r.label] = { on: r.is_on, by: r.added_by }; });
    S.everyPhoto.forEach((p) => { if (p.labels) mixTags(p); });
    countLabels();
  }
  // What a typed word means as a label: a list of labels, any of which will do. Play words only count once
  // somebody has used that label; until then they go to AI search.
  function labelWord(ph) {
    const out = [TAG_WORDS[ph], LB.used[PLAY_WORDS[ph]] && PLAY_WORDS[ph], LB.used[ph] && ph].filter((t) => typeof t === 'string');
    return out.length ? [...new Set(out)] : null;
  }
  const cleanLabel = (t) => { const w = t.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').trim().split(/\s+/).slice(0, 4).join(' ').slice(0, 40).trim(); return PLAY_WORDS[w] || (TAG_WORDS[w] !== 'ball' && TAG_WORDS[w]) || w; };

  function labelsHtml(p) {
    if (!S.labels) return '<p class="hint">Labels aren\'t switched on yet. They need a one-time setup in Supabase.</p>';
    const own = Object.entries(LB.used).filter(([t]) => !TAG_LABEL[t]).sort((a, b) => b[1] - a[1]).map(([t]) => t);
    const show = [...new Set([...QUICK, ...own.slice(0, 12), ...handLabels(p)])];
    const by = [...new Set(handLabels(p).map((t) => p.labels[t].by).filter(Boolean))];
    return `<h3>Labels</h3>
      <div class="chips">${show.map((t) => `<button class="chip" type="button" data-label="${esc(t)}" aria-pressed="${p.tags.includes(t)}">${esc(labelName(t))}</button>`).join('')}</div>
      <form id="labelForm"><input id="labelInput" list="labelList" maxlength="40" autocomplete="off" placeholder="Add your own label" aria-label="Add your own label">
        <button class="btn" type="submit">Add</button><datalist id="labelList">${own.map((t) => `<option value="${esc(labelName(t))}">`).join('')}</datalist></form>
      ${by.length ? `<div class="by">Labelled by ${esc(by.join(', '))}</div>` : ''}`;
  }
  function renderLabels(p, focus) {
    const el = $('#labels'); if (!el || S.list[S.idx] !== p) return;
    el.innerHTML = labelsHtml(p);
    if (focus) (focus === 'input' ? $('#labelInput') : [...el.querySelectorAll('[data-label]')].find((b) => b.dataset.label === focus))?.focus();
  }
  async function setLabel(p, t, on, focus) {
    if (!S.labels) { toast('Labels aren\'t switched on yet', 'error'); return false; }
    const before = p.labels?.[t], auto = p.auto ? p.auto.includes(t) : p.tags.includes(t);
    const show = () => {
      mixTags(p); countLabels(); renderLabels(p, focus); renderTags();
      document.querySelectorAll(`.card[data-id="${CSS.escape(p.id)}"] .tags`).forEach((el) => (el.innerHTML = cardTags(p)));
      if (t[0] === '~') syncMark(p);
    };
    mixTags(p); // keeps the computer's own tags in p.auto
    p.labels ||= {};
    if (on === auto) delete p.labels[t]; else p.labels[t] = { on, by: S.user.email };
    show(); LB.saving++;
    try { await api.setLabel(p.id, t, on === auto ? null : on); }
    catch (e) { if (before) p.labels[t] = before; else delete p.labels[t]; show(); toast(e.message || 'Could not save the label', 'error'); return false; }
    finally { LB.saving--; }
    return true;
  }
  $('#side').addEventListener('click', (e) => {
    const b = e.target.closest('[data-label]'), p = S.list[S.idx]; if (!b || !p) return;
    setLabel(p, b.dataset.label, !p.tags.includes(b.dataset.label), b.dataset.label);
  });
  $('#side').addEventListener('submit', (e) => {
    e.preventDefault(); const p = S.list[S.idx], t = cleanLabel($('#labelInput').value);
    if (!p || !t) return;
    if (p.tags.includes(t)) { toast(`Already labelled ${labelName(t)}`); $('#labelInput').value = ''; return; }
    setLabel(p, t, true, 'input');
  });
  const STOP = new Set(['a', 'an', 'the', 'of', 'in', 'on', 'at', 'and', 'with', 'for', 'from', 'by', 'to', 'me', 'show', 'find',
    'photo', 'photos', 'picture', 'pictures', 'pic', 'pics', 'shot', 'shots', 'image', 'images', 'some', 'all', 'any',
    'best', 'good', 'nice', 'great', 'vs', 'versus', 'game', 'games', 'match', 'player', 'players']);
  const AI_GAP = 0.03, AI_MAX = 400; // keep AI matches close to the best one, at most AI_MAX

  function nameIndex() {
    const people = {}, teams = {};
    const add = (m, k, v) => { k = k.toLowerCase().trim(); if (k) (m[k] ||= new Set()).add(v); };
    S.data.people.forEach((g) => {
      if (!g.name || isHidden(g)) return;
      const key = personKey(g.id), pl = linked(g);
      add(people, g.name, key); add(people, g.name.replace(/\s*#\d+$/, ''), key);
      if (pl) { add(people, nick(pl), key); add(people, pl.full_name, key); }
    });
    Object.values(TEAMS).forEach((t) => { add(teams, t.name, t.id); add(teams, t.name.replace(/\s+(ff|fc)$/i, ''), t.id); });
    return { people, teams };
  }

  // "december", "dec", "nov 2026" (not "may" alone: too common a word)
  const MONTH_Q = /^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may(?= 20)|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?: (20\d\d))?$/;
  // event names as typed: "open szn", "open szn iv", "opnszn", "sessions", "wnf", "8v8", "devzone"
  let EVENT_WORDS = null;
  function eventWords() {
    if (EVENT_WORDS) return EVENT_WORDS;
    EVENT_WORDS = {};
    // newest first, so "open szn" or "devzone" alone means the latest one; the open event comes before that
    for (const e of [S.data.event, ...S.index.events.map((x) => x.event)]) {
      const base = e.replace(/ ([IVX]+|\d)$/, '').toLowerCase();
      [e.toLowerCase(), base, base.replace(' ', '')].forEach((w) => (EVENT_WORDS[w] ||= e));
      if (base === 'open szn') EVENT_WORDS.opnszn ||= e;
      if (base === 'community sessions') ['community', 'session', 'sessions', 'community session'].forEach((w) => (EVENT_WORDS[w] = e));
      if (base === '8v8 league') EVENT_WORDS['8v8'] = e;
    }
    return EVENT_WORDS;
  }
  // words from folder names ("wnf", "gbk", "mens", "court"), so they filter by folder rather than go to AI
  let FOLDER_WORDS = null;
  function folderWords() {
    if (FOLDER_WORDS) return FOLDER_WORDS;
    FOLDER_WORDS = new Set();
    Object.keys(FOLDERS).forEach((f) => f.toLowerCase().split(/[^\p{L}\p{N}]+/u).forEach((w) => {
      if (w.length >= 3 && !/^\d+$/.test(w) && !STOP.has(w) && !TAG_WORDS[w] && !['documentation', 'half', 'first', 'second', 'game', 'match', 'photos', 'team'].includes(w)) FOLDER_WORDS.add(w);
    }));
    return FOLDER_WORDS;
  }
  function parseQuery(text) {
    const words = text.toLowerCase().replace(/[^\p{L}\p{N}#\s-]/gu, ' ').split(/\s+/).filter(Boolean);
    const idx = nameIndex();
    const q = { text, weeks: [], months: [], events: [], years: [], fwords: [], tags: [], people: [], teams: [], nums: [], used: [], rest: [], untagged: [] };
    for (let i = 0; i < words.length;) {
      let n = Math.min(4, words.length - i), m;
      for (; n >= 1; n--) {
        const ph = words.slice(i, i + n).join(' ');
        if ((m = ph.match(/^(?:week|wk|day) (\d+)$/)) || (n === 1 && (m = ph.match(/^w(?:eek)?(\d+)$/)))) { q.weeks.push(+m[1]); q.used.push(`Week ${m[1]}`); }
        else if (n <= 2 && (m = ph.match(MONTH_Q))) {
          const mo = pad(MONTHS.indexOf(m[1].slice(0, 3)) + 1); q.months.push(m[2] ? `${m[2]}-${mo}` : mo);
          q.used.push(m[2] ? monthName(`${m[2]}-${mo}`) : monthName(`0-${mo}`).slice(0, -2));
        }
        else if (n === 1 && /^20\d\d$/.test(ph)) { q.years.push(+ph); q.used.push(ph); }
        else if (eventWords()[ph]) { q.events.push(eventWords()[ph]); q.used.push(eventWords()[ph]); }
        else if (n === 1 && (m = ph.match(/^#(\d{1,2})$/))) { q.nums.push(m[1]); q.used.push(`#${m[1]}`); }
        else if (labelWord(ph)) { const l = labelWord(ph); q.tags.push(l); q.used.push(l.map(labelName).join(' or ')); }
        else if (idx.people[ph]) { q.people.push([...idx.people[ph]]); q.used.push(ph.replace(/\b\w/g, (c) => c.toUpperCase())); }
        else if (idx.teams[ph]) { const t = [...idx.teams[ph]][0]; q.teams.push(t); q.used.push(teamName(t)); }
        else if (n === 1 && folderWords().has(ph)) { q.fwords.push(ph); q.used.push(`“${ph}” folders`); }
        else continue;
        break;
      }
      if (n >= 1) { i += n; q.rest.push('|'); }
      else {
        const pl = !STOP.has(words[i]) && Object.values(PLAYERS).find((p) => nick(p).toLowerCase() === words[i]);
        if (pl) { q.untagged.push(nick(pl)); q.rest.push('|'); } else q.rest.push(words[i]);
        i++;
      }
    }
    // words not understood go to AI search as the phrase they were typed in ("player diving on the ground")
    const parts = q.rest.join(' ').split('|').map((x) => x.trim()).filter((x) => x && x.split(' ').some((w) => !STOP.has(w)));
    q.ai = parts.join(', ');
    return q;
  }

  function queryMatch(q, p) {
    if (q.untagged.length) return false;
    if (q.weeks.length && !q.weeks.includes(folderInfo(p.folder).week)) return false;
    if (q.years.length && !q.years.includes(folderInfo(p.folder).year)) return false;
    if (q.events.length && !q.events.includes(folderInfo(p.folder).event)) return false;
    if (q.fwords.length) { const f = p.folder.toLowerCase(); if (!q.fwords.every((w) => new RegExp(`(^|[^\\p{L}\\p{N}])${w}([^\\p{L}\\p{N}]|$)`, 'u').test(f))) return false; }
    if (q.months.length) {
      const mo = folderInfo(p.folder).month;
      if (!mo || !q.months.every((x) => mo === x || mo.slice(5) === x)) return false;
    }
    if (q.tags.some((any) => !any.some((t) => (p.tags || []).includes(t)))) return false;
    for (const keys of q.people) if (!p.people.some((id) => keys.includes(personKey(id)))) return false;
    for (const t of q.teams) {
      if (!(S.data.games?.[p.folder] || []).includes(t) && !(inRoster(p) && p.people.some((id) => linked(S.byId[id])?.team === t))) return false;
    }
    for (const n of q.nums) if (!inRoster(p) || !p.people.some((id) => linked(S.byId[id])?.number === n)) return false;
    return true;
  }

  const AI = {};
  const canAI = () => !!S.data.search?.file;
  async function aiEmbed(text) {
    AI.worker ||= new Worker('ai-worker.js?v=1', { type: 'module' }); // off the page's own thread, so nothing freezes
    return new Promise((done, fail) => {
      const stop = () => { AI.worker?.terminate(); AI.worker = null; AI.model = false; };
      AI.worker.onmessage = ({ data }) => { if (data.error) { stop(); fail(new Error(data.error)); } else { AI.model = true; if (data.text === text) done(data.v); } };
      AI.worker.onerror = (e) => { stop(); fail(new Error(e.message || 'AI search worker failed')); };
      AI.worker.postMessage({ text, model: S.data.search.model, dtype: S.data.search.dtype || 'q8' });
    });
  }
  async function aiScores(text) {
    const info = S.data.search;
    const [v, buf] = await Promise.all([aiEmbed(`a photo of ${text}`), AI.file === info.file ? AI.emb : api.searchData(info.file)]);
    AI.emb = buf; AI.file = info.file;
    const E = new Int8Array(buf), d = info.dim, sc = info.scale, out = new Float32Array(E.length / d);
    for (let r = 0, o = 0; r < out.length; r++, o += d) {
      let s = 0;
      for (let k = 0; k < d; k++) s += E[o + k] * v[k];
      out[r] = s * sc;
    }
    return out;
  }

  async function runSearch(text) {
    text = text.trim();
    S.q = text ? parseQuery(text) : null;
    if (S.q?.ai && canAI()) {
      const q = S.q;
      q.loading = true; renderNote(); renderGrid();
      const slow = setTimeout(() => { if (q.loading) { q.slow = true; renderNote(); } }, 1500);
      try { q.sim = await aiScores(q.ai); }
      catch (e) { console.error(e); q.failed = true; toast("AI search couldn't load. Check the connection and try again.", 'error'); }
      clearTimeout(slow); q.loading = false;
      if (S.q !== q || !S.data) return; // a newer search started meanwhile
    }
    renderNote(); renderTags(); renderGrid();
  }

  function renderNote() {
    const q = S.q, el = $('#searchNote');
    if (!q) { el.innerHTML = ''; return; }
    const ai = !q.ai ? '' : !canAI() || q.failed
      ? `<span class="qt no" title="Not understood">${esc(q.ai)}</span>`
      : `<span class="qt ai" title="AI search">✦ ${esc(q.ai)}</span>`;
    const other = [...new Set(q.events)].filter((e) => e !== S.data.event).map((e) => S.index.events.find((x) => x.event === e)).filter(Boolean)
      .map((e) => `<a class="btn" href="#${esc(e.slug)}">Open ${esc(e.event)} ${e.year || ''}</a>`).join('');
    const un = q.untagged.map((u) => `<span class="qt no" title="No faces named ${esc(u)} yet">${esc(u)}</span>`).join('');
    el.innerHTML = `<span>Showing</span>${q.used.map((u) => `<span class="qt">${esc(u)}</span>`).join('')}${un}${ai}${other}` +
      (q.untagged.length ? `<span>${esc(q.untagged.join(', '))} ${q.untagged.length > 1 ? "aren't" : "isn't"} named on any face yet: name them under All faces.</span>` : '') +
      (q.loading ? `<span>${q.slow && !AI.model ? 'Loading AI search, first time on this device only (about 125 MB)…' : 'Searching…'}</span>` : '') +
      '<button type="button" id="clearSearch">Clear</button>';
    $('#clearSearch').onclick = () => { $('#q').value = ''; runSearch(''); };
  }

  // Shot-type chips (any number at once); counts are for the chosen week/game
  function renderTags() {
    const n = {};
    S.data.photos.forEach((p) => { if (inGame(p) && unposted(p)) (p.tags || []).forEach((t) => { if (!S.bestOnly || p.best_in_burst || p.labels?.[t]?.on) n[t] = (n[t] || 0) + 1; }); });
    // labels people added come after "With the ball", once in use
    const own = Object.keys(LB.used).filter((t) => !TAGS.some((x) => x?.[0] === t)).sort((a, b) => LB.used[b] - LB.used[a]).slice(0, 20);
    const all = [...TAGS.slice(0, 2), ...own.map((t) => [t, esc(labelName(t))]), ...TAGS.slice(2)];
    $('#tags').innerHTML = all.map((t) => !t ? '<span class="sep"></span>'
      : `<button class="chip" data-tag="${esc(t[0])}" aria-pressed="${S.tags.has(t[0])}">${t[1]}<small>${n[t[0]] || 0}</small></button>`).join('');
  }
  $('#tags').onclick = (e) => {
    const b = e.target.closest('[data-tag]'); if (!b) return;
    const t = b.dataset.tag; S.tags.has(t) ? S.tags.delete(t) : S.tags.add(t);
    renderTags(); renderGrid();
  };
  $('#searchForm').onsubmit = (e) => { e.preventDefault(); $('#q').blur(); runSearch($('#q').value); };
  $('#q').addEventListener('search', () => { if (!$('#q').value) runSearch(''); }); // the ✕ in the box

  // Search + chips + filters applied to a list, AI-ranked when the search has AI words
  function applySearch(list) {
    if (S.tags.size) list = list.filter((p) => [...S.tags].every((t) => (p.tags || []).includes(t)));
    const q = S.q;
    if (!q) return list;
    list = list.filter((p) => queryMatch(q, p));
    if (q.sim) {
      const best = list.reduce((m, p) => Math.max(m, q.sim[p._i]), -1);
      list = list.filter((p) => q.sim[p._i] >= best - AI_GAP).sort((a, b) => (a.mark < 0) - (b.mark < 0) || q.sim[b._i] - q.sim[a._i]).slice(0, AI_MAX);
      list.aiRanked = true;
    }
    return list;
  }

  // Bulk download: originals straight from Google Drive, one after another (separate files)
  const DL_MAX = 150;
  async function downloadAll() {
    const list = S.list, n = list.length, btn = $('#dlAll');
    if (!n || btn.dataset.busy) return;
    if (n > DL_MAX) { toast(`That's ${n} photos. Narrow it down to ${DL_MAX} or fewer first (shortlist, search or a game).`, 'error'); return; }
    if (!confirm(`Download ${n} full-quality photo${n === 1 ? '' : 's'} from Google Drive?\n\nThey arrive as separate files. If your browser asks to allow multiple downloads, choose Allow.`)) return;
    btn.dataset.busy = 1;
    for (let k = 0; k < n; k++) {
      btn.textContent = `⤓ ${k + 1} of ${n}…`;
      const f = document.createElement('iframe');
      f.hidden = true; f.src = driveDownload(list[k].id);
      document.body.append(f); setTimeout(() => f.remove(), 120000);
      await new Promise((r) => setTimeout(r, 900));
    }
    delete btn.dataset.busy; btn.textContent = '⤓ Download these';
    toast(`Started ${n} download${n === 1 ? '' : 's'}`);
  }
  $('#dlAll').onclick = downloadAll;

  // ─── RENDER ─────────────────────────────────────────────
  function renderAll() { renderHeader(); renderGames(); renderSort(); renderTags(); renderPeople(); renderGrid(); renderLinks(); savePicks(); }

  function renderHeader() {
    const d = S.data;
    const bursts = new Set(d.photos.map((p) => p.burst)).size;
    const named = new Set(d.people.filter((p) => p.name && !isHidden(p)).map((p) => p.name.toLowerCase())).size;
    $('#stats').innerHTML = [[d.photos.length, 'Photos'], [bursts, 'Moments'], [named, 'Named'], [Object.keys(S.star).length, 'Shortlisted']]
      .map(([n, l]) => `<div class="stat"><b>${n}</b><small>${l}</small></div>`).join('');
    $('#starOnly').textContent = `★ Shortlist (${Object.keys(S.star).length})`;
  }

  // Folder browser: a breadcrumb (tap to go back up) and the next level's folders as chips.
  // Levels with a single choice are opened automatically, so "2026" alone doesn't cost a tap.
  function renderGames() {
    const photos = S.data.photos, path = [...S.path];
    const kids = (d) => {
      const m = {};
      photos.forEach((p) => {
        const l = folderInfo(p.folder).levels;
        if (!path.every((x, i) => l[i]?.label === x) || !l[d]) return;
        (m[l[d].label] ||= { ...l[d], n: 0 }).n++;
      });
      return Object.values(m);
    };
    let ch = kids(path.length);
    const auto = path.length;
    while (ch.length === 1) { path.push(ch[0].label); ch = kids(path.length); }
    const cmp = (a, b) => (a.sort != null && b.sort != null && a.sort !== b.sort
      ? (a.desc ? (a.sort < b.sort ? 1 : -1) : (a.sort < b.sort ? -1 : 1))
      : a.label.localeCompare(b.label, undefined, { numeric: true }));
    ch.sort(cmp);
    const n = photos.filter(inFolder).length;
    const crumbs = ['<a class="crumb" href="#">📁 All events</a>']
      .concat(path.map((x, i) => i === 0 ? `<span class="sep" aria-hidden="true">›</span><a class="crumb" href="#">${esc(x)}</a>` : `<span class="sep" aria-hidden="true">›</span><button class="crumb${i >= auto ? ' auto' : ''}" data-d="${i + 1}" ${i === path.length - 1 ? 'aria-current="true"' : ''}>${esc(x)}</button>`));
    $('#folders').innerHTML = `<div class="crumbs">${crumbs.join('')}<span class="n">${n}</span></div>` +
      (ch.length ? `<div class="kids">${ch.map((c) => `<button class="chip" data-k="${esc(c.label)}">${esc(c.label)}<small>${c.n}</small></button>`).join('')}</div>` : '');
    const go = (p) => { S.path = p; renderGames(); renderTags(); renderPeople(); renderGrid(); };
    $('#folders').querySelectorAll('button.crumb').forEach((b) => (b.onclick = () => go(path.slice(0, +b.dataset.d))));
    $('#folders').querySelectorAll('.kids .chip').forEach((b) => (b.onclick = () => go([...path, b.dataset.k])));
  }

  function renderSort() {
    $('#sort').innerHTML = KEYS.map(([k, l]) => `<button data-k="${k}" aria-pressed="${k === S.sort}">${l}</button>`).join('');
    $('#sort').onclick = (e) => { const k = e.target.dataset.k; if (!k) return; S.sort = k; renderSort(); renderGrid(); };
  }

  async function renderPeople() {
    const el = $('#people');
    const counts = {};
    S.data.photos.forEach((p) => { if (inGame(p)) p.people.forEach((id) => (counts[id] = (counts[id] || 0) + 1)); });
    // only faces waiting on a suggested name (plus the one being filtered on); the rest live in All faces
    const scoped = S.data.people.filter((p) => counts[p.id] && (openSugg(p).length || S.person === personKey(p.id)))
      .sort((a, b) => (openSugg(b)[0]?.votes || 0) - (openSugg(a)[0]?.votes || 0) || counts[b.id] - counts[a.id]);
    $('#peopleHead').textContent = `Suggested names (${scoped.length})`;
    $('#openFaces').textContent = `All faces & search (${S.data.people.length})`;
    const shown = S.allPeople ? scoped : scoped.slice(0, PEOPLE_SHOWN);
    let urls = {};
    try { urls = await api.faceUrls(shown.map((p) => p.face)); } catch (e) { console.warn(e); }
    el.innerHTML = shown.map((p) => `
      <div class="person ${S.person === personKey(p.id) ? 'on' : ''}" data-id="${p.id}">
        <span class="count">${counts[p.id]}</span>
        <button class="face" aria-label="Show photos of ${esc(personLabel(p.id))}"><img src="${esc(urls[p.face] || '')}" alt="" loading="lazy"></button>
        <input value="${esc(p.name)}" placeholder="Person ${S.num[p.id]}" aria-label="Name for person ${S.num[p.id]}" maxlength="60" list="rosterList">
        ${whoLine(p)}
      </div>`).join('') || '<div class="hint">No suggestions waiting here. Open <b>All faces</b> to name the rest.</div>';
    if (scoped.length > PEOPLE_SHOWN)
      el.insertAdjacentHTML('beforeend', `<button class="more-people" id="morePeople">${S.allPeople ? 'Show fewer' : `Show all ${scoped.length}`}</button>`);
    $('#morePeople')?.addEventListener('click', () => { S.allPeople = !S.allPeople; renderPeople(); });
    el.querySelectorAll('.person').forEach((card) => {
      const id = +card.dataset.id;
      card.querySelector('.face').onclick = () => openFace(id, shown.map((q) => q.id));
      const inp = card.querySelector('input');
      inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); if (e.key === 'Escape') { inp.value = S.byId[id].name || ''; inp.blur(); } };
      inp.onblur = async () => {
        const name = inp.value.trim();
        if (name === (S.byId[id].name || '')) return;
        if (!(await nameGroup(id, name))) inp.value = S.byId[id].name || '';
      };
      card.querySelectorAll('.sugg').forEach((b) => b.addEventListener('click', () => nameGroup(id, rosterName(PLAYERS[b.dataset.player]))));
    });
    fillPeopleList();
  }

  // Under a person card: the roster player it's named after, or the best suggestion to confirm.
  function whoLine(p) {
    if (p.name) {
      const pl = rosterOf(p);
      return pl ? `<span class="who">#${esc(pl.number)} · ${esc(teamName(pl.team))}</span>` : '';
    }
    // same number on both teams of a game ties: show both and let the person pick
    return openSugg(p).slice(0, 2).map((s) => {
      const pl = PLAYERS[s.player];
      return `<button class="sugg" data-player="${esc(pl.id)}" title="Jersey #${esc(pl.number)} read in ${s.votes} photos. Tap to confirm">
        ${esc(nick(pl))} #${esc(pl.number)}<br>${esc(teamName(pl.team))}? ✓</button>`;
    }).join('');
  }
  // suggestions still worth showing: unnamed group, player not already used; ties on votes kept together
  function openSugg(p) {
    if (p.name) return [];
    const open = (p.sugg || []).filter((x) => PLAYERS[x.player] && !takenName(rosterName(PLAYERS[x.player])));
    return open.filter((x) => x.votes === open[0].votes);
  }
  const takenName = (name) => S.data.people.some((q) => q.name && q.name.toLowerCase() === name.toLowerCase());

  async function nameGroup(id, typed) {
    const p = S.byId[id], wasActive = S.person === personKey(id);
    const { name, choices } = canonicalName(typed, p);
    if (choices) { // e.g. two players called Ben: ask which one
      S.choices = { id, players: choices };
      toast(`${choices.length} players are called ${typed.trim()}. Pick one.`);
      openFace(id, S.fp?.list || [id]);
      return false;
    }
    try { await api.setName(id, name); } catch (e) { toast(e.message || 'Could not save name', 'error'); return false; }
    p.name = name; if (wasActive) S.person = personKey(id);
    toast(isHidden(p) ? 'Hidden: not a player' : name ? `Named ${name}` : 'Name cleared');
    renderHeader(); renderPeople(); renderGrid();
    if (S.idx >= 0) openLb(S.idx);
    if (!$('#fv').hidden) updateFaceCard(id);
    return true;
  }

  // ─── COPY PATH, PICKS FOR A POST ────────────────────────
  // Picks live in this browser only: {current, posts: [{name, items: [{id, path, url, note}]}]}.
  const pathOf = (p) => `${p.folder}/${p.name}`;
  async function copyText(text, msg) {
    try { await navigator.clipboard.writeText(text); }
    catch { // older browsers, or no clipboard permission
      const t = document.createElement('textarea'); t.value = text; t.style.cssText = 'position:fixed;opacity:0'; document.body.append(t); t.select();
      const okay = document.execCommand('copy'); t.remove();
      if (!okay) { toast('Could not copy. Check the browser\'s clipboard permission.', 'error'); return; }
    }
    toast(msg);
  }
  const copyPath = (p) => copyText(pathOf(p), 'Path copied');

  const PK = (() => { try { const d = JSON.parse(localStorage.getItem('pt-picks')); if (Array.isArray(d?.posts)) return d; } catch {} return { current: 0, posts: [] }; })();
  let pickNext = null; // photo waiting for a post to be named
  const post = () => PK.posts[PK.current];
  const isPicked = (id) => !!post()?.items.some((x) => x.id === id);
  function savePicks() {
    try { localStorage.setItem('pt-picks', JSON.stringify(PK)); } catch { toast('This browser won\'t save picks (private window?)', 'error'); }
    const b = $('#openPicks'); b.textContent = post() ? `Picks: ${post().name} (${post().items.length})` : 'Picks for a post';
    document.querySelectorAll('.card').forEach((c) => {
      const on = isPicked(c.dataset.id), x = c.querySelector('[data-act=pick]'); x.setAttribute('aria-pressed', on); x.textContent = on ? '✓ Picked' : '+ Pick';
    });
    const l = $('#lbPick'), p = S.list[S.idx]; if (l && p) { const on = isPicked(p.id); l.setAttribute('aria-pressed', on); l.textContent = on ? '✓ Picked' : '+ Pick for post'; }
  }
  // another tab of this browser changed the picks
  addEventListener('storage', (e) => { if (e.key === 'pt-picks' && e.newValue) { try { Object.assign(PK, JSON.parse(e.newValue)); savePicksQuiet(); } catch {} } });
  function savePicksQuiet() { if (S.data) { savePicks(); renderPicksPanel(); } }
  function togglePick(p) {
    if (!post()) { pickNext = p; openPicks(); return; }
    const items = post().items, at = items.findIndex((x) => x.id === p.id);
    if (at >= 0) {
      if (items[at].note && !confirm('Remove this pick and its note?')) return;
      items.splice(at, 1); toast(`Removed from ${post().name}`);
    } else { items.push({ id: p.id, path: pathOf(p), url: p.drive_url, note: '' }); toast(`Added to ${post().name}`); }
    savePicks();
  }
  function addPost(name) {
    name = name.replace(/\s+/g, ' ').trim(); if (!name) return;
    const at = PK.posts.findIndex((x) => x.name.toLowerCase() === name.toLowerCase());
    PK.current = at >= 0 ? at : PK.posts.push({ name, items: [] }) - 1;
    const p = pickNext; pickNext = null;
    if (p && !isPicked(p.id)) togglePick(p); else savePicks();
    renderPicksPanel();
  }
  function renderPicksPanel() {
    if ($('#pk').hidden) return;
    const cur = post(), busy = !!ZIP.busy;
    $('#pkBody').innerHTML = `
      ${pickNext ? '<p class="hint">Name the post first, then this photo is added to it.</p>' : ''}
      <form class="pk-new" id="pkNew"><input id="pkName" maxlength="60" autocomplete="off" placeholder="New post, e.g. Sat 9 Jan Catch" aria-label="New post name"><button class="btn" type="submit">Add post</button></form>
      ${PK.posts.length ? `<div class="pk-posts" role="group" aria-label="Posts">${PK.posts.map((x, i) => `<button class="chip" data-post="${i}" aria-pressed="${i === PK.current}">${esc(x.name)}<small>${x.items.length}</small></button>`).join('')}</div>` : ''}
      ${cur ? `<ul>${cur.items.map((x, i) => `<li data-i="${i}">
          <img src="${driveImg(x.id, 200)}" alt="" loading="lazy" referrerpolicy="no-referrer">
          <div><b>${esc(x.path.split('/').pop())}</b><span>${esc(x.path.split('/').slice(0, -1).join('/'))}</span>
            <input data-note value="${esc(x.note)}" maxlength="300" placeholder="Note, e.g. crop tight on the flag" aria-label="Note for ${esc(x.path.split('/').pop())}"></div>
          <button class="btn" data-drop aria-label="Remove ${esc(x.path.split('/').pop())}">Remove</button></li>`).join('')}</ul>
        ${cur.items.length ? '' : '<p class="empty">No picks for this post yet. Tap “+ Pick” on a photo.</p>'}
        <div class="acts">
          <button class="btn primary" id="pkCopy" ${cur.items.length ? '' : 'disabled'}>Copy list</button>
          <button class="btn" id="pkZip" ${cur.items.length && !busy ? '' : 'disabled'}>${busy ? esc(ZIP.busy) : 'Download picks'}</button>
          <button class="btn" id="pkDel" ${busy ? 'disabled' : ''}>Delete post</button></div>
        <p class="hint">Copy list gives three columns (path, note, Drive link) to paste into the content Sheet. Picks are saved in this browser only.</p>` : ''}`;
  }
  function openPicks() { $('#pk').hidden = false; document.body.style.overflow = 'hidden'; renderPicksPanel(); (post() ? $('#pkClose') : $('#pkName')).focus(); }
  function closePicks() { $('#pk').hidden = true; pickNext = null; if (!$('#lb').classList.contains('open')) document.body.style.overflow = ''; $('#openPicks').focus(); }
  const cell = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
  const listText = (x) => x.items.map((i) => [i.path.replace(/[\t\r\n]/g, ' '), cell(i.note), i.url].join('\t')).join('\n');
  $('#hidePosted').onclick = () => {
    hidePosted = !hidePosted; try { localStorage.setItem('pt-hide-posted', hidePosted ? '1' : '0'); } catch {}
    renderTags(); renderGrid();
  };
  $('#openPicks').onclick = openPicks; $('#pkClose').onclick = closePicks;
  $('#pk').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closePicks(); } else if (e.key.startsWith('Arrow')) e.stopPropagation(); });
  $('#pkBody').addEventListener('submit', (e) => { e.preventDefault(); addPost($('#pkName').value); });
  $('#pkBody').addEventListener('input', (e) => { if (e.target.matches('[data-note]')) { post().items[+e.target.closest('li').dataset.i].note = e.target.value; savePicks(); } });
  $('#pkBody').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.post) { PK.current = +b.dataset.post; savePicks(); renderPicksPanel(); }
    else if ('drop' in b.dataset) { post().items.splice(+b.closest('li').dataset.i, 1); savePicks(); renderPicksPanel(); }
    else if (b.id === 'pkCopy') copyText(listText(post()), `Copied ${post().items.length} pick${post().items.length === 1 ? '' : 's'}: paste into the Sheet`);
    else if (b.id === 'pkZip') downloadPicks(post());
    else if (b.id === 'pkDel' && confirm(`Delete “${post().name}” and its ${post().items.length} picks from this browser?`)) { PK.posts.splice(PK.current, 1); PK.current = Math.max(0, PK.posts.length - 1); savePicks(); renderPicksPanel(); }
  });

  // One zip per post, with a folder named after it. Photos are stored as they are (JPEGs don't shrink).
  const ZIP = { busy: '' };
  const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc32 = (b) => { let c = ~0; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return ~c >>> 0; };
  function makeZip(files) { // [{name, bytes}]
    const parts = [], dir = [], d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    let at = 0;
    const rec = (sig, n, fields) => { const v = new DataView(new ArrayBuffer(n)); v.setUint32(0, sig, true); let o = 4; for (const [size, x] of fields) { size === 2 ? v.setUint16(o, x, true) : v.setUint32(o, x, true); o += size; } return v.buffer; };
    for (const f of files) {
      const name = new TextEncoder().encode(f.name), n = f.bytes.length;
      const common = [[2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc32(f.bytes)], [4, n], [4, n], [2, name.length], [2, 0]];
      parts.push(rec(0x04034b50, 30, common), name, f.bytes);
      dir.push(rec(0x02014b50, 46, [[2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, at]]), name);
      at += 30 + name.length + n;
    }
    const size = dir.reduce((t, x) => t + (x.byteLength ?? x.length), 0);
    return new Blob([...parts, ...dir, rec(0x06054b50, 22, [[2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, at], [2, 0]])], { type: 'application/zip' });
  }
  async function downloadPicks(x) {
    if (ZIP.busy) return;
    const safe = (t) => t.replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').replace(/^\.+|\.+$/g, '').trim() || 'picks';
    const folder = safe(x.name), items = [...x.items], files = [], failed = [], used = new Set();
    for (const [i, it] of items.entries()) {
      ZIP.busy = `Getting ${i + 1} of ${items.length}…`; renderZip();
      try {
        const r = await fetch(driveOriginal(it.id), { credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (!r.ok || /text\/html/.test(r.headers.get('content-type') || '')) throw new Error(`Drive said ${r.status}`);
        const base = safe(it.path.split('/').pop()), dot = base.lastIndexOf('.');
        let name = base; for (let n = 2; used.has(name.toLowerCase()); n++) name = dot > 0 ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`;
        used.add(name.toLowerCase());
        files.push({ name: `${folder}/${name}`, bytes: new Uint8Array(await r.arrayBuffer()) });
      } catch (e) { console.warn(it.path, e); failed.push(it.path.split('/').pop()); }
    }
    if (files.length) {
      const a = document.createElement('a'); a.href = URL.createObjectURL(makeZip(files)); a.download = `${folder}.zip`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    ZIP.busy = ''; renderZip();
    if (failed.length) toast(`${failed.length} of ${items.length} didn't download: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}`, 'error');
    else toast(`Downloaded ${folder}.zip`);
  }
  function renderZip() { const b = $('#pkZip'); if (b) { b.textContent = ZIP.busy || 'Download picks'; b.disabled = !!ZIP.busy; $('#pkDel').disabled = !!ZIP.busy; } }

  // ─── CHECK LINKS ────────────────────────────────────────
  // Pictures come straight from Google Drive. run.py (links.py) finds folders that stopped being shared;
  // their photos are hidden and listed here. Each visit re-tests them, so a folder that is shared again
  // comes back without waiting for the next run. A photo that fails while browsing is listed too.
  const driveFolder = (id) => `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;
  const inPath = (p, path) => p.folder === path || p.folder.startsWith(path + '/');
  const LK = { failed: new Set(), busy: false };
  const loads = (id) => new Promise((done) => {
    const im = new Image(), t = setTimeout(() => done(false), 15000);
    im.referrerPolicy = 'no-referrer';
    im.onload = () => { clearTimeout(t); done(true); }; im.onerror = () => { clearTimeout(t); done(false); };
    im.src = `${driveImg(id, 100)}&t=${Date.now()}`;
  });
  function brokenFolders() {
    return (S.data.links?.hidden || []).map((h) => ({ ...h, photos: S.everyPhoto.filter((p) => p.off && inPath(p, h.path)) })).filter((h) => h.photos.length);
  }
  // Test one photo from each game folder inside; show again the ones that open.
  async function recheckLinks(only) {
    if (LK.busy) return 0;
    const open = S.data;
    LK.busy = true; renderLinks();
    let back = 0;
    for (const h of brokenFolders().filter((x) => !only || x.path === only)) {
      const games = Object.groupBy ? Object.groupBy(h.photos, (p) => p.folder) : h.photos.reduce((o, p) => ((o[p.folder] ||= []).push(p), o), {});
      await Promise.all(Object.values(games).map(async (ps) => {
        if (await loads(ps[Math.floor(Math.random() * ps.length)].id)) { ps.forEach((p) => delete p.off); back += ps.length; }
      }));
    }
    for (const id of [...LK.failed]) if (await loads(id)) { LK.failed.delete(id); back++; }
    LK.busy = false;
    if (S.data !== open) { if (S.data) recheckLinks(); return 0; }
    if (back) { S.data.photos = S.everyPhoto.filter((p) => !p.off && !LK.failed.has(p.id)); renderAll(); toast(back === 1 ? '1 photo is back' : `${back} photos are back`); }
    renderLinks();
    return back;
  }
  // A picture that fails while browsing: one more try, then hide it and list it.
  $('#grid').addEventListener('error', (e) => {
    const im = e.target, card = im.closest?.('.card'); if (!card || im.tagName !== 'IMG' || !navigator.onLine) return;
    const id = card.dataset.id;
    if (!im.dataset.again) { im.dataset.again = 1; setTimeout(() => { im.src = `${driveImg(id, GRID_PX)}&t=${Date.now()}`; }, 1500); return; }
    card.hidden = true; LK.failed.add(id); renderLinks();
  }, true);
  function renderLinks() {
    const l = S.data.links, broken = brokenFolders(), failed = [...LK.failed].map((id) => S.photoById[id]).filter(Boolean);
    const todo = broken.length + (l?.bad || []).length + (failed.length ? 1 : 0), b = $('#openLinks');
    b.hidden = !todo; b.textContent = `⚠ Check links (${todo})`;
    if ($('#lk').hidden) return;
    const n = (k, one, many = one + 's') => `${k.toLocaleString('en')} ${k === 1 ? one : many}`;
    const where = (path) => { const i = folderInfo(S.everyPhoto.find((p) => inPath(p, path)).folder), weeks = [...new Set(S.everyPhoto.filter((p) => inPath(p, path)).map((p) => folderInfo(p.folder).week).filter(Boolean))].sort((a, b) => a - b); return [i.event, weeks.length ? `week ${weeks.join(', ')}` : ''].filter(Boolean).join(' · '); };
    const open = (id) => id ? `<a class="btn" href="${driveFolder(id)}" target="_blank" rel="noopener">Open in Drive</a>` : '';
    const row = (title, sub, acts) => `<li><div><b>${title}</b><span>${sub}</span></div><div class="acts">${acts}</div></li>`;
    $('#lkAll').textContent = LK.busy ? 'Checking…' : 'Check again'; $('#lkAll').disabled = LK.busy;
    $('#lkBody').innerHTML = `
      ${todo ? '' : '<p class="empty">Every link works.</p>'}
      ${broken.length ? `<h3>Hidden: these folders don't open any more</h3>
        <p class="hint">The owner stopped sharing them, or moved or deleted them. Ask them to set the folder to “Anyone with the link”, then tap Check again. The photos come back on their own.</p>
        <ul>${broken.map((h) => row(esc(h.path.split('/').pop()), `${n(h.photos.length, 'photo')} hidden · ${esc(where(h.path))}`, open(h.id))).join('')}</ul>` : ''}
      ${failed.length ? `<h3>Didn't load just now</h3><p class="hint">These failed while you were browsing. It may only be a slow connection.</p>
        <ul>${failed.slice(0, 50).map((p) => row(esc(p.name), esc(p.folder), `<a class="btn" href="${esc(p.drive_url)}" target="_blank" rel="noopener">Open in Drive</a>`)).join('')}</ul>${failed.length > 50 ? `<p class="hint">and ${failed.length - 50} more</p>` : ''}` : ''}
      ${l?.bad?.length ? `<h3>Links that never gave any photos</h3><p class="hint">From the list of Drive links. They were already closed or empty, so nothing was added. They need a new or re-shared link, then a run on the media Mac.</p>
        <ul>${l.bad.map((x) => row(esc(x.name || 'Name unknown'), x.why === 'empty' ? 'Opens, but the folder is empty' : `Doesn't open · <span class="mono">${esc(x.id.slice(0, 12))}…</span>`, open(x.id))).join('')}</ul>` : ''}
      ${l?.checked ? `<p class="hint">${n(l.ok || 0, 'game folder')} open fine. Last full check: ${esc(new Date(l.checked).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }))}.</p>` : ''}`;
  }
  $('#openLinks').onclick = () => { $('#lk').hidden = false; document.body.style.overflow = 'hidden'; renderLinks(); $('#lkClose').focus(); };
  const closeLinks = () => { $('#lk').hidden = true; document.body.style.overflow = ''; $('#openLinks').focus(); };
  $('#lkClose').onclick = closeLinks;
  $('#lk').addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLinks(); });
  $('#lkAll').onclick = async () => { if (!(await recheckLinks())) toast('No change: they still don\'t open'); };

  // ─── ALL FACES ──────────────────────────────────────────
  const FV_PAGE = 150;
  const FV_FILTERS = [['sugg', 'Suggested'], ['unnamed', 'Unnamed'], ['named', 'Named'], ['check', '⚠ Check'], ['all', 'All'], ['hidden', 'Not players']];
  S.fv = { filter: 'sugg', q: '', list: [], shown: 0 };

  function faceText(p) { // everything a search can match
    const bits = [personLabel(p.id), `person ${S.num[p.id]}`, p.event || '', ...(p.teams || []).map(teamName)];
    const named = rosterOf(p);
    [...(p.sugg || []).map((x) => PLAYERS[x.player]), named].filter(Boolean)
      .forEach((pl) => bits.push(pl.full_name, nick(pl), `#${pl.number}#`, teamName(pl.team)));
    return bits.join(' | ').toLowerCase();
  }
  function faceMatches(p) {
    const f = S.fv.filter;
    if ((f === 'hidden') !== isHidden(p)) return false;
    if (f === 'check' && !needsCheck(p)) return false;
    if (f === 'sugg' && !openSugg(p).length) return false;
    if (f === 'unnamed' && p.name) return false;
    if (f === 'named' && !p.name) return false;
    const words = S.fv.q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const t = faceText(p);
    // a number ("8" or "#8") matches that jersey exactly, not 84 or 88
    return words.every((w) => (/^#?\d{1,2}$/.test(w) ? t.includes(`#${w.replace('#', '')}#`) : t.includes(w)));
  }
  function faceCardInner(p, urls) {
    const sg = openSugg(p)[0], pl = rosterOf(p);
    const sub = isHidden(p) ? '' : p.name ? (needsCheck(p) ? '⚠ check' : '') + (pl ? ` #${pl.number} · ${teamName(pl.team)}` : '') :
      sg ? `${nick(PLAYERS[sg.player])} #${PLAYERS[sg.player].number}?` : (p.teams || []).map(teamName).join(' / ');
    const where = '';
    return `<span class="count">${p.count}</span><img src="${esc(urls[p.face] || '')}" alt="" loading="lazy">
      <span class="nm ${p.name ? '' : 'anon'}">${esc(personLabel(p.id))}</span><span class="sub2 ${sg || needsCheck(p) ? 'gold' : ''}">${esc([sub, where].filter(Boolean).join(' · '))}</span>`;
  }

  function openFaces() {
    $('#fv').hidden = false; document.body.style.overflow = 'hidden';
    $('#fvFilter').innerHTML = FV_FILTERS.map(([k, l]) => `<button data-k="${k}" aria-pressed="${k === S.fv.filter}">${l}</button>`).join('');
    renderFaces();
    if (matchMedia('(hover: hover)').matches) $('#fvSearch').focus();
  }
  function closeFaces() { $('#fv').hidden = true; document.body.style.overflow = ''; }

  function renderFaces() {
    S.fv.list = S.data.people.filter(faceMatches)
      .sort((a, b) => (openSugg(b)[0]?.votes || 0) - (openSugg(a)[0]?.votes || 0) || b.count - a.count).map((p) => p.id);
    $('#fvCount').textContent = `${S.fv.list.length} faces`;
    $('#fvGrid').innerHTML = S.fv.list.length ? '' : '<div class="empty">No faces match.</div>';
    S.fv.shown = 0; moreFaces();
  }
  async function moreFaces() {
    if (S.fv.shown >= S.fv.list.length) return;
    const ids = S.fv.list.slice(S.fv.shown, S.fv.shown + FV_PAGE); S.fv.shown += ids.length;
    let urls = {};
    try { urls = await api.faceUrls(ids.map((id) => S.byId[id].face)); } catch (e) { console.warn(e); }
    $('#fvGrid').insertAdjacentHTML('beforeend', ids.map((id) => {
      const p = S.byId[id];
      return `<button class="fcard ${openSugg(p).length ? 'has-sugg' : ''}" data-id="${id}" aria-label="${esc(personLabel(id))}">${faceCardInner(p, urls)}</button>`;
    }).join(''));
  }
  new IntersectionObserver((es) => { if (es[0].isIntersecting && !$('#fv').hidden) moreFaces(); }, { root: $('#fv'), rootMargin: '800px' }).observe($('#fvMore'));

  async function updateFaceCard(id) { // keep the grid in place; dim faces that no longer fit the filter
    const card = $(`.fcard[data-id="${id}"]`); if (!card) return;
    const p = S.byId[id], urls = await api.faceUrls([p.face]);
    card.innerHTML = faceCardInner(p, urls);
    card.classList.toggle('has-sugg', openSugg(p).length > 0);
    card.classList.toggle('done', !faceMatches(p));
  }

  // ─── FACE PANEL: confirm or pick a name, then step to the next face ──
  S.fp = null;
  async function openFace(id, list) {
    const p = S.byId[id]; if (!p) return;
    S.fp = { id, list: list || [id] };
    const urls = await api.faceUrls([p.face]);
    const photos = S.data.photos.filter((ph) => ph.people.includes(id)).slice(0, 6); // already best-first
    const choices = S.choices?.id === id ? S.choices.players : null; S.choices = null;
    const sugg = choices || openSugg(p).map((x) => PLAYERS[x.player]);
    const teams = p.teams || [];
    const chip = (pl, sug) => `<button class="pl ${sug ? 'sug' : ''}" data-player="${esc(pl.id)}"><b>#${esc(pl.number)}</b>${esc(nick(pl))}</button>`;
    let picks = sugg.length ? `<h4>${choices ? 'Which one?' : `Suggested from jersey number${sugg.length > 1 ? ' (same number on both teams)' : ''}`}</h4><div class="row-chips">${sugg.map((pl) => chip(pl, true)).join('')}</div>` : '';
    teams.forEach((t) => { const ps = teamPlayers(t); if (ps.length) picks += `<h4>${esc(teamName(t))}</h4><div class="row-chips">${ps.map((pl) => chip(pl, false)).join('')}</div>`; });
    const i = S.fp.list.indexOf(id), n = S.fp.list.length;
    $('#fpSheet').innerHTML = `
      <div class="fp-head"><img src="${esc(urls[p.face] || '')}" alt="">
        <div><h3>${esc(personLabel(id))}</h3><p>${p.count} photos${teams.length ? ' · seen in ' + teams.map((t) => esc(teamName(t))).join(', ') + ' games' : ''}</p></div>
        <button class="btn x" id="fpClose" aria-label="Close">✕</button></div>
      ${needsCheck(p) ? `<p class="warn">⚠ ${linked(p) ? `${esc(p.name)} plays for ${esc(teamName(linked(p).team))}, but this face was only seen in ${teams.map((t) => esc(teamName(t))).join(' and ')} games.` : `"${esc(p.name)}" doesn't match one roster player.`} Check the photos, then pick the right player below.</p>` : ''}
      <div class="fp-samples">${photos.map((ph) => sampleCrop(ph, id)).join('')}</div>
      <div class="picks">${picks || '<p class="hint">No team known for this face. Type a name below.</p>'}</div>
      <div class="fp-name"><input id="fpInput" value="${esc(p.name)}" placeholder="Type a name" list="rosterList" maxlength="60" autocomplete="off">
        <button class="btn primary" id="fpSave">Save</button></div>
      <div class="fp-nav">
        <button class="btn" id="fpPrev" ${i <= 0 ? 'disabled' : ''}>← Prev</button>
        <button class="btn" id="fpPhotos">Show their photos</button>
        <button class="btn" id="fpHide">${isHidden(p) ? 'Undo not a player' : 'Not a player'}</button>
        <span class="grow"></span>
        <span class="hint">${n > 1 ? `${i + 1} / ${n}` : ''}</span>
        <button class="btn" id="fpNext" ${i >= n - 1 ? 'disabled' : ''}>Skip →</button>
      </div>`;
    $('#fp').hidden = false; document.body.style.overflow = 'hidden';
    $('#fpSheet').scrollTop = 0;
  }
  // A sample photo zoomed on this person: face plus the jersey below it (4:3 tile).
  function sampleCrop(ph, id) {
    const f = ph.faces.find((x) => x.person === id);
    const url = driveImg(ph.id, f ? 800 : 320);
    if (!f) return `<div class="crop" style="background-image:url('${url}');background-size:cover;background-position:center"></div>`;
    const [x1, y1, x2, y2] = f.bbox, fw = x2 - x1, fh = y2 - y1;
    let cw = Math.min(ph.w, Math.max(fw * 5.5, ph.w * 0.14)), ch = cw * 0.75;
    if (ch > ph.h) { ch = ph.h; cw = ch / 0.75; }
    const cx = Math.max(0, Math.min(ph.w - cw, (x1 + x2) / 2 - cw / 2));
    const cy = Math.max(0, Math.min(ph.h - ch, y1 - fh * 0.7));
    const pos = (c, size, full) => (full - size <= 0 ? 0 : (c / (full - size)) * 100);
    return `<div class="crop" style="background-image:url('${url}');background-size:${(ph.w / cw) * 100}% ${(ph.h / ch) * 100}%;background-position:${pos(cx, cw, ph.w)}% ${pos(cy, ch, ph.h)}%"></div>`;
  }

  function closeFace() { $('#fp').hidden = true; S.fp = null; if ($('#fv').hidden) document.body.style.overflow = ''; }
  function stepFace(d) {
    if (!S.fp) return;
    const next = S.fp.list[S.fp.list.indexOf(S.fp.id) + d];
    if (next != null) openFace(next, S.fp.list); else closeFace();
  }
  async function nameFromPanel(name) {
    if (!S.fp || !name) return;
    if (await nameGroup(S.fp.id, name)) stepFace(1); // straight on to the next face
  }

  function fillPeopleList() {
    const seen = new Set(), opts = [];
    S.data.people.forEach((p) => {
      if (isHidden(p)) return;
      const label = personLabel(p.id);
      if (!seen.has(label.toLowerCase())) { seen.add(label.toLowerCase()); opts.push(label); }
    });
    Object.values(PLAYERS).forEach((p) => {
      const n = rosterName(p);
      if (!seen.has(n.toLowerCase())) { seen.add(n.toLowerCase()); opts.push(n); }
    });
    $('#peopleList').innerHTML = opts.map((o) => `<option value="${esc(o)}">`).join('');
    if (!$('#rosterList')) document.body.insertAdjacentHTML('beforeend', '<datalist id="rosterList"></datalist>');
    $('#rosterList').innerHTML = Object.values(PLAYERS).sort((a, b) => a.team.localeCompare(b.team) || byNumber(a, b))
      .map((p) => `<option value="${esc(rosterName(p))}">#${esc(p.number)} ${esc(teamName(p.team))}</option>`).join('');
  }

  function filtered() {
    let list = S.data.photos.filter((p) => inGame(p) && unposted(p));
    if (S.starOnly) list = list.filter((p) => S.star[p.id]);
    if (S.person) list = list.filter((p) => p.people.some((id) => personKey(id) === S.person));
    else if (S.bestOnly && !S.starOnly) { // a frame someone labelled by hand always shows when looking for that label
      const want = new Set([...S.tags, ...(S.q?.tags || []).flat()]);
      list = list.filter((p) => p.best_in_burst || (p.labels && handLabels(p).some((t) => want.has(t))));
    }
    list = applySearch(list);
    return list.aiRanked ? list : [...list].sort((a, b) => points(b, S.sort) - points(a, S.sort));
  }

  function renderGrid() {
    S.list = filtered();
    const tag = $('#filterTag');
    if (S.person) {
      const g = S.data.people.find((p) => personKey(p.id) === S.person);
      tag.textContent = `${personLabel(g.id)} ✕`; tag.classList.add('show');
    } else tag.classList.remove('show');
    $('#bestOnly').setAttribute('aria-pressed', S.bestOnly);
    const posted = S.data.photos.filter((p) => p.posted).length, hp = $('#hidePosted');
    hp.hidden = !posted; hp.setAttribute('aria-pressed', hidePosted); hp.textContent = `Hide already posted (${posted})`;
    $('#bestOnly').style.opacity = S.person || S.starOnly ? 0.4 : 1;
    $('#starOnly').setAttribute('aria-pressed', S.starOnly);
    $('#countLabel').textContent = `${S.list.length} photos · ${S.list.aiRanked ? 'best AI match first' : `sorted by ${LABEL[S.sort].toLowerCase()}`}`;
    S.shown = 0;
    $('#grid').innerHTML = S.list.length ? '' : `<div class="empty">${S.starOnly ? 'Nothing shortlisted here yet. Tap ★ on a photo to add it.' : 'No photos match.'}</div>`;
    morePhotos();
  }

  function morePhotos() {
    if (S.shown >= S.list.length) return;
    const from = S.shown, to = Math.min(S.list.length, from + PAGE);
    S.shown = to;
    $('#grid').insertAdjacentHTML('beforeend', S.list.slice(from, to).map((p, k) => cardHtml(p, from + k)).join(''));
    requestAnimationFrame(() => { if ($('#more').getBoundingClientRect().top < innerHeight + 1200) morePhotos(); });
  }
  new IntersectionObserver((es) => { if (es[0].isIntersecting && S.data) morePhotos(); }, { rootMargin: '1200px' }).observe($('#more'));

  function cardTags(p) { // labels people added, then who is in it
    const names = [...new Map(p.people.filter((id) => !isHidden(S.byId[id])).map((id) => [personKey(id), id])).values()];
    return (p.posted ? '<span class="tag posted" title="Used on JFF\'s Instagram">Posted</span>' : '') + (p.labels ? handLabels(p).map((t) => `<span class="tag lab">${esc(labelName(t))}</span>`).join('') : '')
      + names.map((id) => `<span class="tag ${S.byId[id]?.name ? '' : 'anon'}">${esc(personLabel(id))}</span>`).join('');
  }
  const badgeHtml = (p) => { const v = score(p, S.sort); return `<span class="badge" style="color:${color(v)}">${v}<small>${LABEL[S.sort]}${p.mark ? ` ${signed(p.mark)}` : ''}</small></span>`; };
  const cardsOf = (id) => document.querySelectorAll(`.card[data-id="${CSS.escape(id)}"]`);
  function syncMark(p) { // cards stay where they are until the next sort, so nothing jumps under the finger
    cardsOf(p.id).forEach((c) => {
      c.classList.toggle('bad', p.mark < 0); c.dataset.mark = p.mark; c.querySelector('.badge').outerHTML = badgeHtml(p);
      [['up', 1], ['down', -1]].forEach(([a, m]) => { const b = c.querySelector(`[data-act=${a}]`); b.setAttribute('aria-pressed', p.mark === m); b.title = markTitle(p, m); });
    });
    if (S.list[S.idx] === p) { const a = document.activeElement?.id; renderSide(p); if (a) $('#' + a)?.focus(); }
  }
  function cardHtml(p, i) {
    const s = p.scores, on = !!S.star[p.id];
    return `<div class="card ${on ? 'starred' : ''} ${p.mark < 0 ? 'bad' : ''}" data-id="${esc(p.id)}" data-mark="${p.mark || 0}">
      <button class="open" data-i="${i}" aria-label="${esc(p.name)}, ${LABEL[S.sort]} ${score(p, S.sort)}">
        <div class="thumb">
          <img src="${driveImg(p.id, GRID_PX)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">
          <span class="pill rank">#${i + 1}</span>
          ${p.burst_size > 1 && !S.person ? `<span class="pill burst">${p.burst_size} frames</span>` : ''}
          ${badgeHtml(p)}
        </div>
        <div class="meta">
          <div class="bars">${KEYS.slice(1).map(([k, l]) => `<span class="bar" title="${l} ${s[k]}">${l}<i><b style="--v:${s[k] / 100};--c:${color(s[k])}"></b></i></span>`).join('')}</div>
          <div class="tags">${cardTags(p)}</div>
        </div>
      </button>
      <div class="cact">
        <button type="button" data-act="copy">Copy path</button>
        <button type="button" data-act="pick" aria-pressed="${isPicked(p.id)}">${isPicked(p.id) ? '✓ Picked' : '+ Pick'}</button>
        ${markBtn(p, -1)}${markBtn(p, 1)}
      </div>
      <button class="star" data-star="${esc(p.id)}" aria-pressed="${on}" aria-label="${on ? 'Remove from' : 'Add to'} shortlist">★</button>
    </div>`;
  }

  async function toggleStar(id) {
    const on = !S.star[id];
    const prev = S.star[id];
    if (on) S.star[id] = { photo_id: id, added_by: S.user.email, added_at: new Date().toISOString() }; else delete S.star[id];
    syncStarUi(id);
    try { await api.star(id, on); toast(on ? 'Added to shortlist' : 'Removed from shortlist'); }
    catch (e) { if (prev) S.star[id] = prev; else delete S.star[id]; syncStarUi(id); toast(e.message || 'Could not update shortlist', 'error'); }
  }
  function syncStarUi(id) {
    const on = !!S.star[id];
    document.querySelectorAll(`.card[data-id="${CSS.escape(id)}"]`).forEach((c) => {
      c.classList.toggle('starred', on); c.querySelector('.star').setAttribute('aria-pressed', on);
    });
    renderHeader();
    if (S.idx >= 0 && S.list[S.idx]?.id === id) renderSide(S.list[S.idx]);
  }

  // Face boxes can be hidden to see the plain photo: tap the photo, the button, or press F. Remembered.
  let plain = false; try { plain = localStorage.getItem('pt-plain') === '1'; } catch {}
  function showFaces() {
    $('#stage').classList.toggle('plain', plain);
    const b = $('#lbFaces'); if (b) b.textContent = plain ? 'Show faces' : 'Hide faces';
  }
  function toggleFaces() {
    plain = !plain; closeFix(); showFaces();
    try { localStorage.setItem('pt-plain', plain ? '1' : '0'); } catch {}
  }

  // ─── LIGHTBOX ───────────────────────────────────────────
  function openLb(i) {
    S.idx = i; const p = S.list[i]; if (!p) return;
    closeFix();
    const minFace = p.w * 0.018;
    const boxes = p.faces.map((f, j) => {
      const [x1, y1, x2, y2] = f.bbox;
      if (f.person == null && !f.fixed && x2 - x1 < minFace) return '';
      const cls = f.fixed ? 'fixed' : f.person == null || !S.byId[f.person]?.name ? 'anon' : '';
      const label = f.person == null ? (f.fixed ? 'Not tagged' : '?') : personLabel(f.person);
      return `<button class="box ${cls}" data-face="${j}" title="Fix who this is"
        style="left:${(x1 / p.w) * 100}%;top:${(y1 / p.h) * 100}%;width:${((x2 - x1) / p.w) * 100}%;height:${((y2 - y1) / p.h) * 100}%"><span>${esc(label)}</span></button>`;
    }).join('');
    $('#stage').innerHTML = `<img src="${driveImg(p.id, VIEW_PX)}" alt="${esc(p.name)}" referrerpolicy="no-referrer">${boxes}`;
    renderSide(p);
    showFaces();
    $('#lb').classList.add('open'); document.body.style.overflow = 'hidden';
    $('#lbClose').focus();
  }

  function renderSide(p) {
    const s = p.scores, st = S.star[p.id];
    $('#side').innerHTML = `
      <h2 style="color:${color(score(p, 'overall'))}">${score(p, 'overall')}<small>overall${p.mark ? ` (${s.overall} ${p.mark > 0 ? '+' : '−'} ${MARK})` : ''}</small></h2>
      <div class="rows">${KEYS.slice(1).map(([k, l]) => `<div class="row"><span class="k">${l}</span><i><b style="--v:${s[k] / 100};--c:${color(s[k])}"></b></i><span class="v">${s[k]}</span></div>`).join('')}</div>
      <div class="file mono">${esc(p.folder)}/${esc(p.name)}${p.burst_size > 1 ? ` · burst of ${p.burst_size}${p.best_in_burst ? ' (best)' : ''}` : ''}</div>
      <div class="actions">
        <button class="btn gold" id="lbStar" aria-pressed="${!!st}">${st ? '★ Shortlisted' : '☆ Add to shortlist'}</button>
        <a class="btn primary" href="${driveDownload(p.id)}" rel="noopener">Download original</a>
        <a class="btn" href="${esc(p.drive_url)}" target="_blank" rel="noopener">Open in Drive</a>
        <button class="btn" id="lbFaces">${plain ? 'Show faces' : 'Hide faces'}</button>
        <button class="btn" id="lbCopy">Copy path</button>
        <button class="btn gold" id="lbPick" aria-pressed="${isPicked(p.id)}">${isPicked(p.id) ? '✓ Picked' : '+ Pick for post'}</button>
        <button class="btn bad" id="lbDown" aria-pressed="${p.mark < 0}" title="${esc(markTitle(p, -1))}">Bad photo ${signed(-1)}</button>
        <button class="btn good" id="lbUp" aria-pressed="${p.mark > 0}" title="${esc(markTitle(p, 1))}">Great photo ${signed(1)}</button>
      </div>
      ${p.mark ? `<div class="by">${esc(markText(p))}</div>` : ''}
      ${st ? `<div class="by">Shortlisted by ${esc(st.added_by)}</div>` : ''}
      <div class="labels" id="labels">${labelsHtml(p)}</div>
      <div class="actions"><button class="btn" id="prev">← Prev</button><button class="btn" id="next">Next →</button></div>
      <div class="legend">Tap the photo to hide or show the face boxes. Tap a face box to fix who it is. <b>Overall</b> mostly how much it looks like the photos JFF picks for Instagram; it learns from those and from your +25 and −25 marks · <b>Faces</b> main players' faces clear and turned to the camera · <b>Clarity</b> sharpness of the main player · <b>Action</b> live play ·
        <b>Framing</b> player size, placement, cut-offs · <b>Moment</b> emotion and celebration · <b>Look</b> overall appeal.
        Clarity, action, moment and look are ranked within each game (100 = best in that game).</div>`;
    $('#lbStar').onclick = () => toggleStar(p.id);
    $('#lbFaces').onclick = toggleFaces;
    $('#lbCopy').onclick = () => copyPath(p);
    $('#lbPick').onclick = () => togglePick(p);
    $('#lbDown').onclick = () => markDown(p);
    $('#lbUp').onclick = () => markUp(p);
    $('#prev').onclick = () => openLb(Math.max(0, S.idx - 1));
    $('#next').onclick = () => openLb(Math.min(S.list.length - 1, S.idx + 1));
  }

  function closeLb() { closeFix(); $('#lb').classList.remove('open'); document.body.style.overflow = ''; S.idx = -1; }

  // ─── FACE FIXES ─────────────────────────────────────────
  function openFix(btn) {
    const p = S.list[S.idx], j = +btn.dataset.face, f = p.faces[j];
    S.fixing = { p, j };
    $('#fixTitle').textContent = f.person == null ? 'Who is this?' : `Is this ${personLabel(f.person)}?`;
    const inp = $('#fixInput'); inp.value = f.person == null ? '' : personLabel(f.person);
    renderPicks(p, f);
    const r = btn.getBoundingClientRect(), box = $('#fix');
    box.classList.add('open');
    const w = box.offsetWidth, h = box.offsetHeight;
    box.style.left = Math.max(16, Math.min(innerWidth - w - 16, r.left)) + 'px';
    box.style.top = (r.bottom + h + 24 < innerHeight ? r.bottom + 24 : Math.max(16, r.top - h - 8)) + 'px';
    if (matchMedia('(hover: hover)').matches) { inp.focus(); inp.select(); } // no keyboard pop-up on phones
    else $('#fixPicks').scrollTop = 0;
  }

  // Tappable roster players: suggestions for this face's group, then both teams of this game.
  function renderPicks(p, f) {
    if (!inRoster(p)) { // outside the roster's event: any name, no team lists
      $('#fixPicks').innerHTML = `<p class="hint">Not an ${esc(ROSTER_EVENT)} game, so no team lists here. Type any name: the same name on another face joins them.</p>`;
      $('#fixPicks').hidden = false; return;
    }
    const g = f.person != null ? S.byId[f.person] : null;
    const sugg = (g?.sugg || []).map((x) => PLAYERS[x.player]).filter(Boolean);
    const teams = (S.data.games?.[p.folder] || []).length ? S.data.games[p.folder] : g?.teams || [];
    const chip = (pl, sug) => `<button class="pl ${sug ? 'sug' : ''}" data-player="${esc(pl.id)}"><b>#${esc(pl.number)}</b>${esc(nick(pl))}</button>`;
    let html = sugg.length ? `<h4>Suggested from jersey number</h4><div class="row-chips">${sugg.map((pl) => chip(pl, true)).join('')}</div>` : '';
    teams.forEach((t) => { const ps = teamPlayers(t); if (ps.length) html += `<h4>${esc(teamName(t))}</h4><div class="row-chips">${ps.map((pl) => chip(pl, false)).join('')}</div>`; });
    $('#fixPicks').innerHTML = html;
    $('#fixPicks').hidden = !html;
  }

  // A roster player was picked for the face being fixed.
  function pickPlayer(pl) {
    const name = rosterName(pl), { p, j } = S.fixing || {};
    if (!p) return;
    const existing = resolvePerson(name);
    if (existing !== undefined) return saveFix(existing);
    const gid = p.faces[j].person;
    if (gid != null && !S.byId[gid]?.name) { closeFix(); return nameGroup(gid, name); } // name the whole group
    toast(gid == null ? `${name} has no face group yet. Name them on a clearer photo first.`
      : `${name} has no face group yet, and this face is in ${personLabel(gid)}'s group. Pick "Not a known person" or name ${name} on another photo first.`, 'error');
  }
  function closeFix() { $('#fix').classList.remove('open'); S.fixing = null; }

  function resolvePerson(text) {
    const t = text.trim().toLowerCase();
    if (!t) return undefined;
    const m = t.match(/^person\s*(\d+)$/);
    if (m) return S.data.people.find((p) => S.num[p.id] === +m[1])?.id;
    const named = S.data.people.filter((p) => p.name && p.name.toLowerCase() === t);
    // names are per event: prefer this photo's event (another event's group is moved over on the next run)
    const ev = S.fixing?.p ? folderInfo(S.fixing.p.folder).event : '';
    return named.sort((a, b) => (b.event === ev) - (a.event === ev) || b.count - a.count)[0]?.id;
  }

  async function saveFix(gid) {
    const { p, j } = S.fixing || {};
    if (!p) return;
    const f = p.faces[j], before = { person: f.person, fixed: f.fixed };
    f.person = gid; f.fixed = true; recomputePeople(p);
    closeFix(); openLb(S.idx);
    try { await api.setFix(p.id, j, gid); toast('Saved. Face groups learn from this on the next photo run'); }
    catch (e) { Object.assign(f, before); recomputePeople(p); openLb(S.idx); toast(e.message || 'Could not save fix', 'error'); }
  }

  // ─── EVENTS ─────────────────────────────────────────────
  $('#grid').addEventListener('click', (e) => {
    const star = e.target.closest('.star'); if (star) return toggleStar(star.dataset.star);
    const act = e.target.closest('[data-act]');
    if (act) { const p = S.photoById[act.closest('.card').dataset.id]; return { copy: copyPath, pick: togglePick, up: markUp, down: markDown }[act.dataset.act](p); }
    const open = e.target.closest('.open'); if (open) openLb(+open.dataset.i);
  });
  $('#stage').addEventListener('click', (e) => { const b = e.target.closest('.box'); if (b) openFix(b); else if (S.fixing) closeFix(); else if (e.target.closest('img')) toggleFaces(); });
  $('#fixPicks').addEventListener('click', (e) => { const b = e.target.closest('.pl'); if (b) pickPlayer(PLAYERS[b.dataset.player]); });
  $('#fixSave').onclick = () => {
    const pl = BY_NAME[$('#fixInput').value.trim().toLowerCase()];
    if (pl && resolvePerson($('#fixInput').value) === undefined) return pickPlayer(pl);
    const gid = resolvePerson($('#fixInput').value);
    if (gid === undefined) return toast('No one with that name yet. Name their face group in People first.', 'error');
    saveFix(gid);
  };
  $('#fixInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#fixSave').click(); if (e.key === 'Escape') closeFix(); });
  $('#fixNone').onclick = () => saveFix(null);
  $('#fixCancel').onclick = closeFix;
  $('#lbClose').onclick = closeLb;
  $('#openFaces').onclick = openFaces;
  $('#fvClose').onclick = closeFaces;
  $('#fvFilter').onclick = (e) => { const k = e.target.dataset.k; if (!k) return; S.fv.filter = k;
    $('#fvFilter').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.k === k)); renderFaces(); };
  let fvT; $('#fvSearch').oninput = (e) => { clearTimeout(fvT); fvT = setTimeout(() => { S.fv.q = e.target.value; renderFaces(); }, 150); };
  $('#fvGrid').addEventListener('click', (e) => { const c = e.target.closest('.fcard'); if (c) openFace(+c.dataset.id, S.fv.list); });
  $('#fp').addEventListener('click', (e) => {
    if (e.target.id === 'fp' || e.target.closest('#fpClose')) return closeFace();
    const pl = e.target.closest('.pl'); if (pl) return nameFromPanel(rosterName(PLAYERS[pl.dataset.player]));
    if (e.target.closest('#fpSave')) return nameFromPanel($('#fpInput').value.trim());
    if (e.target.closest('#fpNext')) return stepFace(1);
    if (e.target.closest('#fpHide')) { // referee, spectator, photographer…
      const id = S.fp.id;
      if (isHidden(S.byId[id])) return nameGroup(id, '').then(() => openFace(id, S.fp?.list));
      return nameFromPanel(HIDDEN);
    }
    if (e.target.closest('#fpPrev')) return stepFace(-1);
    if (e.target.closest('#fpPhotos')) {
      S.person = personKey(S.fp.id); closeFace(); closeFaces(); renderPeople(); renderGrid();
      $('.toolbar').scrollIntoView({ behavior: 'smooth' });
    }
  });
  $('#fp').addEventListener('keydown', (e) => { if (e.target.id === 'fpInput' && e.key === 'Enter') nameFromPanel(e.target.value.trim()); });
  $('#lb').addEventListener('click', (e) => { if (e.target.id === 'lb' || e.target.classList.contains('lb-inner')) closeLb(); });
  $('#bestOnly').onclick = () => { if (S.person || S.starOnly) return; S.bestOnly = !S.bestOnly; renderTags(); renderGrid(); };
  $('#starOnly').onclick = () => { S.starOnly = !S.starOnly; renderGrid(); };
  $('#filterTag').onclick = () => { S.person = null; renderPeople(); renderGrid(); };
  document.addEventListener('keydown', (e) => {
    if (!$('#pk').hidden) { if (e.key === 'Escape') closePicks(); return; }
    if (S.fp && !e.target.matches('input')) { // face panel: arrows step, 1-2 pick a suggestion, Esc closes
      if (e.key === 'Escape') closeFace();
      if (e.key === 'ArrowRight') stepFace(1);
      if (e.key === 'ArrowLeft') stepFace(-1);
      const sg = openSugg(S.byId[S.fp.id])[+e.key - 1];
      if (sg) nameFromPanel(rosterName(PLAYERS[sg.player]));
      return;
    }
    if (!$('#fv').hidden && S.idx < 0) { if (e.key === 'Escape' && !e.target.matches('input')) closeFaces(); return; }
    if (S.idx < 0 || S.fixing || e.target.matches('input')) return;
    if (e.key === 'Escape') closeLb();
    if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey && !e.altKey) toggleFaces();
    if (e.key === 'ArrowLeft') openLb(Math.max(0, S.idx - 1));
    if (e.key === 'ArrowRight') openLb(Math.min(S.list.length - 1, S.idx + 1));
    if (e.key.toLowerCase() === 's') toggleStar(S.list[S.idx].id);
  });

  boot().catch((e) => { console.error(e); $('#gate').innerHTML = `<h2>Something went wrong</h2><p>${esc(e.message || e)}</p>`; });
})();
