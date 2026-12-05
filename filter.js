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

const HOMO = { '\u0430':'a','\u0435':'e','\u043e':'o','\u0441':'c','\u0440':'p','\u0445':'x','\u0443':'y','\u0456':'i', '\u0442':'t', '\u043a':'k', '\u043c':'m', '\u043d':'h', '\u0432':'b' };  // Cyrillic look-alikes
const LEET = { '(':'c','<':'c', '0':'o','1':'i','3':'e','4':'a','5':'s','7':'t','8':'b','@':'a','$':'s','!':'i','|':'i','+':'t','€':'e','£':'l' };

// "ffuucckk" style stretching still matches: each run of a letter becomes `x{n,}`
const pat = w => w.replace(/(.)\1*/g, (m, c) => c + '{' + m.length + ',}');
const strictRe = new RegExp(STRICT.map(pat).join('|'));
const wordsRe = new RegExp('^(?:' + WORDS.map(pat).join('|') + ')$');

function tokens(text) {
  const norm = String(text).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const out = [];
  for (const raw of norm.split(/\s+/)) {
    const t = raw.replace(/[\u0400-\u04ff]/g, c => HOMO[c] || c).replace(/[^a-z0-9@$!|+€£(<]/g, '').replace(/[0-9@$!|+€£(<]/g, c => LEET[c] || '').replace(/[^a-z]/g, '');
    if (t) out.push(t);
  }
  // "f u c k" -> join runs of single-letter tokens
  const merged = []; let run = '';
  for (const t of out) {
    if (t.length === 1) run += t;
    else { if (run) { merged.push(run); run = ''; } merged.push(t); }
  }
  if (run) merged.push(run);
  return merged;
}

function badLanguage(text) {
  const toks = tokens(text);
  for (const t of toks) {
    if (ALLOW.has(t)) continue;
    // also try common swaps: "phuck" (ph=f) and "fvck" (v=u)
    for (const v of new Set([t, t.replace(/ph/g, 'f'), t.replace(/v/g, 'u'), t.replace(/ph/g, 'f').replace(/v/g, 'u')]))
      if (strictRe.test(v) || wordsRe.test(v)) return true;
  }
  const joined = toks.join(' ');
  return PHRASES.some(r => r.test(joined));
}

function personalInfo(text) {
  const s = String(text);
  if (/[a-z0-9._%+-]+\s*(@|\(at\)| at )\s*[a-z0-9-]+\s*(\.|\(dot\)| dot )\s*[a-z]{2,}/i.test(s)) return true;      // email
  if (/(https?:\/\/|www\.)/i.test(s)) return true;                                                                  // links
  if (/\b[a-z0-9-]{2,}\.(com|net|org|io|gg|co|me|xyz|tv|ly|app|dev|ru|cc|link)\b/i.test(s)) return true;             // bare domains
  if (/(\d[\s.\-()_]*){7,}/.test(s)) return true;                                                                    // phone numbers
  return false;
}

// returns null if OK, otherwise 'language' | 'info'
function checkChat(text) {
  if (badLanguage(text)) return 'language';
  if (personalInfo(text)) return 'info';
  return null;
}
const checkName = text => (badLanguage(text) || personalInfo(text)) ? 'bad' : null;

module.exports = { checkChat, checkName };
