const crypto = require("crypto");
const { GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH = "main", APP_PIN } = process.env;
const H = { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "farm-app" };
const COLS = ["sheds", "mortality", "dispatch", "stock", "closing", "feed", "leave", "maint", "veh", "sales", "prices", "cap", "bills", "vacc", "bset", "feedf", "earn", "rates"];
const res = (code, obj) => ({ statusCode: code, headers: { "Content-Type": "application/json" }, body: JSON.stringify(obj) });
const fail = (code, msg) => { throw { code, msg }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- generic JSON file in the data repo (with sha for safe writes) ---- */
const urlOf = (file) => `https://api.github.com/repos/${GITHUB_REPO}/contents/${file}`;
async function readFile(file, empty) {
  const r = await fetch(`${urlOf(file)}?ref=${GITHUB_BRANCH}`, { headers: H });
  if (r.status === 404) return { data: empty(), sha: undefined };
  if (!r.ok) throw new Error("GitHub read " + r.status);
  const j = await r.json();
  let text;
  if (j.content && j.encoding === "base64") text = Buffer.from(j.content, "base64").toString("utf8");
  else { /* files over 1 MB come back without content: read the blob instead */
    const b = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/git/blobs/${j.sha}`, { headers: H });
    if (!b.ok) throw new Error("GitHub read blob " + b.status);
    const bj = await b.json();
    text = Buffer.from(bj.content, "base64").toString("utf8");
  }
  return { data: JSON.parse(text), sha: j.sha };
}
const writeFile = (file, data, sha, message) =>
  fetch(urlOf(file), {
    method: "PUT", headers: H,
    body: JSON.stringify({ message, branch: GITHUB_BRANCH, sha, content: Buffer.from(JSON.stringify(data, null, 1)).toString("base64") }),
  });
async function change(file, empty, mutate, message) {
  for (let i = 0; i < 3; i++) {
    const { data, sha } = await readFile(file, empty);
    const m = mutate(data);
    if (m === false) return data; /* nothing to change */
    const r = await writeFile(file, data, sha, m || message);
    if (r.ok) return data;
    if (r.status !== 409 && r.status !== 422) throw new Error("GitHub write " + r.status + (r.status === 404 ? " - repo, branch or token access is wrong: check GITHUB_REPO (owner/name), GITHUB_BRANCH, and that the token has Contents: Read and write on that repo" : r.status === 403 || r.status === 401 ? " - token is invalid, expired or read-only" : ""));
  }
  fail(503, "busy, try again");
}

/* ---- farm data ----
   data/settings.json            sheds, prices, cap, vacc, bset, feedf, earn (small, rarely change)
   data/<collection>/YYYY-MM.json one file per kind of daily record per month: mortality, dispatch, stock, closing, feed, leave, maint, veh, sales, bills
   data/layout.json              {v:2, idx:{collection:[months]}} marks the per-collection layout and lists which month files exist
   data/months/, data/summary/   the previous monthly layout: kept untouched as a backup after the upgrade, no longer read or written
   data/sig/<bill>.png           driver / customer signature of a bill
   data/farm.json                the old single file: kept untouched as a backup after the upgrade */
const SETC = ["sheds", "prices", "cap", "vacc", "bset", "feedf", "earn"];
const MCOLS = COLS.filter((c) => !SETC.includes(c));
const SETTINGS = "data/settings.json", MDIR = "data/months", LEGACY = "data/farm.json";
const monthFile = (m) => `${MDIR}/${m}.json`;
const summaryFile = (m) => `data/summary/${m}.json`;
const isMonth = (m) => /^\d{4}-\d{2}$/.test(m);
const dateMonth = (s) => { const m = /^(\d{4}-\d{2})-\d{2}/.exec(String(s || "")); return m ? m[1] : null; };
const monthOfRec = (key, v) => dateMonth(v && v.date) || dateMonth(key);
const safeId = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60);
const LAYOUT = "data/layout.json";
const colFile = (c, m) => `data/${c}/${m}.json`;
let layoutYes = false, monthlyYes = false;
/* 2 = one file per collection per month, 1 = one file per month, 0 = the old single farm.json */
async function layoutVer() {
  if (layoutYes) return 2;
  const l = await fetch(`${urlOf(LAYOUT)}?ref=${GITHUB_BRANCH}`, { headers: H });
  if (l.ok) { layoutYes = true; return 2; }
  if (l.status !== 404) throw new Error("GitHub read " + l.status);
  if (monthlyYes) return 1;
  const r = await fetch(`${urlOf(SETTINGS)}?ref=${GITHUB_BRANCH}`, { headers: H });
  if (r.status === 404) return 0;
  if (!r.ok) throw new Error("GitHub read " + r.status);
  monthlyYes = true;
  return 1;
}
const migrated = async () => (await layoutVer()) >= 1;
async function readIdx() {
  const { data } = await readFile(LAYOUT, () => ({ v: 2, idx: {} }));
  data.idx = data.idx || {};
  return data;
}
const idxMonths = (idx) => [...new Set(Object.values(idx).flat())].sort().reverse();
async function listMonths() {
  const r = await fetch(`${urlOf(MDIR)}?ref=${GITHUB_BRANCH}`, { headers: H });
  if (r.status === 404) return [];
  if (!r.ok) throw new Error("GitHub list " + r.status);
  const j = await r.json();
  return (Array.isArray(j) ? j : []).map((x) => /^(\d{4}-\d{2})\.json$/.exec(x.name)).filter(Boolean).map((m) => m[1]).sort().reverse();
}
const latest3 = () => { const o = [], n = new Date(); for (let i = 0; i < 3; i++) { const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - i, 1)); o.push(d.toISOString().slice(0, 7)); } return o; };
/* want: undefined = latest 3 calendar months, "all", or a list of months */

/* Billing addresses (bank/PAN details): only the admin receives them. Everyone else gets just the location link. */
const canSeeAddr = (me) => me.role === "admin";
function hideAddr(farm, me) {
  const bset = Object.assign({}, farm.bset || {});
  const a = Object.assign({}, bset.billaddr || {});
  if (!canSeeAddr(me)) ((bset.farm && bset.farm.firms) || [{ id: "farm" }]).forEach((x) => { delete a[x.id]; });
  bset.billaddr = a;
  return Object.assign({}, farm, { bset });
}
/* want: undefined = latest 3 months, "all", or a list of months. cols: list of collections to read (undefined = all) */
async function readFarm(want, cols) {
  const ver = await layoutVer();
  if (ver === 2) {
    const out = {};
    COLS.forEach((c) => (out[c] = {}));
    const [{ data: set }, lay] = await Promise.all([readFile(SETTINGS, () => ({})), readIdx()]);
    SETC.forEach((c) => (out[c] = set[c] || {}));
    const all = idxMonths(lay.idx);
    const asked = want === "all" ? all : Array.isArray(want) ? want.filter(isMonth) : latest3();
    const use = (cols || MCOLS).filter((c) => MCOLS.includes(c));
    const jobs = [];
    use.forEach((c) => asked.filter((m) => (lay.idx[c] || []).includes(m)).forEach((m) => jobs.push({ c, m })));
    for (let i = 0; i < jobs.length; i += 8) {
      const part = jobs.slice(i, i + 8);
      const got = await Promise.all(part.map((j) => readFile(colFile(j.c, j.m), () => ({}))));
      got.forEach(({ data }, k) => Object.assign(out[part[k].c], data));
    }
    out._months = all; out._loaded = asked; out._cols = use; out._layout = 2;
    return out;
  }
  if (!(await migrated())) {
    const { data } = await readFile(LEGACY, () => ({}));
    COLS.forEach((c) => (data[c] = data[c] || {}));
    data._legacy = true;
    return data;
  }
  const out = {};
  COLS.forEach((c) => (out[c] = {}));
  const { data: set } = await readFile(SETTINGS, () => ({}));
  SETC.forEach((c) => (out[c] = set[c] || {}));
  const all = await listMonths();
  const asked = want === "all" ? all : Array.isArray(want) ? want.filter(isMonth) : latest3();
  const have = asked.filter((m) => all.includes(m));
  const files = await Promise.all(have.map((m) => readFile(monthFile(m), () => ({}))));
  files.forEach(({ data }) => MCOLS.forEach((c) => Object.assign(out[c], data[c] || {})));
  out._months = all; out._loaded = asked;
  return out;
}
function apply(data, b, by) {
  if (b.action === "clearShed") {
    const sh = data.sheds[b.shed];
    if (sh && sh.batchNumber === b.batch) delete data.sheds[b.shed];
    for (const [k, v] of Object.entries(data.mortality)) if (v.shed === b.shed && v.batch === b.batch) delete data.mortality[k];
    return `clear ${b.shed} batch ${b.batch}`;
  }
  if (!COLS.includes(b.col)) fail(400, "bad collection");
  if (b.action === "del") { delete data[b.col][b.key]; return `delete ${b.col} ${b.key}`; }
  if (b.action !== "set") fail(400, "bad action");
  const v = b.value;
  data[b.col][b.key] = v && typeof v === "object" ? { ...v, _by: by, _at: typeof v._at === "string" && v._at.length < 40 ? v._at : new Date().toISOString() } : v;
  return `save ${b.col} ${b.key}`;
}

/* ---- users (data/users.json) and sign-in tokens ---- */
const USERS = "data/users.json";
const emptyUsers = () => ({ users: {} });
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString("hex");
const secret = () => crypto.createHash("sha256").update(`farm|${GITHUB_TOKEN}`).digest();
const sign = (s) => crypto.createHmac("sha256", secret()).update(s).digest("base64url");
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function makeToken(name, role, ver) {
  const p = Buffer.from(JSON.stringify({ n: name, r: role, v: ver })).toString("base64url");
  return p + "." + sign(p);
}
let cache = { at: 0, file: null };
async function getFile() {
  if (cache.file && Date.now() - cache.at < 15000) return cache.file;
  const { data } = await readFile(USERS, emptyUsers);
  data.users = data.users || {};
  cache = { at: Date.now(), file: data };
  return data;
}
const getUsers = async () => (await getFile()).users;
async function whoIs(event) {
  const t = event.headers["x-token"] || "";
  const [p, sig] = t.split(".");
  if (!p || !sig || !same(sig, sign(p))) return null;
  let c; try { c = JSON.parse(Buffer.from(p, "base64url").toString("utf8")); } catch (e) { return null; }
  if (c.r === "admin") {
    const a = (await getFile()).admin;
    return a && a.hash.slice(0, 8) === c.v ? { name: "admin", role: "admin" } : null;
  }
  const u = (await getUsers())[String(c.n).toLowerCase()];
  if (!u || u.hash.slice(0, 8) !== c.v) return null;
  return { name: u.name, role: "user", canPrice: !!u.canPrice, sup: !!u.sup };
}
const okName = (n) => typeof n === "string" && /^[A-Za-z0-9 ._-]{2,20}$/.test(n.trim()) && n.trim().toLowerCase() !== "admin";
const okPin = (p) => typeof p === "string" && p.length >= 4 && p.length <= 40;

const okAdminPass = (p) => typeof p === "string" && p.length >= 4 && p.length <= 40;
async function login(b) {
  const name = String(b.name || "").trim(), pin = String(b.pin || "");
  if (name.toLowerCase() === "admin") {
    const { data } = await readFile(USERS, emptyUsers);
    const a = data.admin;
    if (a && same(hashPin(pin, a.salt), a.hash)) return res(200, { token: makeToken("admin", "admin", a.hash.slice(0, 8)), name: "admin", role: "admin" });
  } else {
    const { data } = await readFile(USERS, emptyUsers);
    const u = (data.users || {})[name.toLowerCase()];
    if (u && same(hashPin(pin, u.salt), u.hash)) return res(200, { token: makeToken(u.name, "user", u.hash.slice(0, 8)), name: u.name, role: "user", canPrice: !!u.canPrice, sup: !!u.sup });
  }
  await sleep(1000);
  return res(401, { error: "Wrong name or PIN" });
}

async function status() {
  const { data } = await readFile(USERS, emptyUsers);
  return res(200, { setup: !data.admin, needsCode: !!APP_PIN });
}
async function setupAdmin(b) {
  if (!okAdminPass(b.pin)) fail(400, "Admin password: 4 to 40 characters");
  if (APP_PIN && !same(String(b.code || ""), APP_PIN)) { await sleep(1000); fail(401, "Wrong setup code"); }
  let hash = "";
  await change(USERS, emptyUsers, (d) => {
    if (d.admin) fail(403, "Admin is already set up");
    const salt = crypto.randomBytes(8).toString("hex");
    hash = hashPin(b.pin, salt);
    d.admin = { salt, hash };
    d.users = d.users || {};
    return "setup admin";
  });
  cache = { at: 0, file: null };
  return res(200, { token: makeToken("admin", "admin", hash.slice(0, 8)), name: "admin", role: "admin" });
}

/* ---- signatures, summaries, one-commit upgrade, month writes ---- */
async function putB64(path, b64, message) {
  for (let i = 0; i < 3; i++) {
    const g = await fetch(`${urlOf(path)}?ref=${GITHUB_BRANCH}`, { headers: H });
    let sha;
    if (g.ok) sha = (await g.json()).sha; else if (g.status !== 404) throw new Error("GitHub read " + g.status);
    const r = await fetch(urlOf(path), { method: "PUT", headers: H, body: JSON.stringify({ message, branch: GITHUB_BRANCH, sha, content: b64 }) });
    if (r.ok) return;
    if (r.status !== 409 && r.status !== 422) throw new Error("GitHub write " + r.status + (r.status === 404 ? " - repo, branch or token access is wrong: check GITHUB_REPO (owner/name), GITHUB_BRANCH, and that the token has Contents: Read and write on that repo" : r.status === 403 || r.status === 401 ? " - token is invalid, expired or read-only" : ""));
  }
  fail(503, "busy, try again");
}
const sigMatch = (u) => /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(u || ""));
async function putSig(id, dataUrl, by) {
  const m = sigMatch(dataUrl);
  if (!m) return null;
  const ext = m[1] === "jpeg" ? "jpg" : "png";
  await putB64(`data/sig/${safeId(id)}.${ext}`, m[2], `signature bill ${id} [by ${by}]`);
  return ext;
}
async function getSig(id) {
  for (const ext of ["png", "jpg"]) {
    const r = await fetch(`${urlOf(`data/sig/${safeId(id)}.${ext}`)}?ref=${GITHUB_BRANCH}`, { headers: H });
    if (r.status === 404) continue;
    if (!r.ok) throw new Error("GitHub read " + r.status);
    const j = await r.json();
    return `data:image/${ext === "jpg" ? "jpeg" : "png"};base64,${String(j.content || "").replace(/\s/g, "")}`;
  }
  return null;
}
function buildSummary(d, m) {
  const days = {}, day = (x) => (days[x] = days[x] || { eggTrays: 0, dispatchTrays: 0, deaths: 0, feedTons: 0, vehInKg: 0, vehOutKg: 0, bills: 0, sales: 0 });
  const inM = (c) => Object.values(d[c] || {}).filter((r) => r && typeof r.date === "string" && r.date.startsWith(m));
  inM("stock").forEach((r) => (day(r.date).eggTrays += Number(r.ne || 0)));
  inM("dispatch").forEach((r) => (day(r.date).dispatchTrays += Number(r.good || 0)));
  inM("mortality").forEach((r) => (day(r.date).deaths += Number(r.mortality || 0)));
  inM("feed").forEach((r) => (day(r.date).feedTons += (r.rows || []).reduce((a, x) => a + Number(x.tons || 0), 0)));
  inM("veh").forEach((r) => (day(r.date)[r.dir === "out" ? "vehOutKg" : "vehInKg"] += Number(r.weight || 0)));
  inM("bills").forEach((r) => (day(r.date).bills += 1));
  inM("sales").forEach((r) => (day(r.date).sales += 1));
  const total = { eggTrays: 0, dispatchTrays: 0, deaths: 0, feedTons: 0, vehInKg: 0, vehOutKg: 0, bills: 0, sales: 0 };
  Object.values(days).forEach((x) => Object.keys(total).forEach((k) => (total[k] += x[k])));
  return { month: m, updated: new Date().toISOString(), total, days };
}
async function writeSummary(m, d) {
  try { await change(summaryFile(m), () => ({}), (s) => { Object.keys(s).forEach((k) => delete s[k]); Object.assign(s, buildSummary(d, m)); return `summary ${m}`; }); } catch (e) { /* the summary can always be rebuilt from the month file */ }
}
/* many files in ONE commit (git data API) */
async function ghj(path, method, body) {
  const r = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/${path}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`GitHub ${path.split("/")[0]} ${r.status}`);
  return r.json();
}
async function commitFiles(files, message) {
  const ref = await ghj(`git/ref/heads/${GITHUB_BRANCH}`);
  const head = await ghj(`git/commits/${ref.object.sha}`);
  const paths = Object.keys(files), tree = [];
  for (let i = 0; i < paths.length; i += 6) {
    await Promise.all(paths.slice(i, i + 6).map(async (p) => {
      const b = await ghj("git/blobs", "POST", { content: files[p].b64 || Buffer.from(files[p].text, "utf8").toString("base64"), encoding: "base64" });
      tree.push({ path: p, mode: "100644", type: "blob", sha: b.sha });
    }));
  }
  const nt = await ghj("git/trees", "POST", { base_tree: head.tree.sha, tree });
  const nc = await ghj("git/commits", "POST", { message, tree: nt.sha, parents: [ref.object.sha] });
  await ghj(`git/refs/heads/${GITHUB_BRANCH}`, "PATCH", { sha: nc.sha });
}
async function migrate(by) {
  const ver = await layoutVer();
  if (ver === 2) return { ok: true, already: true };
  const files = {}, cm = {}, set = {};
  let sigs = 0, records = 0;
  const put = (c, mo, k, v) => { ((cm[c] = cm[c] || {})[mo] = cm[c][mo] || {})[k] = v; records++; };
  if (ver === 1) { /* from one file per month: split each month file by collection */
    const { data: st } = await readFile(SETTINGS, () => ({}));
    SETC.forEach((c) => (set[c] = st[c] || {}));
    for (const m of await listMonths()) {
      const { data } = await readFile(monthFile(m), () => ({}));
      MCOLS.forEach((c) => Object.entries(data[c] || {}).forEach(([k, v]) => put(c, m, k, v)));
    }
  } else { /* from the oldest single farm.json */
    const { data } = await readFile(LEGACY, () => ({}));
    COLS.forEach((c) => (data[c] = data[c] || {}));
    SETC.forEach((c) => (set[c] = data[c]));
    for (const c of MCOLS) {
      for (const [k, v0] of Object.entries(data[c])) {
        let v = v0;
        if (c === "bills" && v && typeof v === "object") {
          v = { ...v }; delete v.sf;
          const m = sigMatch(v.sc);
          if (m) { const ext = m[1] === "jpeg" ? "jpg" : "png"; files[`data/sig/${safeId(k)}.${ext}`] = { b64: m[2] }; v.hasSig = ext; sigs++; }
          delete v.sc;
        }
        put(c, monthOfRec(k, v) || "0000-00", k, v);
      }
    }
    files[SETTINGS] = { text: JSON.stringify(set, null, 1) };
  }
  const idx = {};
  for (const c of Object.keys(cm)) {
    idx[c] = Object.keys(cm[c]).sort().reverse();
    for (const mo of idx[c]) files[colFile(c, mo)] = { text: JSON.stringify(cm[c][mo], null, 1) };
  }
  files[LAYOUT] = { text: JSON.stringify({ v: 2, idx }, null, 1) }; /* same commit: this is the "upgraded" marker */
  await commitFiles(files, `upgrade storage to one file per collection [by ${by}]`);
  layoutYes = true;
  return { ok: true, months: idxMonths(idx).length, records, signatures: sigs, collections: Object.keys(idx).length };
}
async function findMonth2(col, key, idx) {
  for (const m of idx[col] || []) {
    const { data } = await readFile(colFile(col, m), () => ({}));
    if (data[key] !== undefined) return m;
  }
  return null;
}
async function indexMonth(col, m) {
  await change(LAYOUT, () => ({ v: 2, idx: {} }), (d) => {
    d.idx = d.idx || {}; const a = d.idx[col] = d.idx[col] || [];
    if (a.includes(m)) return false;
    a.push(m); a.sort().reverse();
    return `index ${col} ${m}`;
  });
}
async function writeOp2(b, me) {
  const by = me.name;
  if (b.action === "clearShed") {
    await change(SETTINGS, () => ({}), (d) => { d.sheds = d.sheds || {}; const sh = d.sheds[b.shed]; if (sh && sh.batchNumber === b.batch) delete d.sheds[b.shed]; return `clear ${b.shed} batch ${b.batch} [by ${by}]`; });
    const lay = await readIdx();
    for (const m of lay.idx.mortality || []) {
      await change(colFile("mortality", m), () => ({}), (x) => { let hit = false; for (const [k, v] of Object.entries(x)) if (v && v.shed === b.shed && v.batch === b.batch) { delete x[k]; hit = true; } return hit ? `clear ${b.shed} batch ${b.batch} [by ${by}]` : false; });
    }
    return;
  }
  if (!COLS.includes(b.col)) fail(400, "bad collection");
  if (b.action !== "set" && b.action !== "del") fail(400, "bad action");
  if (SETC.includes(b.col)) {
    await change(SETTINGS, () => ({}), (d) => { d[b.col] = d[b.col] || {}; return apply(d, b, by) + ` [by ${by}]`; });
    return;
  }
  let v = b.value;
  if (b.col === "bills" && b.action === "set" && v && typeof v === "object") {
    v = { ...v }; delete v.sf;
    if (typeof v.sc === "string" && v.sc) { const ext = await putSig(b.key, v.sc, by); if (ext) v.hasSig = ext; delete v.sc; }
    else if ("sc" in v) { delete v.sc; delete v.hasSig; }
  }
  const lay = await readIdx();
  let month = b.action === "set" ? monthOfRec(b.key, v) : dateMonth(b.date) || dateMonth(b.key);
  if (!month && b.action === "del") month = await findMonth2(b.col, b.key, lay.idx);
  if (!month) { if (b.action === "del") return; fail(400, "This record needs a date"); }
  if (b.action === "set" && isMonth(dateMonth(b.od) || "") && dateMonth(b.od) !== month) { /* date was edited: remove from the old month */
    const om = dateMonth(b.od);
    if ((lay.idx[b.col] || []).includes(om)) await change(colFile(b.col, om), () => ({}), (d) => { if (d[b.key] === undefined) return false; delete d[b.key]; return `move ${b.col} ${b.key} out of ${om} [by ${by}]`; });
  }
  if (b.action === "set" && !(lay.idx[b.col] || []).includes(month)) await indexMonth(b.col, month);
  await change(colFile(b.col, month), () => ({}), (d) => {
    guard(b, me, d[b.key]);
    if (b.action === "del" && d[b.key] === undefined) return false;
    const w = { [b.col]: d };
    return apply(w, { ...b, value: v }, by) + ` [by ${by}]`;
  });
}
async function findMonth(col, key) {
  for (const m of await listMonths()) {
    const { data } = await readFile(monthFile(m), () => ({}));
    if (data[col] && data[col][key] !== undefined) return m;
  }
  return null;
}
function guard(b, me, existing) {
  if (me.role === "admin") return;
  if (b.col === "sales" && me.sup && b.action === "set" && String(b.key).endsWith("|acct") && (!existing || existing.acct)) { /* the supervisor keeps the daily account */ }
  else if (b.col === "sales" && (b.action === "del" || existing)) fail(403, "Only the admin can change a saved sale");
  if (b.col === "bills" && (b.action === "del" || (existing && !existing.pend))) fail(403, "Only the admin can change a saved bill");
}
/* egg sale books: a non-admin can add a sale only to a book the admin let them open (bset.books = {list:[{id,n,u:[names]|null}]}) */
async function bookGuard(b, me) {
  if (b.col !== "sales" || b.action !== "set" || me.role === "admin") return;
  const v = b.value || {};
  if (v.acct) return; /* the supervisor account has its own rule in guard() */
  const bk = String(v.book || "b1");
  const { data: st } = await readFile(SETTINGS, () => ({}));
  const list = st && st.bset && st.bset.books && Array.isArray(st.bset.books.list) && st.bset.books.list.length ? st.bset.books.list : [{ id: "b1", u: null }];
  const book = list.find((x) => x && x.id === bk);
  if (!book) fail(403, "That egg sale book does not exist");
  if (!book.u) return;
  const me2 = String(me.name || "").trim().toLowerCase();
  if (!book.u.some((n) => String(n).trim().toLowerCase() === me2)) fail(403, "You are not allowed to add sales to " + (book.n || "this egg sale"));
}
async function writeOp(b, me) {
  await bookGuard(b, me);
  if ((await layoutVer()) === 2) return writeOp2(b, me);
  const by = me.name;
  if (b.action === "clearShed") {
    await change(SETTINGS, () => ({}), (d) => { d.sheds = d.sheds || {}; const sh = d.sheds[b.shed]; if (sh && sh.batchNumber === b.batch) delete d.sheds[b.shed]; return `clear ${b.shed} batch ${b.batch} [by ${by}]`; });
    for (const m of await listMonths()) {
      let hit = false;
      const d = await change(monthFile(m), () => ({}), (x) => { for (const [k, v] of Object.entries(x.mortality || {})) if (v.shed === b.shed && v.batch === b.batch) { delete x.mortality[k]; hit = true; } return hit ? `clear ${b.shed} batch ${b.batch} [by ${by}]` : false; });
      if (hit) await writeSummary(m, d);
    }
    return;
  }
  if (!COLS.includes(b.col)) fail(400, "bad collection");
  if (b.action !== "set" && b.action !== "del") fail(400, "bad action");
  if (SETC.includes(b.col)) {
    await change(SETTINGS, () => ({}), (d) => { d[b.col] = d[b.col] || {}; return apply(d, b, by) + ` [by ${by}]`; });
    return;
  }
  let v = b.value;
  if (b.col === "bills" && b.action === "set" && v && typeof v === "object") {
    v = { ...v }; delete v.sf; /* the firm signature is kept once, in settings */
    if (typeof v.sc === "string" && v.sc) { const ext = await putSig(b.key, v.sc, by); if (ext) v.hasSig = ext; delete v.sc; }
    else if ("sc" in v) { delete v.sc; delete v.hasSig; } /* signature cleared */
  }
  let month = b.action === "set" ? monthOfRec(b.key, v) : dateMonth(b.date) || dateMonth(b.key);
  if (!month && b.action === "del") month = await findMonth(b.col, b.key);
  if (!month) { if (b.action === "del") return; fail(400, "This record needs a date"); }
  if (b.action === "set" && isMonth(dateMonth(b.od) || "") && dateMonth(b.od) !== month) { /* date was edited: remove from the old month */
    const om = dateMonth(b.od);
    const d0 = await change(monthFile(om), () => ({}), (d) => { d[b.col] = d[b.col] || {}; if (d[b.col][b.key] === undefined) return false; delete d[b.col][b.key]; return `move ${b.col} ${b.key} out of ${om} [by ${by}]`; });
    if (d0) await writeSummary(om, d0);
  }
  const d = await change(monthFile(month), () => ({}), (d) => {
    MCOLS.forEach((c) => (d[c] = d[c] || {}));
    guard(b, me, d[b.col][b.key]);
    if (b.action === "del" && d[b.col][b.key] === undefined) return false;
    return apply(d, { ...b, value: v }, by) + ` [by ${by}]`;
  });
  if (d) await writeSummary(month, d);
}

/* ---- NEPA egg rate: read from neparate.com (the browser cannot, so the server does it) ---- */
const NEPA_URL = "https://neparate.com/";
const nepaNorm = (n) => { n = Number(n); if (!isFinite(n)) return null; if (n >= 1 && n <= 20) return Math.round(n * 100) / 100; if (n >= 100 && n <= 2000) return Math.round(n) / 100; return null; }; /* rupees per egg, or paise */
function nepaFromJson(o, depth = 0) {
  if (o === null || typeof o !== "object" || depth > 5) return null;
  const ks = Object.keys(o);
  for (const k of ks.filter((k) => /today|rate|price|necc|namakkal|egg/i.test(k))) {
    const n = typeof o[k] === "number" || (typeof o[k] === "string" && /^\s*[0-9.]+\s*$/.test(o[k])) ? nepaNorm(o[k]) : null;
    if (n) return n;
  }
  for (const k of ks) { const n = nepaFromJson(o[k], depth + 1); if (n) return n; }
  return null;
}
function nepaFromText(t) {
  if (!/rate/i.test(t)) return null;
  const m = /(?:₹|&#8377;|Rs\.?|INR)\s*([0-9]+(?:\.[0-9]+)?)/i.exec(t) || /([0-9]{3,4})\s*paise/i.exec(t);
  return m ? nepaNorm(m[1]) : null;
}
/* neparate.com fills its table from a published Google Sheet (CSV): read that sheet directly */
function csvRows(t) {
  const rows = []; let r = [], c = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { r.push(c); c = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && t[i + 1] === "\n") i++; r.push(c); c = ""; rows.push(r); r = []; }
    else c += ch;
  }
  if (c !== "" || r.length) { r.push(c); rows.push(r); }
  return rows;
}
function nepaFromCsv(text) {
  const rates = {}; let first = null;
  for (const r of csvRows(text)) {
    const cells = r.map((x) => String(x).trim());
    const di = cells.findIndex((x) => findDate(x)); const d = di >= 0 ? findDate(cells[di]) : null;
    const cand = [];
    for (let i = 0; i < cells.length; i++) { if (i === di) continue; const m = /^[^0-9]*([0-9]+(?:\.[0-9]+)?)\s*(?:\/-|paise|Rs\.?|per egg)?\s*$/i.exec(cells[i].replace(/,/g, "")); const v = m ? nepaNorm(m[1]) : null; if (v) cand.push({ v, big: /\./.test(m[1]) || +m[1] >= 100 }); }
    const n = (cand.find((x) => x.big) || cand[0] || {}).v || null; /* a plain 1 to 20 is more likely a serial number than a rate */
    if (!n) continue;
    if (d) { if (!(d in rates)) rates[d] = n; } else if (first === null) first = n;
  }
  const ks = Object.keys(rates).sort();
  if (ks.length) return { rate: rates[ks[ks.length - 1]], rates };
  return first !== null ? { rate: first } : null;
}
/* neparate.com shows its price table with cells of class "price-val": read those (with the date of the row when there is one) */
function nepaPriceVal(html) {
  const clean = (h) => String(h).replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
  const val = (t) => { const m = /([0-9]+(?:\.[0-9]+)?)/.exec(String(t).replace(/,/g, "")); return m ? nepaNorm(m[1]) : null; };
  const rates = {}; let first = null;
  for (const m of html.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
    if (!/price-val/i.test(m[0])) continue;
    const cells = [...m[0].matchAll(/<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/gi)].map((c) => ({ pv: /price-val/i.test(c[1]) || /price-val/i.test(c[2]), txt: clean(c[2]) }));
    const pv = cells.find((c) => c.pv), n = pv ? val(pv.txt) : null; if (!n) continue;
    const d = cells.map((c) => findDate(c.txt)).find(Boolean);
    if (d) { if (!(d in rates)) rates[d] = n; } else if (first === null) first = n;
  }
  if (!Object.keys(rates).length && first === null) { /* price-val on a plain element, not in a table row */
    for (const m of html.matchAll(/<(span|div|td|p|b|strong|h\d)[^>]*class=["'][^"']*price-val[^"']*["'][^>]*>([\s\S]*?)<\/\1>/gi)) { const n = val(clean(m[2])); if (n) { first = n; break; } }
  }
  const ks = Object.keys(rates).sort();
  if (ks.length) return { rate: rates[ks[ks.length - 1]], rates };
  return first !== null ? { rate: first } : null;
}
async function nepaGet(u, ms = 10000) { /* these sites can be slow to answer: wait up to 10 s for each request */
  const c = new AbortController(), t = setTimeout(() => c.abort(), Math.max(1500, ms));
  try { const r = await fetch(u, { signal: c.signal, headers: { "User-Agent": "Mozilla/5.0 (compatible; farm-app)", Accept: "*/*" } }); return r.ok ? await r.text() : null; }
  catch (e) { return null; } finally { clearTimeout(t); }
}
async function nepaFetch() {
  const end = Date.now() + 22000, left = () => end - Date.now(); /* give the whole read about 22 s */
  const tryGet = async (u) => { let t = await nepaGet(u, Math.min(10000, left())); if (t === null && left() > 3500) { await sleep(1000); t = await nepaGet(u, Math.min(10000, left())); } return t; }; /* one retry: a sleeping site often answers the second time */
  const html = await tryGet(NEPA_URL);
  if (!html) return { error: "neparate.com could not be reached" };
  const sheet = /https:\/\/docs\.google\.com\/spreadsheets\/[^"'`\s]+/i.exec(html);
  if (sheet) {
    const csv = await tryGet(sheet[0].replace(/&amp;/g, "&"));
    const cr = csv ? nepaFromCsv(csv) : null;
    if (cr) return { ...cr, from: "neparate.com sheet" };
  }
  const pvr = nepaPriceVal(html);
  if (pvr) return { ...pvr, from: NEPA_URL };
  const direct = nepaFromText(html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " "));
  if (direct) return { rate: direct, from: NEPA_URL };
  /* the rate is loaded by the page's own script: look for the address it calls */
  const scripts = [html];
  for (const m of [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].slice(0, 5)) {
    let u; try { u = new URL(m[1], NEPA_URL).href; } catch (e) { continue; }
    if (!u.startsWith(NEPA_URL) && !/neparate\.com/.test(u)) continue;
    const t = await tryGet(u); if (t) scripts.push(t);
  }
  const cand = new Set(["/api/rate", "/api/rates", "/api/today", "/rate.json", "/api/egg-rate"]);
  scripts.forEach((t) => { for (const m of t.matchAll(/["'`]((?:https?:)?\/\/[^"'`\s]+|\/[A-Za-z0-9_\-\/.]*(?:api|rate|price|egg|json|data)[A-Za-z0-9_\-\/.?=&]*)["'`]/gi)) { if (!/\.(js|css|png|jpe?g|svg|ico|woff2?)(\?|$)/i.test(m[1])) cand.add(m[1]); } });
  for (const c of [...cand].slice(0, 10)) {
    let u; try { u = new URL(c, NEPA_URL).href; } catch (e) { continue; }
    if (!/neparate\.com/.test(u)) continue;
    if (left() < 2000) break;
    const t = await tryGet(u); if (!t) continue;
    let n = null; try { n = nepaFromJson(JSON.parse(t)); } catch (e) { n = nepaFromText(t); }
    if (n) return { rate: n, from: u };
  }
  return { error: "Could not read the rate from neparate.com" };
}

/* ---- NKL (Namakkal) egg rate by date, from the NECC price page ---- */
const NKL_URL = "https://www.e2necc.com/home/eggprice";
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function nklDate(t) {
  t = String(t || "").replace(/\s+/g, " ").trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t); let y, mo, d;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/.exec(t))) { d = +m[1]; mo = +m[2]; y = +m[3]; if (y < 100) y += 2000; }
  else if ((m = /^(\d{1,2})(?:st|nd|rd|th)?[ \-]([A-Za-z]{3})[a-z]*[ \-,]+(\d{2,4})/.exec(t))) { d = +m[1]; mo = MON[m[2].toLowerCase()]; y = +m[3]; if (y < 100) y += 2000; }
  else if ((m = /^([A-Za-z]{3})[a-z]*[ \-]+(\d{1,2})(?:st|nd|rd|th)?,?[ \-]+(\d{4})/.exec(t))) { mo = MON[m[1].toLowerCase()]; d = +m[2]; y = +m[3]; }
  else return null;
  if (!mo || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
const MONTHS_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
/* a date written anywhere in a cell, e.g. "28.11.2026 (SATURDAY)" or "SATURDAY 28.11.2026" */
function findDate(t) {
  t = String(t || "");
  const d = nklDate(t);
  if (d) return d;
  const m = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}|\d{1,2}(?:st|nd|rd|th)?[ \-][A-Za-z]{3}[a-z]*[ \-,]+\d{2,4})/.exec(t);
  return m ? nklDate(m[1]) : null;
}
function nklParse(html) {
  const plain = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
  const rows = [...html.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) => [...m[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim()));
  const my = new RegExp(MONTHS_RE + "[a-z]*[\\s\\-,/]*(20\\d\\d)", "i").exec(plain); /* "November 2026": for headers that are only day numbers */
  const ist = new Date(Date.now() + 5.5 * 36e5);
  const ym = my ? { y: +my[2], m: MON[my[1].slice(0, 3).toLowerCase()] } : { y: ist.getUTCFullYear(), m: ist.getUTCMonth() + 1 }; /* the page shows the current month unless it says otherwise */
  const num = (c) => nepaNorm(String(c).replace(/[^0-9.]/g, ""));
  const out = {};
  /* The NECC table: one row per centre ("NKL" = Namakkal) and one column per date. Read the NKL row: its first value lines up with the first date in the header row. */
  const dates = (r) => {
    const ds = r.map((c) => nklDate(c));
    if (ds.filter(Boolean).length >= 2) return ds;
    const ns = r.map((c) => (/^\d{1,2}$/.test(c) && +c >= 1 && +c <= 31 ? +c : null));
    if (ym && ns.filter(Boolean).length >= 5 && ns.filter(Boolean).every((n, i, a) => i === 0 || n > a[i - 1])) return ns.map((n) => (n ? `${ym.y}-${String(ym.m).padStart(2, "0")}-${String(n).padStart(2, "0")}` : null));
    return null;
  };
  /* look at each table on its own; for the Namakkal row use the header row with the most dates (a stray row holding two dates must not pass for the header) */
  const tabs = [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map((m) => m[0]);
  for (const tb of tabs.length ? tabs : [html]) {
    const trs = [...tb.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) => [...m[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim()));
    const cands = [];
    for (const r of trs) {
      const h = dates(r);
      if (h) { cands.push({ h, n: h.filter(Boolean).length, f0: h.findIndex(Boolean) }); continue; }
      if (!/^(nkl|namakkal)\b/i.test(r[0] || "") || !cands.length) continue;
      const best = cands.reduce((a, c) => (c.n >= a.n ? c : a));
      if (best.n < Math.min(5, r.length - 2)) continue;
      for (let i = 1; i < r.length; i++) {
        const d = best.h[i - 1 + best.f0] || null;
        if (!d || d in out) continue;
        if (/^[-–—]$/.test(r[i].trim())) out[d] = null; /* the site shows a dash: not declared (yet) */
        else { const n = num(r[i]); if (n) out[d] = n; }
      }
    }
  }
  if (Object.values(out).some((v) => v !== null) || Object.keys(out).length) return out;
  /* other layout: one column per centre, one row per date */
  let col = -1;
  for (const r of rows) {
    if (col < 0) { const i = r.findIndex((c) => /^(nkl|namakkal)$/i.test(c)); if (i > 0) { col = i; continue; } }
    else { const d = nklDate(r[0]), n = d && r[col] !== undefined ? num(r[col]) : null; if (d && n) out[d] = n; }
  }
  return out;
}
async function nklFetch() {
  let html = await nepaGet(NKL_URL, 10000);
  if (html === null) { await sleep(1000); html = await nepaGet(NKL_URL, 10000); }
  if (!html) return { error: "e2necc.com could not be reached" };
  const rates = nklParse(html);
  if (Object.keys(rates).length) return { rates };
  return { error: "Could not find the Namakkal rate on e2necc.com" };
}

/* ---- what the server actually receives from the two rate sites (admin "Diagnose" button) ---- */
async function dbgGet(u) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 10000);
  try { const r = await fetch(u, { signal: c.signal, headers: { "User-Agent": "Mozilla/5.0 (compatible; farm-app)", Accept: "*/*" } }); const text = await r.text(); return { status: r.status, type: r.headers && r.headers.get ? r.headers.get("content-type") : "", len: text.length, text }; }
  catch (e) { return { error: String(e.message || e) }; } finally { clearTimeout(t); }
}
const around = (h, re, n = 700) => { const m = re.exec(h); if (!m) return null; const a = Math.max(0, m.index - n / 3); return h.slice(a, a + n); };
async function ratesDebug() {
  const out = {};
  for (const [k, url] of [["nepa", NEPA_URL], ["nkl", NKL_URL]]) {
    const r = await dbgGet(url);
    if (r.error || r.text === undefined) { out[k] = { url, error: r.error }; continue; }
    const h = r.text, plain = h.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const scripts = [...h.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 10);
    const d = { url, status: r.status, type: r.type, length: r.len, tables: (h.match(/<table/gi) || []).length, hasPriceVal: /price-val/i.test(h), hasNKL: /\bnkl\b/i.test(h), hasNamakkal: /namakkal/i.test(h),
      text: plain.slice(0, 600), priceValHtml: around(h, /price-val/i), nklRowHtml: around(h, /<tr[^>]*>(?:(?!<\/tr>)[\s\S])*?(?:\bnkl\b|namakkal)/i, 900), scripts };
    const inl = [...h.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
    d.inlineScript = inl.slice(600, 4200);
    const sh = /https:\/\/docs\.google\.com\/spreadsheets\/[^"'`\s]+/i.exec(h);
    if (sh) { const x = await dbgGet(sh[0].replace(/&amp;/g, "&")); d.sheet = x.error ? { error: x.error } : { status: x.status, length: x.len, head: x.text.slice(0, 900) }; }
    const nr = /<tr[^>]*>(?:(?!<\/tr>)[\s\S])*?(?:\bnkl\b|namakkal)/i.exec(h);
    if (nr) { const before = h.slice(0, nr.index), tp = before.lastIndexOf("<table"); d.tableHead = h.slice(tp, tp + 1500); }
    d.apiGuesses = [...new Set([...(inl + h).matchAll(/["'`]((?:https?:)?\/\/[^"'`\s]+|\/[A-Za-z0-9_\-\/.]*(?:api|rate|price|egg|json|data)[A-Za-z0-9_\-\/.?=&]*)["'`]/gi)].map((m) => m[1]).filter((x) => !/\.(js|css|png|jpe?g|svg|ico|woff2?)(\?|$)/i.test(x)))].slice(0, 8);
    out[k] = d;
  }
  return out;
}

/* ---- monthly CSV archive ---- */
const csvCell = (v) => { const s = v === undefined || v === null ? "" : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const toCsv = (head, rows) => [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
const sortBy = (arr, ...k) => arr.sort((a, b) => { for (const x of k) { const p = String(a[x] ?? ""), q = String(b[x] ?? ""); if (p !== q) return p < q ? -1 : 1; } return 0; });
function buildArchive(d, month) {
  const inM = (col) => sortBy(Object.values(d[col] || {}).filter((r) => r && typeof r.date === "string" && r.date.startsWith(month)), "date");
  const meta = (r) => [r._by || "", r._at || ""];
  const out = {};
  const add = (name, head, rows) => { if (rows.length) out[name] = toCsv([...head, "modified_by", "modified_at"], rows); };
  add("batch_mortality.csv", ["date", "shed", "batch", "mortality"], inM("mortality").map((r) => [r.date, r.shed, r.batch, r.mortality, ...meta(r)]));
  add("merchant_dispatch.csv", ["date", "layer", "merchant", "vehicle", "vehicle_no", "good", "small", "dirty", "damage"], sortBy(inM("dispatch"), "date", "layer", "name").map((r) => [r.date, r.layer, r.name, r.vl || "", r.vn || "", r.good, r.small, r.dirty, r.damage, ...meta(r)]));
  add("daily_eggs.csv", ["date", "layer", "size", "egg_stock", "new_eggs", "new_eggs_in_stock", "closing"], sortBy(inM("stock"), "date", "layer").map((r) => [r.date, r.layer, r.size, r.es, r.ne, r.ins === false ? "No" : "Yes", Number(r.es || 0) + (r.ins === false ? 0 : Number(r.ne || 0)), ...meta(r)]));
  const cl = Object.entries(d.closing || {}).filter(([k]) => k.startsWith(month)).sort(([a], [b]) => (a < b ? -1 : 1));
  add("daily_egg_totals.csv", ["date", "damage", "small", "dirty", "doubles"], cl.map(([k, r]) => [k, r.damage, r.small, r.dirty, r.doubles, ...meta(r)]));
  add("daily_feeds.csv", ["date", "item", "tons", "medicine"], inM("feed").flatMap((r) => (r.rows || []).filter((x) => x.tons || x.med).map((x) => [r.date, x.name, x.tons, x.med, ...meta(r)])));
  add("labor_leave.csv", ["date", "name", "replacement"], sortBy(inM("leave"), "date", "name").map((r) => [r.date, r.name, r.rep, ...meta(r)]));
  add("farm_maintenance.csv", ["date", "type", "description"], inM("maint").map((r) => [r.date, r.type, r.desc, ...meta(r)]));
  add("egg_sales.csv", ["date", "customer", "payment", "good_normal_trays", "doubles_trays", "small_trays", "dirty_trays", "damage_trays", "price_per_tray_good", "price_per_tray_doubles", "price_per_tray_small", "price_per_tray_dirty", "price_per_tray_damage", "empty_trays", "price_per_empty_tray", "amount"], sortBy(inM("sales"), "date", "buyer").map((r) => { const p = r.p || {}; return [r.date, r.buyer, r.pay || "Cash", r.good, r.doubles, r.small, r.dirty, r.damage, p.good, p.doubles, p.small, p.dirty, p.damage, r.empty, r.ep, r.amt, ...meta(r)]; }));
  add("egg_bills.csv", ["bill_no", "date", "customer", "address", "phone", "vehicle", "big_trays", "medium_trays", "small_trays", "total_eggs", "total_amount"], sortBy(inM("bills"), "date", "no").map((r) => { const t = r.t || []; return [r.no, r.date, r.name, [r.a1, r.a2, r.a3].filter(Boolean).join(", "), r.phone, r.veh, t[0], t[1], t[2], r.eggs, r.total, ...meta(r)]; }));
  add("feed_vehicles.csv", ["date", "vehicle_number", "direction", "material", "weight_kg", "going_to"], inM("veh").map((r) => [r.date, r.number, r.dir === "out" ? "Outgoing" : "Incoming", r.material, r.weight, r.to || "", ...meta(r)]));
  add("egg_rates.csv", ["date", "nepa_rate", "nkl_rate", "difference_nepa_minus_nkl"], inM("rates").map((r) => [r.date, r.nepa ?? "", r.nkl ?? "", r.nepa != null && r.nkl != null ? Math.round((r.nepa - r.nkl) * 100) / 100 : "", ...meta(r)]));
  return out;
}
async function putText(path, text, message) {
  for (let i = 0; i < 3; i++) {
    const g = await fetch(`${urlOf(path)}?ref=${GITHUB_BRANCH}`, { headers: H });
    let sha;
    if (g.ok) sha = (await g.json()).sha; else if (g.status !== 404) throw new Error("GitHub read " + g.status);
    const r = await fetch(urlOf(path), { method: "PUT", headers: H, body: JSON.stringify({ message, branch: GITHUB_BRANCH, sha, content: Buffer.from(text, "utf8").toString("base64") }) });
    if (r.ok) return;
    if (r.status !== 409 && r.status !== 422) throw new Error("GitHub write " + r.status + (r.status === 404 ? " - repo, branch or token access is wrong: check GITHUB_REPO (owner/name), GITHUB_BRANCH, and that the token has Contents: Read and write on that repo" : r.status === 403 || r.status === 401 ? " - token is invalid, expired or read-only" : ""));
  }
  fail(503, "busy, try again");
}
async function archiveMonth(b, by) {
  const month = String(b.month || "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail(400, "Pick a month");
  const files = buildArchive(await readFarm([month], MCOLS), month);
  const names = Object.keys(files);
  if (!names.length) return { ok: true, month, files: [], note: "No data found for " + month };
  for (const n of names) await putText(`archive/${month}/${n}`, files[n], `archive ${month} ${n} [by ${by}]`);
  return { ok: true, month, folder: `archive/${month}`, files: names.map((n) => ({ name: n, rows: files[n].trim().split("\r\n").length - 1 })) };
}
async function adminAction(b, by) {
  if (b.action === "archiveMonth") return await archiveMonth(b, by);
  if (b.action === "setAdminPass") {
    if (!okAdminPass(b.pin)) fail(400, "Admin password: 4 to 40 characters");
    let hash = "";
    await change(USERS, emptyUsers, (d) => { const salt = crypto.randomBytes(8).toString("hex"); hash = hashPin(b.pin, salt); d.admin = { salt, hash }; return `admin password changed [by ${by}]`; });
    cache = { at: 0, file: null };
    return { token: makeToken("admin", "admin", hash.slice(0, 8)) };
  }
  if (b.action === "users") {
    const u = await getUsers();
    return { users: Object.values(u).map((x) => ({ name: x.name, created: x.created, canPrice: !!x.canPrice, sup: !!x.sup })).sort((a, c) => a.name.localeCompare(c.name)) };
  }
  const key = String(b.name || "").trim().toLowerCase();
  if (b.action === "addUser" || b.action === "setPin") {
    if (b.action === "addUser" && !okName(b.name)) fail(400, "Name: 2 to 20 letters, numbers, space . _ - (not 'admin')");
    if (!okPin(b.pin)) fail(400, "PIN or password: 4 to 40 characters");
    await change(USERS, emptyUsers, (d) => {
      d.users = d.users || {};
      const old = d.users[key];
      if (b.action === "addUser" && old) fail(400, "That name already exists");
      if (b.action === "setPin" && !old) fail(400, "No such user");
      const salt = crypto.randomBytes(8).toString("hex");
      d.users[key] = { name: old ? old.name : b.name.trim(), salt, hash: hashPin(b.pin, salt), created: old ? old.created : new Date().toISOString().slice(0, 10), canPrice: old ? !!old.canPrice : false, sup: old ? !!old.sup : !!b.sup };
      return `${b.action} ${key} [by ${by}]`;
    });
  } else if (b.action === "setCanPrice") {
    await change(USERS, emptyUsers, (d) => {
      if (!d.users || !d.users[key]) fail(400, "No such user");
      d.users[key].canPrice = !!b.value;
      return `${b.value ? "allow" : "stop"} price setting for ${key} [by ${by}]`;
    });
  } else if (b.action === "setSup") {
    await change(USERS, emptyUsers, (d) => {
      if (!d.users || !d.users[key]) fail(400, "No such user");
      d.users[key].sup = !!b.value;
      return `${b.value ? "make" : "stop"} supervisor ${key} [by ${by}]`;
    });
  } else if (b.action === "delUser") {
    await change(USERS, emptyUsers, (d) => {
      if (!d.users || !d.users[key]) fail(400, "No such user");
      delete d.users[key];
      return `delUser ${key} [by ${by}]`;
    });
  } else fail(400, "bad action");
  cache = { at: 0, file: null };
  return { ok: true };
}

/* ---- scheduled job (see netlify.toml): save the NEPA and NECC (Namakkal) rates without anyone opening the app.
   NEPA lists only today's rate and replaces it each day, so a day nobody checks would be lost for good. ---- */
const istDay = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
async function cronRates() {
  const t = istDay(), me = { name: "auto-rates", role: "admin" };
  const [np, nk] = await Promise.all([nepaFetch().catch((e) => ({ error: String(e.message || e) })), nklFetch().catch((e) => ({ error: String(e.message || e) }))]);
  const want = {};
  if (np && np.rate) { const m = np.rates && Object.keys(np.rates).length ? np.rates : { [t]: np.rate }; Object.entries(m).forEach(([d, v]) => { if (d <= t && Number(v) > 0) (want[d] = want[d] || {}).nepa = Number(v); }); }
  if (nk && nk.rates) Object.entries(nk.rates).forEach(([d, v]) => { if (d <= t && Number(v) > 0) (want[d] = want[d] || {}).nkl = Number(v); });
  const dates = Object.keys(want).sort().slice(-40);
  const out = { day: t, nepa: np && np.rate ? np.rate : (np && np.error) || "none", nkl: nk && nk.rates ? nk.rates[t] === undefined ? "not listed" : nk.rates[t] : (nk && nk.error) || "none", saved: [] };
  if (!dates.length) return out;
  const months = [...new Set(dates.map((d) => d.slice(0, 7)))];
  let have = {};
  if ((await layoutVer()) === 2) { /* read the month files directly, so an old record is never overwritten even if the index does not list the month yet */
    for (const m of months) Object.assign(have, (await readFile(colFile("rates", m), () => ({}))).data);
  } else have = (await readFarm(months, ["rates"])).rates || {};
  for (const d of dates) {
    const old = have[d] || {}, w = want[d], nv = { ...old, date: d };
    let ch = false;
    if (w.nepa !== undefined && old.nepaSrc !== "manual" && old.nepa !== w.nepa) { nv.nepa = w.nepa; nv.nepaSrc = "auto"; ch = true; }
    if (w.nkl !== undefined && old.nklSrc !== "manual" && old.nkl !== w.nkl) { nv.nkl = w.nkl; nv.nklSrc = "auto"; ch = true; }
    if (!ch) continue;
    const b = { action: "set", col: "rates", key: d, value: nv };
    if (await migrated()) await writeOp(b, me);
    else await change("data/farm.json", () => ({}), (x) => { COLS.forEach((c) => (x[c] = x[c] || {})); return apply(x, b, me.name) + ` [by ${me.name}]`; });
    out.saved.push(d);
  }
  return out;
}
exports.cronRates = cronRates;
exports.handler = async (event) => {
  try {
    const body = event.httpMethod === "POST" ? JSON.parse(event.body || "{}") : {};
    if (event.httpMethod === "POST" && body.action === "login") return await login(body);
    if (event.httpMethod === "POST" && body.action === "status") return await status();
    if (event.httpMethod === "POST" && body.action === "setupAdmin") return await setupAdmin(body);
    const me = await whoIs(event);
    if (!me) return res(401, { error: "unauthorized" });
    if (event.httpMethod === "GET") { const qp = event.queryStringParameters || {}, q = qp.months; const want = q === "all" ? "all" : q ? String(q).split(",") : undefined; const cols = qp.cols === undefined ? undefined : qp.cols === "none" || qp.cols === "" ? [] : String(qp.cols).split(","); const farm = await readFarm(want, cols); return res(200, { ...hideAddr(farm, me), _me: { name: me.name, role: me.role, canPrice: me.role === "admin" || !!me.canPrice } }); }
    if (event.httpMethod !== "POST") return res(405, {});
    if (body.action === "ratesDebug") { if (me.role !== "admin") return res(403, { error: "admin only" }); return res(200, await ratesDebug()); }
    if (body.action === "nkl") return res(200, await nklFetch());
    if (body.action === "nepa") return res(200, await nepaFetch());
    if (body.action === "getSig") return res(200, { img: await getSig(body.id) });
    if (body.action === "migrate") { if (me.role !== "admin") return res(403, { error: "admin only" }); return res(200, await migrate(me.name)); }
    if (["users", "addUser", "setPin", "delUser", "setAdminPass", "archiveMonth", "setCanPrice"].includes(body.action)) {
      if (me.role !== "admin") return res(403, { error: "admin only" });
      return res(200, await adminAction(body, me.name));
    }
    if (body.col === "vacc" && me.role !== "admin") return res(403, { error: "Only the admin can change the vaccine schedule" });
    if (body.col === "bset" && me.role !== "admin" && !(body.key === "merchants" && me.sup)) return res(403, { error: body.key === "merchants" ? "Only the admin or the supervisor can manage merchants" : "Only the admin can change the farm settings" });
    if (body.col === "feedf" && me.role !== "admin") return res(403, { error: "Only the admin can change feed prices and formulas" });
    if (body.col === "earn" && me.role !== "admin") return res(403, { error: "Only the admin can change earnings settings" });
    if (body.col === "cap" && me.role !== "admin") return res(403, { error: "Only the admin can change the capacity layout" });
    if (body.col === "prices" && me.role !== "admin" && !me.canPrice) return res(403, { error: "You are not allowed to set prices" });
    if (await migrated()) { await writeOp(body, me); return res(200, { ok: true }); }
    await change("data/farm.json", () => ({}), (d) => { COLS.forEach((c) => (d[c] = d[c] || {})); if (body.col === "sales" && me.role !== "admin" && (body.action === "del" || d.sales[body.key])) fail(403, "Only the admin can change a saved sale"); if (body.col === "bills" && me.role !== "admin" && (body.action === "del" || (d.bills[body.key] && !d.bills[body.key].pend))) fail(403, "Only the admin can change a saved bill"); return apply(d, body, me.name) + ` [by ${me.name}]`; });
    return res(200, { ok: true });
  } catch (e) {
    if (e.code) return res(e.code, { error: e.msg });
    return res(500, { error: e.message });
  }
};
