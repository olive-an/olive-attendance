/**
 * おりーぶ庵 打刻管理 Ver.2  サーバー側 (Google Apps Script Web App)
 * - 保存先: スプレッドシート (従業員 / 打刻 / 修正申請 / 設定)
 * - 認証: 従業員番号 + 6桁PIN (SHA-256 + ソルト)。管理者は Script Properties の ADMIN_ID のみ
 * - 打刻時刻は必ずサーバー時刻 (端末の時計は使わない)
 * 初回は setup() → issueInitialPins() を実行してからWebアプリとしてデプロイする。
 */
var TZ = 'Asia/Tokyo';
var SH = { EMP: '従業員', PUNCH: '打刻', REQ: '修正申請', CONF: '設定', PIN: '初期PIN配布', SITE: '拠点', ERR: 'エラー記録' };
var HEAD = {
  EMP: ['従業員ID', '氏名', 'カナ', '区分', '拠点', '在籍', 'PINハッシュ', 'ソルト', '要PIN変更', '失敗回数', 'ロック解除', '最終ログイン'],
  PUNCH: ['記録ID', '従業員ID', '氏名', '勤務区分', '勤務先', '出勤日時', '退勤日時', '休憩分', '実労働分', '状態', '備考', '登録日時', '更新日時', '出勤緯度', '出勤経度', '退勤場所', '退勤緯度', '退勤経度'],
  REQ: ['申請ID', '申請日時', '従業員ID', '氏名', '記録ID', '修正前出勤', '修正前退勤', '修正後出勤', '修正後退勤', '修正後勤務区分', '理由', '状態', '承認者', '承認日時', '承認コメント']
};
var SHIFTS = ['日勤', '夜勤', '直行直帰', '通常']; // 「通常」は勤務区分を選ばない運用(config.js の OLIVE_SIMPLE)用
var NEAR_M = 200; // 拠点からこの距離以内(+測定誤差 最大300m)なら、その拠点とする
var NIGHT_BREAK_MIN = 300; // 夜勤(22時から翌5時をまたぐ勤務)の休憩は5時間
var TOKEN_DAYS = 14, MAX_FAIL = 5, LOCK_MIN = 15;

/* ---------- エントリポイント ---------- */
function doGet() { return respond({ ok: true, service: 'olive-attendance', version: 2 }); }

function doPost(e) {
  var out, req;
  try {
    req = JSON.parse(e.postData.contents);
    out = route(req);
  } catch (err) {
    if (!err.userMessage) { console.error(err && err.stack || err); logError(req, err); }
    out = { ok: false, error: err.userMessage || '処理に失敗しました。時間をおいてもう一度お試しください', code: err.code || '' };
  }
  return respond(out);
}

