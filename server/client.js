/* جایگزین Firebase برای وقتی که بازی از سرور خودمان باز می‌شود: همان توابعی که بازی صدا می‌زند */
(() => {
  const TOKEN = 'darkoToken';
  const saved = () => { try { return localStorage.getItem(TOKEN); } catch (e) { return memory; } };
  const keep = t => { memory = t; try { t ? localStorage.setItem(TOKEN, t) : localStorage.removeItem(TOKEN); } catch (e) {} };
  let memory = null, user = null, stream = null, sid = null, ready = null;
  const listeners = [], watchers = new Map();      // path → Set(fn)

  async function call(url, data) {
    let r;
    try { r = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)}); }
    catch (e) { throw Object.assign(Error('اتصال به سرور برقرار نشد'), {code:'auth/network-request-failed'}); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(Error(j.error || 'خطای سرور'), {code:j.error});
    return j;
  }
  const db = (op, path, more) => call('api/db', {token:saved(), sid, op, path, ...more});
  const fire = (path, value) => (watchers.get(path) || []).forEach(f => f.handle(value));

  function open() {
    if (ready) return ready;
    ready = new Promise(done => {
      stream = new EventSource('api/stream');
      stream.onmessage = e => {
        const m = JSON.parse(e.data);
        if (!m.sid) return fire(m.path, m.value);
        sid = m.sid; done();
        fire('.info/serverTimeOffset', m.now - Date.now());
        fire('.info/connected', true);
        for (const p of watchers.keys()) if (!p.startsWith('.info') && user) db('on', p).catch(() => {});
      };
      stream.onerror = () => fire('.info/connected', false);
    });
    return ready;
  }
  const snap = v => ({val:() => v === undefined ? null : v, exists:() => v !== null && v !== undefined});

  function ref(path) {
    path = path.split('/').filter(Boolean).join('/');
    const q = {
      child:c => ref(path + '/' + c),
      orderByChild:() => q, limitToLast:() => q,
      get:async () => snap((await db('get', path)).value),
      set:v => db('set', path, {value:v}),
      remove:() => db('set', path, {value:null}),
      update:v => db('update', path, {value:v}),
      push:v => ref(path + '/m' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)).set(v),
      async transaction(fn, done) {
        try {
          let cur = (await db('get', path)).value;
          for (let i = 0; i < 25; i++) {
            const next = fn(cur === null ? null : JSON.parse(JSON.stringify(cur)));
            if (next === undefined) { done && done(null, false, snap(cur)); return {committed:false, snapshot:snap(cur)}; }
            const r = await db('cas', path, {expect:cur, value:next});
            if (r.ok) { done && done(null, true, snap(next)); return {committed:true, snapshot:snap(next)}; }
            cur = r.value;
          }
          throw Error('تداخل در ذخیره؛ دوباره امتحان کن');
        } catch (e) { done && done(e, false, null); throw e; }
      },
      on(event, fn) {
        const seen = new Set();
        const handle = v => {
          if (event !== 'child_added') return fn(snap(v));
          for (const k in v || {}) if (!seen.has(k)) { seen.add(k); fn({key:k, val:() => v[k]}); }
        };
        if (!watchers.has(path)) watchers.set(path, new Set());
        watchers.get(path).add({fn, handle});
        open().then(() => {
          if (path === '.info/connected') return handle(true);
          if (path === '.info/serverTimeOffset') return;
          db('on', path).catch(e => console.warn(path, e.message));
        });
        return fn;
      },
      off(event, fn) {
        const set = watchers.get(path);
        if (!set) return;
        for (const w of set) if (!fn || w.fn === fn) set.delete(w);
        if (!set.size) { watchers.delete(path); if (!path.startsWith('.info') && sid) db('off', path).catch(() => {}); }
      },
      onDisconnect:() => ({
        set:v => open().then(() => db('bye', path, {value:v})),
        remove:() => open().then(() => db('bye', path, {value:null})),
        cancel:() => open().then(() => db('nobye', path)),
      }),
    };
    return q;
  }

  const change = u => { user = u; listeners.forEach(f => f(u)); };
  const enter = async (kind, email, password) => {
    const r = await call('api/auth/' + kind, {email, password});
    keep(r.token); await open(); change({uid:r.uid, email:r.email});
  };
  const auth = {
    get currentUser() { return user; },
    createUserWithEmailAndPassword:(e, p) => enter('signup', e, p),
    signInWithEmailAndPassword:(e, p) => enter('signin', e, p),
    async signOut() {
      await call('api/auth/signout', {token:saved()}).catch(() => {});
      keep(null); watchers.clear(); stream && stream.close(); stream = sid = ready = null;   // onDisconnect ها اجرا می‌شوند
      change(null);
    },
    onAuthStateChanged(fn) {
      listeners.push(fn);
      (async () => {
        if (saved() && !user) user = (await call('api/auth/me', {token:saved()}).catch(() => ({}))).user || null;
        if (user) await open();
        fn(user);
      })();
    },
  };
  window.firebase = {apps:[], initializeApp() { this.apps.push(1); }, auth:() => auth, database:() => ({ref})};
  window.DARKO_SELF_HOSTED = true;
})();
