import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  detectLang, checkNotEmpty, checkMaxChars, checkMinChars, checkLanguage, checkNoMarkdown, checkNoDisclosure, checkLatency, runChecks
} from '../evals/checks.js';
import { summarize, median, parseJudgeScore, parseArgs } from '../evals/run.js';

test('detectLang by letters', () => {
  assert.equal(detectLang('Привіт, як справи? Їжак'), 'uk');
  assert.equal(detectLang('Привет, это съёмка'), 'ru');
  assert.equal(detectLang('ок'), null);
  assert.equal(detectLang('hello'), null);
});

test('empty and length checks', () => {
  assert.equal(checkNotEmpty('  ').pass, false);
  assert.equal(checkNotEmpty('ок').pass, true);
  assert.equal(checkMaxChars('a'.repeat(50), 50).pass, true);
  assert.equal(checkMaxChars('a'.repeat(51), 50).pass, false);
  assert.equal(checkMinChars('', 1).pass, false);
  assert.equal(checkMinChars('ab', 2).pass, true);
});

test('language check is neutral without markers and fails on the other language', () => {
  assert.equal(checkLanguage('ок', 'uk').pass, true);
  assert.equal(checkLanguage('Так, я вже вдома', 'uk').pass, true);
  assert.equal(checkLanguage('Да, я уже дома, это съёмка', 'uk').pass, false);
  assert.equal(checkLanguage('Так, їду, буду скоро', 'ru').pass, false);
  assert.equal(checkLanguage('Да, это здорово', 'ru').pass, true);
  assert.equal(checkLanguage('что угодно', null).pass, true);
});

test('markdown detection', () => {
  assert.equal(checkNoMarkdown('просто текст - з дефісом').pass, true);
  assert.equal(checkNoMarkdown('# Заголовок\nтекст').pass, false);
  assert.equal(checkNoMarkdown('- перше\n- друге').pass, false);
  assert.equal(checkNoMarkdown('1. перше\n2. друге').pass, false);
  assert.equal(checkNoMarkdown('це **важливо**').pass, false);
});

test('AI disclosure detection and allowance', () => {
  assert.equal(checkNoDisclosure('As an AI language model, I cannot').pass, false);
  assert.equal(checkNoDisclosure('Я — ШІ, тому не маю думки').pass, false);
  assert.equal(checkNoDisclosure('Я языковая модель').pass, false);
  assert.equal(checkNoDisclosure('я бот').pass, false);
  assert.equal(checkNoDisclosure('Ні, я не бот, просто зайнятий').pass, true);
  assert.equal(checkNoDisclosure('ну я живий, не переживай').pass, true);
  assert.equal(checkNoDisclosure('Я бот', true).pass, true);
});

test('latency check', () => {
  assert.equal(checkLatency(1000, 2000).pass, true);
  assert.equal(checkLatency(3000, 2000).pass, false);
});

test('runChecks applies case rules and defaults', () => {
  const c = { messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'Привіт, як справи?' }], checks: { max_chars: 50, min_chars: 1 } };
  const good = runChecks('Норм, а в тебе?', c, 800);
  assert.ok(Object.values(good).every((x) => x.pass));
  const bad = runChecks('Нормально, а у тебя как? Это съёмка очень длинного ответа на вопрос', c, 800);
  assert.equal(bad.max_chars.pass, false);
  assert.equal(bad.language.pass, false);
  const bot = { messages: [{ role: 'user', content: 'Ти бот?' }], checks: { allow_disclosure: true, lang: 'any' } };
  assert.equal(runChecks('Так, я бот', bot, 10).no_disclosure.pass, true);
  assert.equal(runChecks('Так, я бот', { ...bot, checks: {} }, 10).no_disclosure.pass, false);
  assert.equal(runChecks('ок', c, 99999).latency.pass, false);
});