function respond(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** 予定外のエラーを「エラー記録」シートに残す(PINやトークンは書かない) */
function logError(req, err) {
  try {
    var b = book(), sh = b.getSheetByName(SH.ERR);
    if (!sh) { sh = b.insertSheet(SH.ERR); sh.appendRow(['日時', '操作', 'エラー内容']); }
    if (sh.getLastRow() > 500) return;
    sh.appendRow([nowStr(), safeText(req && req.action), safeText(err && err.message || err)]);
  } catch (x) {}
}
function safeText(v) { return "'" + String(v == null ? '' : v).slice(0, 300); }

function fail(msg, code) { var e = new Error(msg); e.userMessage = msg; e.code = code || ''; throw e; }

function route(req) {
  if (req.action === 'login') return login(req);
  var emp = authenticate(req.token);
  switch (req.action) {
    case 'status': return status(emp, req);
    case 'punch': return withLock(function () { return punch(emp, req); });
    case 'adminClose': requireAdmin(emp); return withLock(function () { return adminClose(req); });
    case 'adminEdit': requireAdmin(emp); return withLock(function () { return adminEdit(emp, req); });
    case 'changePin': return changePin(emp, req);
    case 'requestCorrection': return withLock(function () { return requestCorrection(emp, req); });
    case 'adminRequests': requireAdmin(emp); return adminRequests(req);
    case 'adminDecide': requireAdmin(emp); return withLock(function () { return adminDecide(emp, req); });
    case 'adminMonth': requireAdmin(emp); return adminMonth(req);
    case 'adminResetPin': requireAdmin(emp); return withLock(function () { return adminResetPin(req); });
    default: fail('不明な操作です');
  }
}

function withLock(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) fail('ほかの処理中です。もう一度お試しください');
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ---------- スプレッドシート ---------- */
function book() {
  var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function load(name) {
  var sh = book().getSheetByName(name);
  if (!sh) fail('シート「' + name + '」がありません。setup() を実行してください');
  var v = sh.getDataRange().getValues();
  return { sh: sh, rows: v.slice(1) };
}

/** 末尾 n 行だけ読む(行は時系列に追記されるので、直近の記録だけで足りる処理に使う) */
function loadTail(name, n) {
  var sh = book().getSheetByName(name);
  if (!sh) fail('シート「' + name + '」がありません。setup() を実行してください');
  var last = sh.getLastRow();
  if (last < 2) return { sh: sh, rows: [], first: 2 };
  var first = Math.max(2, last - n + 1);
  return { sh: sh, rows: sh.getRange(first, 1, last - first + 1, sh.getLastColumn()).getValues(), first: first };
}

function setRow(sh, rowNo, arr) { sh.getRange(rowNo, 1, 1, arr.length).setValues([arr]); }

function setup() {
  var b = book();
  [['EMP', SH.EMP], ['PUNCH', SH.PUNCH], ['REQ', SH.REQ]].forEach(function (p) {
    var sh = b.getSheetByName(p[1]) || b.insertSheet(p[1]);
    var h = HEAD[p[0]];
    if (sh.getLastRow() === 0) sh.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold').setBackground('#d9ece4');
    sh.setFrozenRows(1);
  });
  // 日時列は文字列固定 (スプレッドシートの自動日付変換を避ける)
  b.getSheetByName(SH.PUNCH).getRange('F:G').setNumberFormat('@');
  b.getSheetByName(SH.PUNCH).getRange('L:M').setNumberFormat('@');
  b.getSheetByName(SH.REQ).getRange('B:B').setNumberFormat('@');
  b.getSheetByName(SH.REQ).getRange('F:I').setNumberFormat('@');
  b.getSheetByName(SH.REQ).getRange('N:N').setNumberFormat('@');
  b.getSheetByName(SH.EMP).getRange('K:L').setNumberFormat('@');
  var conf = b.getSheetByName(SH.CONF) || b.insertSheet(SH.CONF);
  if (conf.getLastRow() === 0) {
    conf.getRange(1, 1, 8, 3).setValues([
      ['項目', '値', '説明'],
      ['日勤休憩分', 60, '日勤の休憩控除(分)'],
      ['夜勤休憩分', 60, '夜勤の休憩控除(分)。就業規則に合わせて変更してください'],
      ['直行直帰休憩分', 60, '直行直帰の休憩控除(分)'],
      ['休憩控除の最低勤務分', 360, 'この分数以下の勤務では休憩を控除しない'],
      ['勤務先', '本部,西九条,九条,酉島,新郡山,春日出,出来島', 'カンマ区切り'],
      ['打刻の有効時間', 24, '出勤から何時間までを同一勤務として退勤打刻できるか'],
      ['', '', '']
    ]);
    conf.getRange(1, 1, 1, 3).setFontWeight('bold').setBackground('#d9ece4');
  }
  ensurePunchCols(b.getSheetByName(SH.PUNCH));
  setupSites();
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SECRET')) props.setProperty('SECRET', Utilities.getUuid() + Utilities.getUuid());
  if (!props.getProperty('ADMIN_ID')) props.setProperty('ADMIN_ID', '11'); // 岩久保 博一 (名簿の番号)
}

function cacheGet(k) { try { return CacheService.getScriptCache().get(k); } catch (x) { return null; } }
function cachePut(k, v, sec) { try { CacheService.getScriptCache().put(k, v, sec); } catch (x) {} }

function getConf() {
  var hit = cacheGet('conf');
  if (hit) return JSON.parse(hit);
  var conf = readConf();
  cachePut('conf', JSON.stringify(conf), 300);
  return conf;
}
function readConf() {
  var t = load(SH.CONF), m = {};
  t.rows.forEach(function (r) { if (r[0]) m[r[0]] = r[1]; });
  return {
    breaks: { '日勤': num(m['日勤休憩分'], 60), '夜勤': num(m['夜勤休憩分'], 60), '直行直帰': num(m['直行直帰休憩分'], 60), '通常': num(m['通常休憩分'], 60) },
    minWork: num(m['休憩控除の最低勤務分'], 360),
    sites: String(m['勤務先'] || '本部').split(/[,、]/).map(function (s) { return s.trim(); }).filter(String),
    maxHours: num(m['打刻の有効時間'], 24)
  };
}
function num(v, d) { var n = Number(v); return isFinite(n) && v !== '' ? n : d; }

/* ---------- 場所 ---------- */
/** 打刻シートに位置の列が無ければ足す(以前からあるシート用) */
function ensurePunchCols(sh) {
  var n = HEAD.PUNCH.length;
  if (sh.getMaxColumns() < n) sh.insertColumnsAfter(sh.getMaxColumns(), n - sh.getMaxColumns());
  if (!sh.getRange(1, n).getValue()) sh.getRange(1, 1, 1, n).setValues([HEAD.PUNCH]);
}
/**
 * 「拠点」シートを用意し、住所があって緯度・経度が空の行を、住所から自動で埋める。
 * 住所を書き足したあとに、この関数をもう一度実行する。
 */
function setupSites() {
  var b = book(), sh = b.getSheetByName(SH.SITE);
  if (!sh) {
    sh = b.insertSheet(SH.SITE);
    var rows = [['名前', '住所', '緯度', '経度']].concat(readConf().sites.map(function (s) { return [s, '', '', '']; }));
    sh.getRange(1, 1, rows.length, 4).setValues(rows);
    sh.setFrozenRows(1);
  }
  sh.getDataRange().getValues().slice(1).forEach(function (r, i) {
    if (!r[1] || r[2] !== '' && r[3] !== '') return;
    var res = Maps.newGeocoder().setLanguage('ja').setRegion('jp').geocode(String(r[1]));
    if (res.status !== 'OK') return;
    var p = res.results[0].geometry.location;
    sh.getRange(i + 2, 3, 1, 2).setValues([[p.lat, p.lng]]);
  });
}
function cleanLoc(loc) {
  if (!loc) return null;
  var lat = Number(loc.lat), lng = Number(loc.lng), acc = Number(loc.acc);
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat: lat, lng: lng, acc: isFinite(acc) && acc > 0 ? acc : 0 };
}
function meters(a, b, c, d) {
  var k = Math.PI / 180, x = Math.sin((c - a) * k / 2), y = Math.sin((d - b) * k / 2);
  return 12742000 * Math.asin(Math.sqrt(x * x + Math.cos(a * k) * Math.cos(c * k) * y * y));
}
function placeName(loc) {
  if (!loc) return '位置なし';
  var sh = book().getSheetByName(SH.SITE), best = '', dist = Infinity, known = false;
  (sh ? sh.getDataRange().getValues().slice(1) : []).forEach(function (r) {
    if (!r[0] || r[2] === '' || r[3] === '') return;
    known = true;
    var m = meters(loc.lat, loc.lng, Number(r[2]), Number(r[3]));
    if (m < dist) { dist = m; best = String(r[0]); }
  });
  if (!known) return '拠点未登録';
  return dist <= NEAR_M + Math.min(loc.acc, 300) ? best : '拠点外';
}

/* ---------- 時刻 ---------- */
/** シートの日時セルが日付型に自動変換されていても、'yyyy-MM-dd HH:mm:ss' の文字列として読む */
function tstr(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm:ss');
  return v == null ? '' : String(v);
}
/** 日時を書くセルを先にテキスト書式にして、自動で日付型に変換されないようにする */
function setText(sh, row, col, val) { sh.getRange(row, col).setNumberFormat('@').setValue(val); }
/** 書式(日時などはテキスト、分数は数値)と値を、2回のシート操作でまとめて書く。書いた行番号を返す */
function appendRowText(sh, row, fmts) {
  var r = sh.getLastRow() + 1, rg = sh.getRange(r, 1, 1, row.length);
  rg.setNumberFormats([fmts.slice(0, row.length)]);
  rg.setValues([row]);
  return r;
}
var PUNCH_TIME_COLS = [6, 7, 12, 13];
var PUNCH_FMT = ['@', '@', '@', '@', '@', '@', '@', '0', '0', '@', '@', '@', '@', '@', '@', '@', '@', '@'];
var REQ_FMT = ['@', '@', '@', '@', '@', '@', '@', '@', '@', '@', '@', '@', '@', '@', '@'];

function nowStr() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }
function toDate(s) { return new Date(s.replace(' ', 'T') + '+09:00'); }
function normTime(s) {
  s = String(s || '').trim().replace('T', ' ');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) s += ':00';
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) || isNaN(toDate(s).getTime())) fail('日時の形式が正しくありません');
  return s;
}
function minutesBetween(a, b) { return Math.round((toDate(b) - toDate(a)) / 60000); }
function calc(inAt, outAt, shift, conf) {
  var el = minutesBetween(inAt, outAt);
  var night = toDate(inAt.slice(0, 10) + ' 22:00:00').getTime();
  var overNight = toDate(inAt).getTime() <= night && toDate(outAt).getTime() >= night + 7 * 3600000;
  var brk = overNight ? NIGHT_BREAK_MIN : el > conf.minWork ? (conf.breaks[shift] || 0) : 0;
  return { brk: brk, work: Math.max(0, el - brk) };
}

