// Cubers chat filter. Edit the lists below to taste.
// STRICT words are blocked even inside longer words (only list words with no innocent look-alikes).
// WORDS are blocked only as whole words (so "class" or "assassin" are fine).
const STRICT = ['fuck','shit','bitch','bastard','asshole','whore','slut','skank','jizz','dildo','pussy','pedophile','paedophile',
  'penis','vagina','porn','retard','faggot','fag','nigg','douche','wank','motherfuck','bullshit','horseshit'];
const WORDS = ['cunt','cunts','fck','fk','fuk','fuq','sht','shyt','btch','dick','dik','dih','dic','diq','dck','peen','cawk','cock',
  'sexy','sext','sexting','milf','hentai','boner','horny','fap','thot','pedo','pedos','paedo','nutsack','nutsac','sex','boob','boobs','tit','tits','titty','nude','nudes',
  'naked','rape','raped','raping','rapist','cum','anal','ass','asses','hoe','twat','prick','nig','niga','chink','gook','spic',
  'kike','tranny','coon','paki','beaner','homo','kys','kms','blowjob','handjob','orgasm','erection','molest'];
// real words that contain/resemble a filtered word
const ALLOW = new Set(['scunthorpe','shiitake','shiitakes']);
const PHRASES = [/kill\s*(your|ur|u)\s*self/, /kill\s*my\s*self/, /go\s*die/, /hang\s*your\s*self/];

const HOMO = { '\u0430':'a','\u0435':'e','\u043e':'o','\u0441':'c','\u0440':'p','\u0445':'x','\u0443':'y','\u0456':'i', '\u0442':'t', '\u043a':'k', '\u043c':'m', '\u043d':'h', '\u0432':'b', '\u0192':'f', '\u0131':'i', '\u00f8':'o', '\u0142':'l', '\u0111':'d', '\u00df':'ss' };  // Cyrillic look-alikes
const LEET = { '(':'c','<':'c', '0':'o','1':'i','3':'e','4':'a','5':'s','7':'t','8':'b','@':'a','$':'s','!':'i','|':'i','+':'t','\u20ac':'e','\u00a3':'l' };
// letters drawn with several symbols (longest first so /\/\ is an "m", not "a" + "v" + "a")
const GLYPHS = [['|\\/|','m'],['/\\/\\','m'],['/v\\','m'],['|v|','m'],['\\/\\/','w'],['|\\|','n'],['(\\)','n'],['|<','k'],['|_|','u'],['|)','d'],['|3','b'],['|-|','h'],['()','o'],['\\/','v'],['/\\','a']];

// "ffuucckk" style stretching still matches: each run of a letter becomes `x{n,}`
const pat = w => w.replace(/(.)\1*/g, (m, c) => c + '{' + m.length + ',}');
const strictRe = new RegExp(STRICT.map(pat).join('|'));
const wordsRe = new RegExp('^(?:' + WORDS.map(pat).join('|') + ')$');

