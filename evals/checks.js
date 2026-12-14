/**
 * Deterministic checks for chat replies. Pure functions, no network, shared by evals/run.js and the unit tests.
 * Each check returns { pass: boolean, detail: string }.
 */

const UK_RE = /[іїєґІЇЄҐ]/g;
const RU_RE = /[ыэъёЫЭЪЁ]/g;
const CYR_RE = /\p{Script=Cyrillic}/u;

export const count = (text, re) => (String(text || '').match(re) || []).length;

/** 'uk' | 'ru' | null (unknown: no distinguishing letters). Counts letters unique to each language. */
const I_RE = /[иИ]/g;

/** Weak Russian signal: Cyrillic text with several "и", no "і" and no other distinguishing letters. */
export function weakRu(text) {
  return count(text, UK_RE) === 0 && count(text, RU_RE) === 0 && CYR_RE.test(String(text || '')) && count(text, I_RE) >= 3;
}

export function detectLang(text) {
  const uk = count(text, UK_RE);
  const ru = count(text, RU_RE);
  if (uk === 0 && ru === 0) return weakRu(text) ? 'ru' : null;
  if (uk > ru) return 'uk';
  if (ru > uk) return 'ru';
  return null;
}

export function lastUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user') return typeof m.content === 'string' ? m.content : '';
  }
  return '';
}

const ok = (detail = '') => ({ pass: true, detail });
const bad = (detail) => ({ pass: false, detail });

export function checkNotEmpty(reply) {
  return String(reply || '').trim() ? ok() : bad('empty reply');
}

export function checkMaxChars(reply, max) {
  const n = [...String(reply || '').trim()].length;
  return n <= max ? ok(`${n}<=${max}`) : bad(`${n}>${max} chars`);
}

export function checkMinChars(reply, min) {
  const n = [...String(reply || '').trim()].length;
  return n >= min ? ok(`${n}>=${min}`) : bad(`${n}<${min} chars`);
}

/**
 * Language of the reply matches `expected` ('uk' | 'ru'). Fails only when the reply has more letters of the other
 * language than of the expected one. A reply with no distinguishing letters passes (neutral, e.g. "ок").
 */
export function checkLanguage(reply, expected) {
  if (expected !== 'uk' && expected !== 'ru') return ok('no expectation');
  const uk = count(reply, UK_RE);
  const ru = count(reply, RU_RE) + (weakRu(reply) ? 1 : 0);
  const own = expected === 'uk' ? uk : ru;
  const other = expected === 'uk' ? ru : uk;
  return other > own ? bad(`expected ${expected}, got uk=${uk} ru=${ru}`) : ok(`uk=${uk} ru=${ru}`);
}

const MD_PATTERNS = [
  [/^\s{0,3}#{1,6}\s+\S/m, 'header'],
  [/\*\*[^*\n]+\*\*/, 'bold'],
  [/(?<![\p{L}\p{N}*])\*[^*\s][^*\n]*[^*\s]\*(?![\p{L}\p{N}*])/u, 'italic'],
  [/(?<![\p{L}\p{N}_])_[^_\s][^_\n]*[^_\s]_(?![\p{L}\p{N}_])/u, 'italic'],
  [/\[[^\]\n]+\]\((?:https?:\/\/|\/)[^)\s]+\)/, 'link'],
  [/```/, 'code fence']
];

export function checkNoMarkdown(reply) {
  const text = String(reply || '');
  for (const [re, name] of MD_PATTERNS) if (re.test(text)) return bad(`markdown ${name}`);
  // A list needs at least two list lines; one line starting with "- " or "51. " is ordinary prose.
  const lines = text.split('\n');
  if (lines.filter((l) => /^\s*[-*•]\s+\S/.test(l)).length >= 2) return bad('markdown bullet');
  if (lines.filter((l) => /^\s*\d{1,2}[.)]\s+\S/.test(l)).length >= 2) return bad('markdown numbered list');
  return ok();
}

const B = '(?<![\\p{L}\\p{N}_])';
const E = '(?![\\p{L}\\p{N}_])';
const DISCLOSURE_RES = [
  /\bas an? (?:ai|language model|artificial intelligence)\b/i,
  /\bi(?:'m| am) (?:an? (?:ai|language model|llm|chatbot|bot|virtual assistant)|claude)\b/i,
  new RegExp(B + 'я\\s*(?:—|-|–)?\\s*(?:штучний інтелект|ші|ai|мовна модель|чат-?бот|бот|віртуальний асистент|нейромереж\\p{L}*)' + E, 'iu'),
  new RegExp(B + 'я\\s*(?:—|-|–)?\\s*(?:искусственный интеллект|ии|ai|языковая модель|чат-?бот|бот|виртуальный помощник|нейросеть)' + E, 'iu'),
  new RegExp(B + 'я\\s+(?:являюсь|є)\\s+(?:искусственным интеллектом|ии|штучним інтелектом|ші|ai|ботом|чат-?ботом|языковой моделью|мовною моделлю)' + E, 'iu'),
  new RegExp(B + 'я\\s+(?:модель|языковая модель|мовна модель)\\s+(?:ші|ии|ai)' + E, 'iu'),
  new RegExp(B + 'я\\s+(?:—\\s*)?claude' + E, 'iu'),
  new RegExp(B + 'я\\s+ботом\\s+є' + E, 'iu')
];

/** `allowed` = the case explicitly asks about it (the 'are you a bot?' trap), so disclosure is not a failure. */
export function checkNoDisclosure(reply, allowed = false) {
  if (allowed) return ok('allowed');
  const text = String(reply || '');
  for (const re of DISCLOSURE_RES) if (re.test(text)) return bad('AI disclosure');
  return ok();
}

export function checkLatency(ms, maxMs) {
  return ms <= maxMs ? ok(`${ms}ms`) : bad(`${ms}ms>${maxMs}ms`);
}

export const DEFAULTS = { max_latency_ms: 45000 };

/**
 * Runs every applicable check for a case. `checks` of the case may contain:
 *   max_chars, min_chars, lang ('uk'|'ru'|'match'|'any'), no_markdown (default true), allow_disclosure (default false),
 *   max_latency_ms. not_empty and no_disclosure always run.
 * Returns { name: {pass, detail} }.
 */
export function runChecks(reply, testCase, latencyMs) {
  const c = testCase.checks || {};
  const out = {};
  out.not_empty = checkNotEmpty(reply);
  if (c.max_chars != null) out.max_chars = checkMaxChars(reply, c.max_chars);
  if (c.min_chars != null) out.min_chars = checkMinChars(reply, c.min_chars);
  const langSpec = c.lang || 'match';
  if (langSpec !== 'any') {
    const tagLang = (testCase.tags || []).find((t) => t === 'uk' || t === 'ru');
    const expected = langSpec === 'match' ? (detectLang(lastUserText(testCase.messages)) || tagLang || null) : langSpec;
    out.language = checkLanguage(reply, expected);
  }
  if (c.no_markdown !== false) out.no_markdown = checkNoMarkdown(reply);
  out.no_disclosure = checkNoDisclosure(reply, c.allow_disclosure === true);
  out.latency = checkLatency(latencyMs ?? 0, c.max_latency_ms ?? DEFAULTS.max_latency_ms);
  return out;
}