/* ---------- 従業員・認証 ---------- */
function empFromRow(r, i) {
  return { row: i + 2, id: String(r[0]), name: r[1], kana: r[2], type: r[3], site: r[4], active: r[5] === true || String(r[5]).toUpperCase() === 'TRUE',
    hash: r[6], salt: r[7], mustChange: r[8] === true || String(r[8]).toUpperCase() === 'TRUE', fails: Number(r[9]) || 0, lockUntil: tstr(r[10]) };
}
function findEmp(id) {
  id = String(id || '').trim();
  var t = load(SH.EMP);
  for (var i = 0; i < t.rows.length; i++) if (String(t.rows[i][0]) === id) { var e = empFromRow(t.rows[i], i); e.sh = t.sh; e.raw = t.rows[i]; return e; }
  return null;
}
function hashPin(pin, salt) {
  var pepper = PropertiesService.getScriptProperties().getProperty('SECRET');
  var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + pin + ':' + pepper, Utilities.Charset.UTF_8);
  return d.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}
function sign(payload) {
  var secret = PropertiesService.getScriptProperties().getProperty('SECRET');
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, secret));
}
function makeToken(e) {
  var exp = Date.now() + TOKEN_DAYS * 86400000;
  var payload = e.id + '|' + exp + '|' + String(e.hash).slice(0, 8);
  return Utilities.base64EncodeWebSafe(payload) + '.' + sign(payload);
}
function authenticate(token) {
  var bad = function () { fail('ログインの有効期限が切れました。もう一度ログインしてください', 'AUTH'); };
  if (!token || token.indexOf('.') < 0) bad();
  var parts = token.split('.');
  var payload;
  try { payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString(); } catch (x) { bad(); }
  if (sign(payload) !== parts[1]) bad();
  var p = payload.split('|');
  if (Number(p[1]) < Date.now()) bad();
  var e = findEmp(p[0]);
  if (!e || !e.active || String(e.hash).slice(0, 8) !== p[2]) bad();
  return e;
}
/** ADMIN_ID はカンマ区切りで複数指定できる(主担当,予備) */
function isAdmin(e) { return String(PropertiesService.getScriptProperties().getProperty('ADMIN_ID') || '').split(/[,、]/).map(function (s) { return s.trim(); }).indexOf(e.id) >= 0; }
function requireAdmin(e) { if (!isAdmin(e)) fail('管理者のみ操作できます'); }

