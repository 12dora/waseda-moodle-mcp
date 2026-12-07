import { describe, expect, it } from 'vitest';
import { DICTIONARIES, LANGS, placeholders, resolveLang, translate } from './core';
import { en } from './en';

const enKeys = Object.keys(en).sort();

describe('dictionaries', () => {
  for (const lang of LANGS) {
    const dict = DICTIONARIES[lang];

    it(`${lang} has exactly the same keys as en`, () => {
      expect(Object.keys(dict).sort()).toEqual(enKeys);
    });

    it(`${lang} uses the same placeholders as en`, () => {
      for (const key of enKeys) {
        const k = key as keyof typeof en;
        expect(placeholders(dict[k]), `${lang}:${key}`).toEqual(placeholders(en[k]));
      }
    });

    it(`${lang} has no empty strings or exclamation marks`, () => {
      for (const [key, value] of Object.entries(dict)) {
        expect(value.trim(), `${lang}:${key}`).not.toBe('');
        expect(value, `${lang}:${key}`).not.toMatch(/[!！]/);
      }
    });
  }

  it('has the busy-Moodle texts in every language', () => {
    for (const lang of LANGS) {
      const d = DICTIONARIES[lang];
      expect(d['common.moodleBusyRetrying'], lang).toBeTruthy();
      expect(d['stats.failure.moodle_busy'], lang).toBeTruthy();
    }
    expect(en['common.moodleBusyRetrying']).toBe('Moodle is busy. Retrying automatically.');
    expect(DICTIONARIES.ja['common.moodleBusyRetrying']).toBe('Moodle が混み合っています。自動で再試行します。');
    expect(DICTIONARIES['zh-CN']['common.moodleBusyRetrying']).toBe('Moodle 繁忙，将自动重试。');
    expect(en['stats.failure.moodle_busy']).toBe('Moodle busy');
    expect(DICTIONARIES.ja['stats.failure.moodle_busy']).toBe('Moodle 混雑');
    expect(DICTIONARIES['zh-CN']['stats.failure.moodle_busy']).toBe('Moodle 繁忙');
  });

  it('has a label for the superseded action status and audit entry', () => {
    for (const lang of LANGS) {
      expect(DICTIONARIES[lang]['actions.status.superseded'], lang).toBeTruthy();
      expect(DICTIONARIES[lang]['audit.action.action_supersede'], lang).toBeTruthy();
    }
    expect(en['actions.status.superseded']).toBe('Superseded');
    expect(DICTIONARIES.ja['actions.status.superseded']).toBe('置き換え済み');
    expect(DICTIONARIES['zh-CN']['actions.status.superseded']).toBe('已被替代');
  });

  it('keeps the product name', () => {
    for (const lang of LANGS) expect(DICTIONARIES[lang]['app.name']).toBe('Waseda Moodle MCP');
  });
});

describe('translate', () => {
  it('interpolates variables and leaves unknown ones', () => {
    expect(translate(en, 'overview.pending', { count: 3 })).toBe('Pending approvals: 3');
    expect(translate(en, 'overview.pending')).toBe('Pending approvals: {count}');
  });
});

describe('resolveLang', () => {
  it('prefers the explicit setting', () => {
    expect(resolveLang('zh-CN', ['ja-JP'])).toBe('zh-CN');
  });
  it('follows the browser for auto', () => {
    expect(resolveLang('auto', ['ja-JP', 'en'])).toBe('ja');
    expect(resolveLang('auto', ['zh-TW'])).toBe('zh-CN');
    expect(resolveLang(null, ['fr-FR', 'en-US'])).toBe('en');
    expect(resolveLang(undefined, ['ko'])).toBe('en');
    expect(resolveLang('auto', [])).toBe('en');
  });
});