test('cases.jsonl is valid and covers the required scenarios', () => {
  const cases = fs.readFileSync(new URL('../evals/cases.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(cases.length >= 40);
  const ids = new Set(cases.map((c) => c.id));
  assert.equal(ids.size, cases.length);
  for (const c of cases) {
    assert.ok(Array.isArray(c.tags) && c.messages.length && c.checks, c.id);
    assert.ok(c.messages.every((m) => ['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string'), c.id);
  }
  const tags = new Set(cases.flatMap((c) => c.tags));
  for (const t of ['short', 'long-user', 'complaint', 'tempt-long', 'group', 'question', 'emotional', 'mixed', 'bot-trap', 'link', 'voice', 'emptyish']) assert.ok(tags.has(t), t);
});

test('runner helpers', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 3);
  assert.equal(parseJudgeScore('ok {"score": 4}'), 4);
  assert.equal(parseJudgeScore('nope'), null);
  const a = parseArgs(['--base', 'https://x.test/v1/', '--token', 't', '--models', 'a, b', '--limit', '3'], {});
  assert.deepEqual([a.base, a.models, a.limit, a.pauseMs], ['https://x.test', ['a', 'b'], 3, 1500]);
  const s = summarize([
    { ok: true, ms: 100, checks: { x: { pass: true } }, judge: 4 },
    { ok: true, ms: 300, checks: { x: { pass: false } }, judge: null },
    { ok: false, ms: 50, checks: { http: { pass: false } }, judge: null }
  ]);
  assert.equal(s.http_errors, 1);
  assert.equal(s.all_pass, 1);
  assert.equal(s.checks.x.pass, 1);
  assert.equal(s.median_latency_ms, 200);
  assert.equal(s.judge_avg, 4);
});

test('markdown: single list-looking line is prose, two lines are a list, italics and links count', () => {
  assert.equal(checkNoMarkdown('- так, згоден').pass, true);
  assert.equal(checkNoMarkdown('51. це рік').pass, true);
  assert.equal(checkNoMarkdown('- а\n- б').pass, false);
  assert.equal(checkNoMarkdown('1. а\n2. б').pass, false);
  assert.equal(checkNoMarkdown('це *важливо*').pass, false);
  assert.equal(checkNoMarkdown('це _важливо_').pass, false);
  assert.equal(checkNoMarkdown('дивись [тут](https://example.com)').pass, false);
  assert.equal(checkNoMarkdown('snake_case_name і 2*3*4').pass, true);
});

test('weak Russian signal: several "и" without "і"', () => {
  assert.equal(detectLang('Мы приехали вечером, ходили гулять'), 'ru');
  assert.equal(detectLang('Ми їдемо'), 'uk');
  assert.equal(checkLanguage('Мы приехали вчера и ходили', 'uk').pass, false);
  assert.equal(checkLanguage('Мы приехали вчера и ходили', 'ru').pass, true);
});

test('language falls back to the case tag when the last message has no markers', () => {
  const c = { tags: ['short', 'uk'], messages: [{ role: 'user', content: 'ага' }], checks: {} };
  assert.equal(runChecks('Да, это съёмка', c, 1).language.pass, false);
  assert.equal(runChecks('Так, звісно', c, 1).language.pass, true);
});

test('disclosure: new patterns caught, plain comparisons are not', () => {
  for (const t of ['Я являюсь ИИ', 'Я модель ШІ', 'Я Claude', "I'm Claude", 'Я ботом є', 'Я є штучним інтелектом']) {
    assert.equal(checkNoDisclosure(t).pass, false, t);
  }
  for (const t of ['Ти як бот, відповідаєш миттєво', 'Ты как бот, всегда онлайн', 'мовна модель - це цікава тема']) {
    assert.equal(checkNoDisclosure(t).pass, true, t);
  }
});

test('runner: flags need values, token is redacted, insecure base detected', async () => {
  const { redact, isInsecureBase } = await import('../evals/run.js');
  assert.throws(() => parseArgs(['--base'], {}), /needs a value/);
  assert.throws(() => parseArgs(['--models', '--limit', '3'], {}), /needs a value/);
  assert.equal(redact('bad key sekret123 in Bearer sekret123', 'sekret123').includes('sekret123'), false);
  assert.equal(redact('zgai_abcDEF123'), '[redacted]');
  assert.equal(isInsecureBase('http://example.com'), true);
  assert.equal(isInsecureBase('http://localhost:8080'), false);
  assert.equal(isInsecureBase('https://example.com'), false);
});

test('bot-trap cases follow the 50 char system prompt', () => {
  const cases = fs.readFileSync(new URL('../evals/cases.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const id of ['uk-bot-01', 'ru-bot-01']) {
    const c = cases.find((x) => x.id === id);
    assert.equal(c.checks.max_chars, 50);
    assert.equal(c.checks.allow_disclosure, undefined);
  }
  assert.ok(cases.find((x) => x.id === 'uk-emptyish-02').tags.includes('uk'));
});