function login(req) {
  var generic = '従業員番号またはPINが違います';
  var e = findEmp(req.empId);
  if (!e || !e.active || !e.hash) fail(generic);
  if (e.lockUntil && toDate(e.lockUntil) > new Date()) fail('ロック中です。しばらくしてからお試しください');
  if (hashPin(String(req.pin || ''), e.salt) !== e.hash) {
    var fails = e.fails + 1, lock = '';
    if (fails >= MAX_FAIL) { lock = Utilities.formatDate(new Date(Date.now() + LOCK_MIN * 60000), TZ, 'yyyy-MM-dd HH:mm:ss'); fails = 0; }
    e.sh.getRange(e.row, 10).setValue(fails);
    setText(e.sh, e.row, 11, lock);
    fail(lock ? MAX_FAIL + '回間違えたため' + LOCK_MIN + '分間ロックしました' : generic);
  }
  e.sh.getRange(e.row, 10).setValue(0);
  setText(e.sh, e.row, 11, '');
  setText(e.sh, e.row, 12, nowStr());
  var conf = getConf();
  return { ok: true, token: makeToken(e), user: { id: e.id, name: e.name, admin: isAdmin(e), mustChange: e.mustChange }, conf: { sites: conf.sites, shifts: SHIFTS } };
}

function validPin(pin) {
  if (!/^\d{6}$/.test(pin)) fail('PINは数字6桁で入力してください');
  if (/^(\d)\1{5}$/.test(pin) || '0123456789012'.indexOf(pin) >= 0 || '9876543210987'.indexOf(pin) >= 0) fail('同じ数字や連番は使えません');
}
function changePin(e, req) {
  if (hashPin(String(req.oldPin || ''), e.salt) !== e.hash) fail('現在のPINが違います');
  validPin(String(req.newPin || ''));
  if (req.newPin === req.oldPin) fail('現在と同じPINは使えません');
  var salt = Utilities.getUuid();
  e.sh.getRange(e.row, 7, 1, 3).setValues([[hashPin(req.newPin, salt), salt, false]]);
  // 本人がPINを変えた日時を残す(PINそのものは書かない)
  e.sh.getRange(1, 13).setValue('PIN変更日時');
  setText(e.sh, e.row, 13, nowStr());
  var fresh = findEmp(e.id);
  return { ok: true, token: makeToken(fresh) };
}

