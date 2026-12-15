// JFF Photo Room: tagged, scored match photos for JFF designers and admins.
// Data comes from jff-photo-tagger/run.py (on the media Mac), which uploads results.json.gz and face
// pictures to the private Supabase bucket "photo-tagger". Shortlist, names and face fixes are shared
// tables (see jff-photo-tagger/supabase/photo-tagger.sql); access is limited by potw_is_media()
// to JFF admins and the designer list on /vote/admin.html.
//
// Demo mode (no Supabase): open with ?demo=http://localhost:3010 while jff-photo-tagger/serve.py runs.
(function () {
  const BUCKET = 'photo-tagger';
  const PAGE = 120, PEOPLE_SHOWN = 40, REFRESH_MS = 30000;
  // Preview sizes fetched from Drive. Full-resolution originals load only via "Download original".
  const GRID_PX = 480, VIEW_PX = 1280;
  const KEYS = [['overall', 'Overall'], ['clarity', 'Clarity'], ['action', 'Action'], ['framing', 'Framing'], ['moment', 'Moment'], ['look', 'Look']];
  const LABEL = Object.fromEntries(KEYS);
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const color = (v) => (v >= 70 ? 'var(--ok)' : v >= 40 ? 'var(--gold)' : 'var(--hard)');
  const driveImg = (id, w) => `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w${w}`;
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

  async function cachedBytes(key, get) {
    let cache = null;
    try { cache = await caches.open('pt-search'); const hit = await cache.match('/' + key); if (hit) return hit.arrayBuffer(); } catch {}
    const buf = await get();
    try {
      for (const k of await cache.keys()) await cache.delete(k); // only the current version is worth keeping
      await cache.put('/' + key, new Response(buf.slice(0)));
    } catch {}
    return buf;
  }

  // ─── BACKENDS ───────────────────────────────────────────
  function onlineBackend() {
    const cfg = window.JFF_CONFIG;
    const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, { auth: JFFAuth.options() });
    const ok = ({ data, error }) => { if (error) throw error; return data; };
    const faceCache = {};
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
      async signOut() { JFFAuth.signOutGoogle(); await sb.auth.signOut(); },
      async allowed() { return !!ok(await sb.rpc('potw_is_media')); },
      async results() { return gunzipJson(ok(await sb.storage.from(BUCKET).download('results.json.gz'))); },
      // search fingerprints: downloaded once per version, then kept by the browser
      async searchData(file) { return cachedBytes(file, async () => ok(await sb.storage.from(BUCKET).download(file)).arrayBuffer()); },
      async faceUrls(paths) {
        const need = [...new Set(paths)].filter((p) => p && !faceCache[p]);
        if (need.length) {
          const rows = ok(await sb.storage.from(BUCKET).createSignedUrls(need, 6 * 3600));
          rows.forEach((r) => { if (r.signedUrl) faceCache[r.path] = r.signedUrl; });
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
      async results() { const r = await fetch(base + '/data/results.json', { cache: 'no-store' }); if (!r.ok) throw new Error('Start jff-photo-tagger/serve.py first'); return r.json(); },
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
    data: null, byId: {}, num: {}, photoById: {}, faces: {}, star: {}, src: {},
    sort: 'overall', bestOnly: true, starOnly: false, person: null, path: [], q: null, tags: new Set(), allPeople: false,
    list: [], shown: 0, idx: -1, fixing: null, user: null,
  };

  // ─── ROSTER (vote/roster.js) ────────────────────────────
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
  // named, but the name isn't one roster player, or that player's team never played in this face's games
  const needsCheck = (p) => !!p.name && !isHidden(p) && (!linked(p) || ((p.teams || []).length > 0 && !p.teams.includes(linked(p).team)));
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
  // Week from folder names: "… WEEK 3 …" or "2. DAY 3" (a day is that week's match day); used by "week 3" in search.
  const WEEK_RE = /\b(?:week|day)\s*(\d+)/i;
  const clean = (s) => s.replace(/^\s*\d+\.\s*/, '').trim();
  const WEEKS = {};
  const weekOf = (f) => (WEEKS[f] ??= +((String(f).match(WEEK_RE) || [])[1] || 0));

  // ─── FOLDERS ────────────────────────────────────────────
  // Every photo sits in one tree: All photos › Events › <event> › <its Drive folders>, or
  // All photos › Other links › <link name> › … for a Drive link that isn't tied to an event.
  // results.json lists the Drive links run.py read as `sources` ([{ id, name, event, date, url }]) and each
  // photo names its `source`; `folder` is the path inside that link. Results from before sources existed
  // are one event: results.event, or "This season".
  const EVENTS = 'Events', OTHER = 'Other links', ROOT = 'All photos';
  function photoPath(p) {
    const src = S.src[p.source];
    const head = !src ? [EVENTS, S.data.event || 'This season']
      : src.event ? [EVENTS, src.event] : [OTHER, src.name || `Link ${p.source}`];
    return [...head, ...String(p.folder || '').split('/').map((x) => x.trim()).filter(Boolean)];
  }
  const inScope = (p) => S.path.every((seg, i) => p._path[i] === seg);
  // which teams played in a photo's game (run.py keys these "<source>:<folder>" once it writes sources)
  const gamesOf = (p) => S.data.games?.[p.source != null ? `${p.source}:${p.folder}` : p.folder] || [];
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
    $('#gate').innerHTML = '<h2>Loading photos…</h2>';
    try {
      const [data, names, fixes, star] = await Promise.all([api.results(), api.names(), api.fixes(), api.shortlist()]);
      S.data = data;
      prepare(names, fixes);
      setShortlist(star);
    } catch (e) {
      console.error(e);
      $('#gate').innerHTML = `<h2>Couldn't load photos</h2><p>${esc(e.message || e)}</p><p>If nothing has been uploaded yet, run <span class="mono">run.py</span> on the media Mac.</p>`;
      return;
    }
    $('#gate').hidden = true; $('#app').hidden = false;
    if (!api.demo) $('#sub').innerHTML = `Signed in as <b>${esc(S.user.email)}</b> <button class="btn" id="signOut">Sign out</button>`;
    $('#signOut')?.addEventListener('click', async () => { await api.signOut(); location.reload(); });
    renderAll();
    setInterval(refresh, REFRESH_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  }

  function prepare(names, fixes) {
    const d = S.data;
    S.byId = Object.fromEntries(d.people.map((p) => [p.id, p]));
    S.num = Object.fromEntries(d.people.map((p, n) => [p.id, n + 1]));
    names.forEach((r) => { if (S.byId[r.group_id]) S.byId[r.group_id].name = r.name; });
    S.src = Object.fromEntries((d.sources || []).map((x) => [x.id, x]));
    d.photos.forEach((p, i) => { p._i = i; p._path = photoPath(p); }); // _i: row in the search fingerprints
    S.photoById = Object.fromEntries(d.photos.map((p) => [p.id, p]));
    fixes.forEach((r) => {
      const p = S.photoById[r.photo_id], f = p?.faces[r.face_idx];
      if (!f || (r.group_id != null && !S.byId[r.group_id])) return;
      f.person = r.group_id; f.fixed = true; recomputePeople(p);
    });
  }

  function setShortlist(rows) { S.star = Object.fromEntries(rows.map((r) => [r.photo_id, r])); }

  async function refresh() {
    if (document.hidden || !S.data) return;
    try {
      setShortlist(await api.shortlist());
      $('#starOnly').textContent = `★ Shortlist (${Object.keys(S.star).length})`;
      document.querySelectorAll('.card').forEach((c) => {
        const on = !!S.star[c.dataset.id];
        c.classList.toggle('starred', on); c.querySelector('.star').setAttribute('aria-pressed', on);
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
  const TAG_LABEL = Object.fromEntries(TAGS.filter(Boolean));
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

  function parseQuery(text) {
    const words = text.toLowerCase().replace(/[^\p{L}\p{N}#\s-]/gu, ' ').split(/\s+/).filter(Boolean);
    const idx = nameIndex();
    const q = { text, weeks: [], tags: [], people: [], teams: [], nums: [], used: [], rest: [], untagged: [] };
    for (let i = 0; i < words.length;) {
      let n = Math.min(4, words.length - i), m;
      for (; n >= 1; n--) {
        const ph = words.slice(i, i + n).join(' ');
        if ((m = ph.match(/^(?:week|wk|day) (\d+)$/)) || (n === 1 && (m = ph.match(/^w(?:eek)?(\d+)$/)))) { q.weeks.push(+m[1]); q.used.push(`Week ${m[1]}`); }
        else if (n === 1 && (m = ph.match(/^#(\d{1,2})$/))) { q.nums.push(m[1]); q.used.push(`#${m[1]}`); }
        else if (TAG_WORDS[ph]) { q.tags.push(TAG_WORDS[ph]); q.used.push(TAG_LABEL[TAG_WORDS[ph]]); }
        else if (idx.people[ph]) { q.people.push([...idx.people[ph]]); q.used.push(ph.replace(/\b\w/g, (c) => c.toUpperCase())); }
        else if (idx.teams[ph]) { const t = [...idx.teams[ph]][0]; q.teams.push(t); q.used.push(teamName(t)); }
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
    if (q.weeks.length && !q.weeks.includes(weekOf(p.folder))) return false;
    if (q.tags.some((t) => !(p.tags || []).includes(t))) return false;
    for (const keys of q.people) if (!p.people.some((id) => keys.includes(personKey(id)))) return false;
    for (const t of q.teams) {
      if (!gamesOf(p).includes(t) && !p.people.some((id) => linked(S.byId[id])?.team === t)) return false;
    }
    for (const n of q.nums) if (!p.people.some((id) => linked(S.byId[id])?.number === n)) return false;
    return true;
  }

  const AI = {};
  const canAI = () => !!S.data.search?.file;
  async function aiEmbed(text) {
    if (!AI.model) {
      const T = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2');
      const id = S.data.search.model;
      [AI.tok, AI.model] = await Promise.all([T.AutoTokenizer.from_pretrained(id),
        T.CLIPTextModelWithProjection.from_pretrained(id, { dtype: 'q8' })]);
    }
    const { text_embeds: e } = await AI.model(AI.tok([text], { padding: true, truncation: true }));
    const v = Float32Array.from(e.data), n = Math.hypot(...v);
    return v.map((x) => x / n);
  }
  async function aiScores(text) {
    const [v, buf] = await Promise.all([aiEmbed(`a photo of ${text}`), AI.emb || api.searchData(S.data.search.file)]);
    AI.emb = buf;
    const E = new Int8Array(buf), d = S.data.search.dim, sc = S.data.search.scale, out = new Float32Array(E.length / d);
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
      if (S.q !== q) return; // a newer search started meanwhile
    }
    renderNote(); renderTags(); renderGrid();
  }

  function renderNote() {
    const q = S.q, el = $('#searchNote');
    if (!q) { el.innerHTML = ''; return; }
    const ai = !q.ai ? '' : !canAI() || q.failed
      ? `<span class="qt no" title="Not understood">${esc(q.ai)}</span>`
      : `<span class="qt ai" title="AI search">✦ ${esc(q.ai)}</span>`;
    const un = q.untagged.map((u) => `<span class="qt no" title="No faces named ${esc(u)} yet">${esc(u)}</span>`).join('');
    el.innerHTML = `<span>Showing</span>${q.used.map((u) => `<span class="qt">${esc(u)}</span>`).join('')}${un}${ai}` +
      (q.untagged.length ? `<span>${esc(q.untagged.join(', '))} ${q.untagged.length > 1 ? "aren't" : "isn't"} named on any face yet: name them under All faces.</span>` : '') +
      (q.loading ? `<span>${q.slow && !AI.model ? 'Loading AI search, first time on this device only (about 65 MB)…' : 'Searching…'}</span>` : '') +
      '<button type="button" id="clearSearch">Clear</button>';
    $('#clearSearch').onclick = () => { $('#q').value = ''; runSearch(''); };
  }

  // Shot-type chips (any number at once); counts are for the open folder
  function renderTags() {
    const n = {};
    S.data.photos.forEach((p) => { if (inScope(p) && (!S.bestOnly || p.best_in_burst)) (p.tags || []).forEach((t) => (n[t] = (n[t] || 0) + 1)); });
    $('#tags').innerHTML = TAGS.map((t) => !t ? '<span class="sep"></span>'
      : `<button class="chip" data-tag="${t[0]}" aria-pressed="${S.tags.has(t[0])}">${t[1]}<small>${n[t[0]] || 0}</small></button>`).join('');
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
      list = list.filter((p) => q.sim[p._i] >= best - AI_GAP).sort((a, b) => q.sim[b._i] - q.sim[a._i]).slice(0, AI_MAX);
      list.aiRanked = true;
    }
    return list;
  }

  // Bulk download: originals straight from Google Drive, one after another (separate files)
  const DL_MAX = 150;
  async function downloadAll() {
    const list = S.list, n = list.length, btn = $('#dlAll');
    if (!n || btn.dataset.busy) return;
    if (n > DL_MAX) { toast(`That's ${n} photos. Narrow it down to ${DL_MAX} or fewer first (shortlist, search or a folder).`, 'error'); return; }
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
  function renderAll() { S.path = pathFromHash(); renderHeader(); renderFolders(); renderSort(); renderTags(); renderPeople(); renderGrid(); }

  function renderHeader() {
    const d = S.data;
    const bursts = new Set(d.photos.map((p) => p.burst)).size;
    const named = new Set(d.people.filter((p) => p.name && !isHidden(p)).map((p) => p.name.toLowerCase())).size;
    $('#stats').innerHTML = [[d.photos.length, 'Photos'], [bursts, 'Moments'], [named, 'Named'], [Object.keys(S.star).length, 'Shortlisted']]
      .map(([n, l]) => `<div class="stat"><b>${n}</b><small>${l}</small></div>`).join('');
    $('#starOnly').textContent = `★ Shortlist (${Object.keys(S.star).length})`;
  }

  // Breadcrumb for the open folder, then its subfolders. Search, chips, faces and download all work
  // on whatever folder is open, at any depth.
  function eventDate(name) {
    const ds = (S.data.sources || []).filter((x) => x.event === name).map((x) => x.date || '').sort();
    return ds[ds.length - 1] || '';
  }
  function renderFolders() {
    const depth = S.path.length, kids = {};
    S.data.photos.forEach((p) => { if (inScope(p) && p._path.length > depth) kids[p._path[depth]] = (kids[p._path[depth]] || 0) + 1; });
    let names = Object.keys(kids);
    const num = (a, b) => a.localeCompare(b, undefined, { numeric: true });
    if (depth === 0) names.sort((a, b) => (a === EVENTS ? -1 : b === EVENTS ? 1 : num(a, b)));
    else if (depth === 1 && S.path[0] === EVENTS) names.sort((a, b) => eventDate(b).localeCompare(eventDate(a)) || num(b, a)); // newest event first
    else names.sort(num);
    const here = S.data.photos.filter(inScope).length;
    const crumbs = [ROOT, ...S.path].map((seg, i) => i === depth
      ? `<b aria-current="location">${esc(i ? clean(seg) : seg)} <small>${here}</small></b>`
      : `<button type="button" data-depth="${i}">${esc(i ? clean(seg) : seg)}</button>`).join('<span class="sep">›</span>');
    $('#folders').innerHTML = `<div class="crumbs">${crumbs}</div>` + (names.length
      ? `<div class="subfolders">${names.map((n) => `<button type="button" class="chip folder" data-name="${esc(n)}">📁 ${esc(clean(n))}<small>${kids[n]}</small></button>`).join('')}</div>`
      : '');
  }
  function openFolder(path) {
    S.path = path;
    const h = path.length ? '#/' + path.map(encodeURIComponent).join('/') : '';
    if (location.hash !== h) history.pushState(null, '', h || location.pathname + location.search); // Back goes up a folder
    renderFolders(); renderTags(); renderPeople(); renderGrid();
    if (S.q?.sim) renderNote();
  }
  function pathFromHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    if (!raw) return [];
    const path = raw.split('/').map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
    // keep the deepest part of the link that still exists
    while (path.length && !S.data.photos.some((p) => path.every((seg, i) => p._path[i] === seg))) path.pop();
    return path;
  }
  $('#folders').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.depth != null) openFolder(S.path.slice(0, +b.dataset.depth));
    else if (b.dataset.name != null) openFolder([...S.path, b.dataset.name]);
  };
  const followLink = () => { if (S.data) { S.path = pathFromHash(); renderFolders(); renderTags(); renderPeople(); renderGrid(); } };
  window.addEventListener('popstate', followLink);
  window.addEventListener('hashchange', followLink);

  function renderSort() {
    $('#sort').innerHTML = KEYS.map(([k, l]) => `<button data-k="${k}" aria-pressed="${k === S.sort}">${l}</button>`).join('');
    $('#sort').onclick = (e) => { const k = e.target.dataset.k; if (!k) return; S.sort = k; renderSort(); renderGrid(); };
  }

  async function renderPeople() {
    const el = $('#people');
    const counts = {};
    S.data.photos.forEach((p) => { if (inScope(p)) p.people.forEach((id) => (counts[id] = (counts[id] || 0) + 1)); });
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
      const pl = BY_NAME[p.name.toLowerCase()];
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

  // ─── ALL FACES ──────────────────────────────────────────
  const FV_PAGE = 150;
  const FV_FILTERS = [['sugg', 'Suggested'], ['unnamed', 'Unnamed'], ['named', 'Named'], ['check', '⚠ Check'], ['all', 'All'], ['hidden', 'Not players']];
  S.fv = { filter: 'sugg', q: '', list: [], shown: 0 };

  function faceText(p) { // everything a search can match
    const bits = [personLabel(p.id), `person ${S.num[p.id]}`, ...(p.teams || []).map(teamName)];
    const named = linked(p);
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
    const sg = openSugg(p)[0], pl = linked(p);
    const sub = isHidden(p) ? '' : p.name ? (needsCheck(p) ? '⚠ check' : '') + (pl ? ` #${pl.number} · ${teamName(pl.team)}` : '') :
      sg ? `${nick(PLAYERS[sg.player])} #${PLAYERS[sg.player].number}?` : (p.teams || []).map(teamName).join(' / ');
    return `<span class="count">${p.count}</span><img src="${esc(urls[p.face] || '')}" alt="" loading="lazy">
      <span class="nm ${p.name ? '' : 'anon'}">${esc(personLabel(p.id))}</span><span class="sub2 ${sg || needsCheck(p) ? 'gold' : ''}">${esc(sub)}</span>`;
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
    let list = S.data.photos.filter(inScope);
    if (S.starOnly) list = list.filter((p) => S.star[p.id]);
    if (S.person) list = list.filter((p) => p.people.some((id) => personKey(id) === S.person));
    else if (S.bestOnly && !S.starOnly) list = list.filter((p) => p.best_in_burst);
    list = applySearch(list);
    return list.aiRanked ? list : [...list].sort((a, b) => b.scores[S.sort] - a.scores[S.sort]);
  }

  function renderGrid() {
    S.list = filtered();
    const tag = $('#filterTag');
    if (S.person) {
      const g = S.data.people.find((p) => personKey(p.id) === S.person);
      tag.textContent = `${personLabel(g.id)} ✕`; tag.classList.add('show');
    } else tag.classList.remove('show');
    $('#bestOnly').setAttribute('aria-pressed', S.bestOnly);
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

  function cardHtml(p, i) {
    const s = p.scores, on = !!S.star[p.id];
    const names = [...new Map(p.people.filter((id) => !isHidden(S.byId[id])).map((id) => [personKey(id), id])).values()];
    return `<div class="card ${on ? 'starred' : ''}" data-id="${esc(p.id)}">
      <button class="open" data-i="${i}" aria-label="${esc(p.name)}, ${LABEL[S.sort]} ${s[S.sort]}">
        <div class="thumb">
          <img src="${driveImg(p.id, GRID_PX)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">
          <span class="pill rank">#${i + 1}</span>
          ${p.burst_size > 1 && !S.person ? `<span class="pill burst">${p.burst_size} frames</span>` : ''}
          <span class="badge" style="color:${color(s[S.sort])}">${s[S.sort]}<small>${LABEL[S.sort]}</small></span>
        </div>
        <div class="meta">
          <div class="bars">${KEYS.slice(1).map(([k, l]) => `<span class="bar" title="${l} ${s[k]}">${l}<i><b style="--v:${s[k] / 100};--c:${color(s[k])}"></b></i></span>`).join('')}</div>
          <div class="tags">${names.map((id) => `<span class="tag ${S.byId[id]?.name ? '' : 'anon'}">${esc(personLabel(id))}</span>`).join('')}</div>
        </div>
      </button>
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
    $('#lb').classList.add('open'); document.body.style.overflow = 'hidden';
    $('#lbClose').focus();
  }

  function renderSide(p) {
    const s = p.scores, st = S.star[p.id];
    $('#side').innerHTML = `
      <h2 style="color:${color(s.overall)}">${s.overall}<small>overall</small></h2>
      <div class="rows">${KEYS.slice(1).map(([k, l]) => `<div class="row"><span class="k">${l}</span><i><b style="--v:${s[k] / 100};--c:${color(s[k])}"></b></i><span class="v">${s[k]}</span></div>`).join('')}</div>
      <div class="file mono">${esc(p._path.map(clean).join(' › '))} › ${esc(p.name)}${p.burst_size > 1 ? ` · burst of ${p.burst_size}${p.best_in_burst ? ' (best)' : ''}` : ''}</div>
      <div class="actions">
        <button class="btn gold" id="lbStar" aria-pressed="${!!st}">${st ? '★ Shortlisted' : '☆ Add to shortlist'}</button>
        <a class="btn primary" href="${driveDownload(p.id)}" rel="noopener">Download original</a>
        <a class="btn" href="${esc(p.drive_url)}" target="_blank" rel="noopener">Open in Drive</a>
      </div>
      ${st ? `<div class="by">Shortlisted by ${esc(st.added_by)}</div>` : ''}
      <div class="actions"><button class="btn" id="prev">← Prev</button><button class="btn" id="next">Next →</button></div>
      <div class="legend">Tap a face box to fix who it is. <b>Clarity</b> sharpness of the main player · <b>Action</b> live play ·
        <b>Framing</b> player size, placement, cut-offs · <b>Moment</b> emotion and celebration · <b>Look</b> overall appeal.
        Clarity, action, moment and look are ranked within each game (100 = best in that game).</div>`;
    $('#lbStar').onclick = () => toggleStar(p.id);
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
    const g = f.person != null ? S.byId[f.person] : null;
    const sugg = (g?.sugg || []).map((x) => PLAYERS[x.player]).filter(Boolean);
    const teams = gamesOf(p).length ? gamesOf(p) : g?.teams || [];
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
    return named.sort((a, b) => b.count - a.count)[0]?.id;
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
    const open = e.target.closest('.open'); if (open) openLb(+open.dataset.i);
  });
  $('#stage').addEventListener('click', (e) => { const b = e.target.closest('.box'); if (b) openFix(b); });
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
    if (e.key === 'ArrowLeft') openLb(Math.max(0, S.idx - 1));
    if (e.key === 'ArrowRight') openLb(Math.min(S.list.length - 1, S.idx + 1));
    if (e.key.toLowerCase() === 's') toggleStar(S.list[S.idx].id);
  });

  boot().catch((e) => { console.error(e); $('#gate').innerHTML = `<h2>Something went wrong</h2><p>${esc(e.message || e)}</p>`; });
})();