const SYMS = /[@$!|+\u20ac\u00a3(<]/;
function cleanTok(raw) {
  return raw.replace(/[\u0400-\u04ff\u0192\u0131\u00f8\u0142\u0111\u00df]/g, c => HOMO[c] || c).replace(/[^a-z0-9@$!|+\u20ac\u00a3(<]/g, '').replace(/[0-9@$!|+\u20ac\u00a3(<]/g, c => LEET[c] || '').replace(/[^a-z]/g, '');
}
function tokens(text) {
  let norm = String(text).normalize('NFKD').replace(/[\u0300-\u036f\u00ad\u200b-\u200f\u2060\u2062-\u2064\ufeff]/g, '').toLowerCase();   // NFKD also turns fullwidth/fancy letters into plain ones
  for (const [g, l] of GLYPHS) norm = norm.split(g).join(l);
  // pieces: [cleaned letters, isDigitsOnly, isLeety(has symbols/digits next to letters), isSingle]
  const parts = [];
  for (const raw of norm.split(/\s+/)) {
    if (!raw) continue;
    const digitsOnly = /^[0-9.,:\-]+$/.test(raw);          // 12345678, 3.14, 10:30 - plain numbers are never leet
    const t = digitsOnly ? '' : cleanTok(raw);
    const bare = raw.replace(/[^a-z0-9@$!|+\u20ac\u00a3(<]/g, '');
    parts.push({ raw, t, digitsOnly, leety: !digitsOnly && /[0-9]|[@$!|+\u20ac\u00a3(<]/.test(bare), single: bare.length === 1 });
  }
  const out = [];
  for (const p of parts) if (p.t) out.push(p.t);
  // "f u c k", "5 3x", "s h 1 t": glue neighbours that are single characters or leet-looking, so spacing tricks do not hide a word
  const merged = []; let run = '', hasText = false, runCount = 0;
  const flush = () => { if (run && runCount > 1 && hasText) merged.push(run); run = ''; hasText = false; runCount = 0; };
  for (const p of parts) {
    if (p.digitsOnly && p.single) { run += LEET[p.raw] || ''; runCount++; }       // a lone "5" next to "3x" reads as "s"
    else if (!p.digitsOnly && (p.single || p.leety)) { run += p.t; runCount++; hasText = true; }
    else flush();
  }
  flush();
  // "fu ck", "sh it", "ni gga": a word cut into short pieces. Glue runs of short pieces and see if the whole glued run is a bad word
  // (whole run only, so "this hit" is fine but "sh it" is not). Pieces are at most 6 letters, runs at most 8 pieces.
  const pieces = parts.map(p => p.digitsOnly ? (p.single ? (LEET[p.raw] || '') : '') : p.t).filter(Boolean);
  const spans = [];
  for (let i = 0; i < pieces.length - 1; i++) {
    let acc = '';
    for (let j = i; j < pieces.length && j < i + 8; j++) {
      if (pieces[j].length > 6) break;
      acc += pieces[j];
      if (SPLIT_OK.has(pieces.slice(i, j + 1).join(' '))) break;
      if (j > i && acc.length <= 16) spans.push(acc);
    }
  }
  return { toks: out.concat(merged), spans };
}

// innocent word pairs that glue into a bad word
const SPLIT_OK = new Set(['pen is', 'an al', 'as s', 't it', 'pen i s', 'a nal']);
const spanStrictRe = new RegExp('^(?:' + STRICT.map(pat).join('|') + ')[a-z]{0,3}$');
function variants(t) { return new Set([t, t.replace(/ph/g, 'f'), t.replace(/v/g, 'u'), t.replace(/ph/g, 'f').replace(/v/g, 'u')]); }

function badLanguage(text) {
  const { toks, spans } = tokens(text);
  for (const t of spans) for (const v of variants(t)) if (spanStrictRe.test(v) || wordsRe.test(v)) return true;
  for (const t of toks) {
    if (ALLOW.has(t)) continue;
    // also try common swaps: "phuck" (ph=f) and "fvck" (v=u)
    for (const v of variants(t))
      if (strictRe.test(v) || wordsRe.test(v)) return true;
  }
  const joined = toks.join(' ');
  return PHRASES.some(r => r.test(joined));
}

function boring(d) {            // 12345678, 98765432, 11111111, 1212121212: not a phone number
  if (/^(\d)\1+$/.test(d)) return true;
  let up = true, down = true;
  for (let i = 1; i < d.length; i++) { const x = (+d[i] - +d[i - 1] + 10) % 10; if (x !== 1) up = false; if (x !== 9) down = false; }
  if (up || down) return true;
  return /^(\d\d?)\1+$/.test(d);
}
function looksLikePhone(s) {
  for (const m of s.match(/\+?\d[\d\s.\-()_]{5,}\d/g) || []) {
    const d = m.replace(/\D/g, '');
    if (d.length < 7 || boring(d)) continue;
    const formatted = /[\s.\-()_+]/.test(m);          // 555-1234, (555) 123 4567, +1 ...
    if (d.length >= 10 || (formatted && d.length >= 7)) return true;
  }
  return false;
}

function personalInfo(text) {
  const s = String(text);
  if (/[a-z0-9._%+-]+\s*(@|\(at\)| at )\s*[a-z0-9-]+\s*(\.|\(dot\)| dot )\s*[a-z]{2,}/i.test(s)) return true;      // email
  if (/(https?:\/\/|www\.)/i.test(s)) return true;                                                                  // links
  if (/\b[a-z0-9-]{2,}\.(com|net|org|io|gg|co|me|xyz|tv|ly|app|dev|ru|cc|link)\b/i.test(s)) return true;             // bare domains
  // "mysite dot com", "mysite (dot) com", "mysite d0t c0m", "mysite . com", "mysite.c o m", "site,com", "bob at gmail"
  const sp = s.toLowerCase().replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '').replace(/[\[\]()]/g, ' ').replace(/\bd[o0]t\b/g, '.').replace(/\bc[o0]m\b/g, 'com').replace(/\bd\s*o\s*t\b/g, '.');
  if (/(^|[^a-z])dot\s*(com|net|org|gg|io|xyz|ly|tv|me|co|cc|app|dev|link)\b/.test(s.toLowerCase().replace(/[\[\]()]/g, ' '))) return true;
  if (/\.\s*(com|net|org|gg|xyz|io)\b/.test(sp) || /\.\s*c\s*o\s*m\b/.test(sp) || /\.\s*n\s*e\s*t\b/.test(sp)) return true;
  if (/[a-z0-9]\s*,\s*(com|net|org|gg|xyz)\b/.test(sp)) return true;
  if (/(^|[^a-z])(at|@)\s*(gmail|yahoo|outlook|hotmail|icloud|aol|proton|protonmail|msn)\b/.test(sp)) return true;
  if (looksLikePhone(s)) return true;                                                                               // phone numbers (plain runs like 12345678 are fine)
  return false;
}

// Other apps people use to swap contact info. Matched by SOUND, so "disc cord", "disk chord", "dizcord", "d1scord" all hit "discord".
const APPS = ['discord', 'snapchat', 'instagram', 'tiktok', 'whatsapp', 'telegram', 'skype', 'facebook'];
const APP_WORDS = ['insta', 'kik', 'kikme', 'wickr', 'imessage'];
const LEETMAP = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i', '|': 'i' };
function sound(text) {
  let t = String(text).normalize('NFKD').replace(/[\u0300-\u036f\u00ad\u200b-\u200f\u2060\ufeff]/g, '').toLowerCase()
    .replace(/[\u0400-\u04ff\u0192\u0131\u00f8\u0142\u0111]/g, c => HOMO[c] || c).replace(/[0-9@$!|]/g, c => LEETMAP[c] || '');
  return t.replace(/[^a-z]/g, '').replace(/ph/g, 'f').replace(/ch/g, 'k').replace(/[ck]/g, 'k').replace(/z/g, 's').replace(/y/g, 'i').replace(/(.)\1+/g, '$1');
}
const APP_SOUNDS = APPS.map(sound).concat(['diskrd']);
function mentionsApp(text) {
  const snd = sound(text);
  if (APP_SOUNDS.some(a => snd.includes(a))) return true;
  const words = String(text).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some(w => APP_WORDS.includes(w))) return true;
  return /(add|my|on|me)\s+(snap|sc)\b/i.test(text);       // "add me on snap", "my snap is ..."
}

// returns null if OK, otherwise 'language' | 'info'
// `recent` = what this player said a moment ago, so a word cannot be sent one piece per message ("fu" then "ck")
function checkChat(text, recent) {
  if (badLanguage(text)) return 'language';
  if (mentionsApp(text)) return 'info';
  if (recent && recent.length && !mentionsApp(recent.join(' ')) && mentionsApp(recent.join(' ') + ' ' + text)) return 'info';
  if (recent && recent.length && !badLanguage(recent.join(' ')) && badLanguage(recent.join(' ') + ' ' + text)) return 'language';
  if (personalInfo(text)) return 'info';
  return null;
}
const checkName = text => (badLanguage(text) || personalInfo(text) || mentionsApp(text)) ? 'bad' : null;

module.exports = { checkChat, checkName };