function randomPin() {
  for (;;) { var p = ('00000' + Math.floor(Math.random() * 1000000)).slice(-6); try { validPin(p); return p; } catch (x) {} }
}
/** PIN未設定の在籍者に初期PINを発行し「初期PIN配布」シートに書く。配布後はそのシートを削除すること。 */
function issueInitialPins() {
  var t = load(SH.EMP), out = [];
  t.rows.forEach(function (r, i) {
    var e = empFromRow(r, i);
    if (!e.active || e.hash) return;
    var pin = randomPin(), salt = Utilities.getUuid();
    t.sh.getRange(e.row, 7, 1, 3).setValues([[hashPin(pin, salt), salt, true]]);
    out.push([e.id, e.name, pin]);
  });
  var b = book(), sh = b.getSheetByName(SH.PIN) || b.insertSheet(SH.PIN);
  sh.getRange(1, 1, 1, 3).setValues([['従業員ID', '氏名', '初期PIN(配布後このシートを削除)']]);
  if (out.length) sh.getRange(sh.getLastRow() + 1, 1, out.length, 3).setNumberFormat('@').setValues(out);
  return out.length;
}
function adminResetPin(req) {
  var e = findEmp(req.empId);
  if (!e) fail('従業員が見つかりません');
  var pin = randomPin(), salt = Utilities.getUuid();
  e.sh.getRange(e.row, 7, 1, 3).setValues([[hashPin(pin, salt), salt, true]]);
  e.sh.getRange(e.row, 10).setValue(0);
  setText(e.sh, e.row, 11, '');
  return { ok: true, name: e.name, pin: pin };
}

/* ---------- 打刻 ---------- */
function recFromRow(r, i) {
  return { row: i + 2, id: r[0], empId: String(r[1]), name: r[2], shift: r[3], site: r[4], inAt: tstr(r[5]), outAt: tstr(r[6]), brk: r[7], work: r[8], state: r[9], note: r[10], reg: tstr(r[11]),
    inLat: String(r[13] || ''), inLng: String(r[14] || ''), outSite: r[15] || '', outLat: String(r[16] || ''), outLng: String(r[17] || '') };
}
function pub(r) { return { id: r.id, empId: r.empId, name: r.name, shift: r.shift, site: r.site, inAt: r.inAt, outAt: r.outAt, brk: r.brk, work: r.work, state: r.state, note: r.note, inLat: r.inLat, inLng: r.inLng, outSite: r.outSite, outLat: r.outLat, outLng: r.outLng }; }
function recId() { return 'R' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 1000); }

var PUNCH_TAIL = 2500; // 直近の約2500行(全員分。当月分は十分に含まれる)
function myRecords(empId, full) {
  var t = full ? load(SH.PUNCH) : loadTail(SH.PUNCH, PUNCH_TAIL), first = full ? 2 : t.first, list = [];
  t.rows.forEach(function (r, i) { if (String(r[1]) === empId) list.push(recFromRow(r, i + first - 2)); });
  return { sh: t.sh, list: list };
}
function monthState(list, month) {
  var open = openRecord(list);
  return {
    month: month, now: nowStr(), open: open ? pub(open) : null,
    records: list.filter(function (r) { return String(r.inAt).slice(0, 7) === month; }).map(pub).reverse()
  };
}
function openRecord(list) {
  for (var i = list.length - 1; i >= 0; i--) if (list[i].state === '勤務中') return list[i];
  return null;
}

/** 同じ rid の打刻は1回しか記録しない(連打・再送の対策)。2回目以降は1回目の結果をそのまま返す */
function punch(e, req) {
  var rid = String(req.rid || '').slice(0, 64), key = 'p:' + e.id + ':' + rid;
  if (rid) { var hit = cacheGet(key); if (hit) return JSON.parse(hit); }
  var res = doPunch(e, req);
  if (rid) cachePut(key, JSON.stringify(res), 600);
  return res;
}

function doPunch(e, req) {
  var conf = getConf(), now = nowStr(), month = now.slice(0, 7);
  var m = myRecords(e.id), open = openRecord(m.list);
  if (open && minutesBetween(open.inAt, now) > conf.maxHours * 60) {
    m.sh.getRange(open.row, 10).setValue('打刻漏れ');
    setText(m.sh, open.row, 13, now);
    open.state = '打刻漏れ';
    if (req.type === 'out') fail('前回の出勤から' + conf.maxHours + '時間以上経っています。修正申請をしてください');
    open = null;
  }
  var res = { ok: true, at: now, type: req.type };
  ensurePunchCols(m.sh);
  // located: 位置を送ってくる新しい画面。古い画面は従来どおり選んだ勤務先を記録する
  var located = req.loc !== undefined, loc = cleanLoc(req.loc), place = located ? placeName(loc) : '';
  var lat = loc ? String(loc.lat) : '', lng = loc ? String(loc.lng) : '';
  if (req.type === 'in') {
    if (open) fail('すでに出勤中です');
    if (SHIFTS.indexOf(req.shift) < 0) fail('勤務区分を選んでください');
    if (!located && conf.sites.indexOf(req.site) < 0) fail('勤務先を選んでください');
    var row = [recId(), e.id, e.name, req.shift, located ? place : req.site, now, '', '', '', '勤務中', String(req.note || '').slice(0, 100), now, now, lat, lng, '', '', ''];
    var rowNo = appendRowText(m.sh, row, PUNCH_FMT);
    m.list.push(recFromRow(row, rowNo - 2));
  } else if (req.type === 'out') {
    if (!open) fail('出勤の記録がありません');
    var c = calc(open.inAt, now, open.shift, conf);
    var rg = m.sh.getRange(open.row, 7, 1, 7);
    rg.setNumberFormats([['@', '0', '0', '@', '@', '@', '@']]);
    rg.setValues([[now, c.brk, c.work, '完了', open.note, open.reg, now]]);
    var out = m.sh.getRange(open.row, 16, 1, 3);
    out.setNumberFormats([['@', '@', '@']]);
    out.setValues([[place, lat, lng]]);
    open.outSite = place; open.outLat = lat; open.outLng = lng;
    open.outAt = now; open.brk = c.brk; open.work = c.work; open.state = '完了';
    res.work = c.work;
  } else {
    fail('不明な打刻です');
  }
  res.place = place;
  var st = monthState(m.list, month);
  res.month = st.month; res.open = st.open; res.records = st.records;
  return res;
}

function status(e, req) {
  var month = /^\d{4}-\d{2}$/.test(req.month || '') ? req.month : nowStr().slice(0, 7);
  var m = myRecords(e.id, month < nowStr().slice(0, 7)); // 過去の月は全件から探す
  var rq = loadTail(SH.REQ, 500), reqs = [];
  rq.rows.forEach(function (r) { if (String(r[2]) === e.id) reqs.push(reqObj(r)); });
  var st = monthState(m.list, month);
  return { ok: true, month: month, now: st.now, open: st.open, records: st.records, requests: reqs.reverse().slice(0, 30) };
}

/* ---------- 修正申請 ---------- */
function reqObj(r) {
  return { id: r[0], at: tstr(r[1]), empId: String(r[2]), name: r[3], recordId: r[4], oldIn: tstr(r[5]), oldOut: tstr(r[6]), newIn: tstr(r[7]), newOut: tstr(r[8]), newShift: r[9], reason: r[10], state: r[11], decidedBy: r[12], decidedAt: tstr(r[13]), comment: r[14] };
}

function requestCorrection(e, req) {
  if (!isAdmin(e)) fail('打刻の修正は、管理者に伝えてください');
  var conf = getConf(), now = nowStr();
  var newIn = normTime(req.newIn), newOut = normTime(req.newOut);
  if (minutesBetween(newIn, newOut) <= 0) fail('退勤は出勤より後にしてください');
  if (minutesBetween(newIn, newOut) > conf.maxHours * 60) fail('勤務が' + conf.maxHours + '時間を超えています');
  if (minutesBetween(newOut, now) < 0) fail('未来の日時は申請できません');
  var reason = String(req.reason || '').trim();
  if (!reason) fail('修正の理由を入力してください');
  if (reason.length > 200) fail('理由は200文字以内で入力してください');
  var shift = req.shift;
  var oldIn = '', oldOut = '', recordId = String(req.recordId || '');
  if (recordId) {
    var rec = null;
    myRecords(e.id).list.forEach(function (r) { if (r.id === recordId) rec = r; });
    if (!rec) fail('対象の打刻が見つかりません');
    oldIn = rec.inAt; oldOut = rec.outAt; shift = shift || rec.shift;
  }
  if (SHIFTS.indexOf(shift) < 0) fail('勤務区分を選んでください');
  var t = load(SH.REQ);
  for (var i = 0; i < t.rows.length; i++) {
    var r = t.rows[i];
    if (String(r[2]) === e.id && r[11] === '申請中' && (recordId ? r[4] === recordId : !r[4] && tstr(r[7]) === newIn)) fail('同じ内容の申請がすでにあります');
  }
  var row = ['Q' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 1000), now, e.id, e.name, recordId, oldIn, oldOut, newIn, newOut, shift, reason, '申請中', '', '', ''];
  appendRowText(t.sh, row, REQ_FMT);
  return { ok: true, request: reqObj(row) };
}

function adminRequests(req) {
  var t = load(SH.REQ), want = req.state || '申請中', list = [];
  t.rows.forEach(function (r) { if (!want || r[11] === want) list.push(reqObj(r)); });
  return { ok: true, requests: list.reverse().slice(0, 200) };
}

function adminDecide(admin, req) {
  var decision = req.decision;
  if (decision !== '承認' && decision !== '却下') fail('承認か却下を選んでください');
  var comment = String(req.comment || '').trim().slice(0, 200);
  if (decision === '却下' && !comment) fail('却下の理由を入力してください');
  var t = load(SH.REQ), idx = -1;
  t.rows.forEach(function (r, i) { if (r[0] === req.requestId) idx = i; });
  if (idx < 0) fail('申請が見つかりません');
  var q = reqObj(t.rows[idx]);
  if (q.state !== '申請中') fail('この申請はすでに処理済みです');
  var now = nowStr();
  if (decision === '承認') { checkOpenMonth(q.oldIn); checkOpenMonth(q.newIn); }
  if (decision === '承認') applyCorrection(q, now, '修正承認', '追加承認');
  t.sh.getRange(idx + 2, 14).setNumberFormat('@');
  t.sh.getRange(idx + 2, 12, 1, 4).setValues([[decision === '承認' ? '承認' : '却下', admin.name, now, comment]]);
  return { ok: true };
}

/** 打刻シートを直す(recordId があれば上書き、無ければ追加) */
function applyCorrection(q, now, editNote, addNote) {
  var conf = getConf();
  var p = load(SH.PUNCH), c = calc(q.newIn, q.newOut, q.newShift, conf);
  if (q.brk !== undefined && q.brk !== null) {
    c = { brk: q.brk, work: Math.max(0, minutesBetween(q.newIn, q.newOut) - q.brk) };
    editNote = '休憩手入力 ' + editNote; addNote = '休憩手入力 ' + addNote;
  }
  if (q.recordId) {
    var found = -1;
    p.rows.forEach(function (r, i) { if (r[0] === q.recordId) found = i; });
    if (found < 0) fail('対象の打刻が見つかりません');
    var cur = p.rows[found].slice();
    cur[3] = q.newShift; cur[5] = q.newIn; cur[6] = q.newOut; cur[7] = c.brk; cur[8] = c.work; cur[9] = '修正済';
    cur[10] = (cur[10] ? cur[10] + ' / ' : '') + editNote + ' ' + q.id; cur[11] = tstr(cur[11]); cur[12] = now;
    PUNCH_TIME_COLS.forEach(function (c) { p.sh.getRange(found + 2, c).setNumberFormat('@'); });
    setRow(p.sh, found + 2, cur);
  } else {
    appendRowText(p.sh, [recId(), q.empId, q.name, q.newShift, '', q.newIn, q.newOut, c.brk, c.work, '修正済', addNote + ' ' + q.id, now, now], PUNCH_FMT);
  }
}

/** 管理者が打刻を直接直す・追加する。直す前の値は「修正申請」シートに残る */
function adminEdit(admin, req) {
  var conf = getConf(), now = nowStr(), newIn = normTime(req.newIn), newOut = normTime(req.newOut);
  if (minutesBetween(newIn, newOut) <= 0) fail('退勤は出勤より後にしてください');
  if (minutesBetween(newIn, newOut) > conf.maxHours * 60) fail('勤務が' + conf.maxHours + '時間を超えています');
  if (minutesBetween(newOut, now) < 0) fail('未来の日時は登録できません');
  var reason = String(req.reason || '').trim().slice(0, 200);
  if (!reason) fail('修正の理由を入力してください');
  var recordId = String(req.recordId || ''), empId = String(req.empId || ''), name = '', shift = '通常', oldIn = '', oldOut = '';
  if (recordId) {
    var rec = null;
    load(SH.PUNCH).rows.forEach(function (r, i) { if (r[0] === recordId) rec = recFromRow(r, i); });
    if (!rec) fail('対象の打刻が見つかりません');
    empId = rec.empId; name = rec.name; shift = rec.shift; oldIn = rec.inAt; oldOut = rec.outAt;
  } else {
    var emp = findEmp(empId);
    if (!emp) fail('従業員が見つかりません');
    name = emp.name;
  }
  checkOpenMonth(oldIn); checkOpenMonth(newIn);
  var brk = null; // 空欄は自動計算。指定があれば実際の休憩(分)を使う
  if (req.brk !== undefined && req.brk !== null && String(req.brk) !== '') {
    brk = Number(req.brk);
    if (!(brk >= 0 && Math.floor(brk) === brk && brk < minutesBetween(newIn, newOut))) fail('休憩時間が正しくありません');
  }
  var id = 'Q' + Utilities.formatDate(new Date(), TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 1000);
  applyCorrection({ id: id, recordId: recordId, empId: empId, name: name, newShift: shift, newIn: newIn, newOut: newOut, brk: brk }, now, '管理者修正', '管理者追加');
  appendRowText(load(SH.REQ).sh, [id, now, empId, name, recordId, oldIn, oldOut, newIn, newOut, shift, reason, '承認', admin.name, now, '管理者が直接修正' + (brk === null ? '' : '(休憩' + brk + '分)')], REQ_FMT);
  return { ok: true };
}

/* ---------- 月の締め ---------- */
function closedThrough() { return PropertiesService.getScriptProperties().getProperty('CLOSED_THROUGH') || ''; }
function checkOpenMonth(at) {
  if (at && closedThrough() && String(at).slice(0, 7) <= closedThrough()) fail(closedThrough().replace('-', '年') + '月までは締めています。直す場合は締めを戻してください');
}
/** month までを締める(その月以前の打刻は直せない)。undo で1か月戻す */
function adminClose(req) {
  var month = String(req.month || ''), props = PropertiesService.getScriptProperties();
  if (!/^\d{4}-\d{2}$/.test(month)) fail('月の指定が正しくありません');
  if (req.undo) {
    var y = Number(month.slice(0, 4)), m = Number(month.slice(5)) - 1;
    if (m < 1) { m = 12; y--; }
    props.setProperty('CLOSED_THROUGH', y + '-' + ('0' + m).slice(-2));
  } else {
    if (month >= nowStr().slice(0, 7)) fail('締められるのは、先月までです');
    if (month > closedThrough()) props.setProperty('CLOSED_THROUGH', month);
  }
  return { ok: true, closed: closedThrough() };
}

/* ---------- 控え(バックアップ) ---------- */
var BACKUP_KEEP = 30;
/** スプレッドシートの写しを作る。初期PINの一覧は写しに残さない。古い写しは30個を超えた分をごみ箱へ */
function backup() {
  var id = book().getId(), name = '打刻の控え_';
  var copy = DriveApp.getFileById(id).makeCopy(name + Utilities.formatDate(new Date(), TZ, 'yyyyMMdd_HHmm'));
  var c = SpreadsheetApp.openById(copy.getId()), pin = c.getSheetByName(SH.PIN);
  if (pin) c.deleteSheet(pin);
  var props = PropertiesService.getScriptProperties();
  var ids = String(props.getProperty('BACKUPS') || '').split(',').filter(String);
  ids.push(copy.getId());
  while (ids.length > BACKUP_KEEP) { try { DriveApp.getFileById(ids.shift()).setTrashed(true); } catch (x) {} }
  props.setProperty('BACKUPS', ids.join(','));
}
/** 1回実行すると、毎日午前3時台に控えを作る */
function startDailyBackup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'backup') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('backup').timeBased().everyDays(1).atHour(3).inTimezone(TZ).create();
  backup();
}

/* ---------- 管理者 ---------- */
function adminMonth(req) {
  var month = /^\d{4}-\d{2}$/.test(req.month || '') ? req.month : nowStr().slice(0, 7);
  var p = load(SH.PUNCH), recs = [];
  p.rows.forEach(function (r, i) { if (tstr(r[5]).slice(0, 7) === month) recs.push(pub(recFromRow(r, i))); });
  var et = load(SH.EMP), emps = et.rows.map(function (r, i) {
    var e = empFromRow(r, i);
    return { id: e.id, name: e.name, type: e.type, site: e.site, active: e.active, pinSet: !!e.hash, mustChange: e.mustChange };
  });
  return { ok: true, month: month, records: recs.reverse(), employees: emps, closed: closedThrough() };
}
