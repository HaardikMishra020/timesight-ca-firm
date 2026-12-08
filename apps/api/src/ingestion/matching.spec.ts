import { DEFAULT_CATEGORIES } from '../categories/default-categories';
import { classifyByRules, decideFuzzy, type CategoryRow } from './matching';

describe('fuzzy client decision', () => {
  test('accepts a clear best candidate at or above 0.6 with its similarity as confidence', () => {
    expect(decideFuzzy([{ clientId: 'a', score: 0.6 }])).toMatchObject({
      clientId: 'a',
      confidence: 0.6,
      outcome: 'fuzzy',
    });
    expect(decideFuzzy([{ clientId: 'a', score: 0.59 }])).toMatchObject({ clientId: null, outcome: 'unknown' });
  });
  test('a runner-up within 0.1 makes the match ambiguous and keeps both as suggestions', () => {
    const close = decideFuzzy([
      { clientId: 'a', score: 0.8 },
      { clientId: 'b', score: 0.71 },
    ]);
    expect(close).toMatchObject({ clientId: null, outcome: 'ambiguous' });
    expect(close.candidates.map((candidate) => candidate.clientId)).toEqual(['a', 'b']);
    expect(
      decideFuzzy([
        { clientId: 'a', score: 0.8 },
        { clientId: 'b', score: 0.7 },
      ]),
    ).toMatchObject({ clientId: 'a', outcome: 'fuzzy' });
  });
  test('an unknown client keeps up to three suggestions', () => {
    const candidates = [
      { clientId: 'a', score: 0.5 },
      { clientId: 'b', score: 0.4 },
      { clientId: 'c', score: 0.31 },
    ];
    expect(decideFuzzy(candidates)).toEqual({ clientId: null, confidence: 0, outcome: 'unknown', candidates });
  });
});

describe('rule-based category classification', () => {
  const categories: CategoryRow[] = DEFAULT_CATEGORIES.map((category) => ({
    id: category.name,
    name: category.name,
    examplePhrases: category.examplePhrases,
  }));
  const classify = (categoryRaw: string | null, description: string) =>
    classifyByRules({ categoryRaw, description }, categories);

  test('a stated category maps by full name or by one part of a combined name', () => {
    expect(classify('gst', '')).toMatchObject({ categoryId: 'GST', confidence: 0.98, outcome: 'stated' });
    expect(classify('TDS', '')).toMatchObject({ categoryId: 'TDS / TCS', outcome: 'stated' });
  });
  test('stating "Other" is not enough to auto-confirm', () => {
    expect(classify('Other / Uncategorized', '')).toMatchObject({
      categoryId: 'Other / Uncategorized',
      confidence: 0.5,
    });
  });
  test('example phrases classify descriptions as whole words', () => {
    expect(classify(null, 'Filed GSTR-3B for November')).toMatchObject({ categoryId: 'GST', outcome: 'phrase' });
    expect(classify(null, 'Prepared Form 16A certificates')).toMatchObject({ categoryId: 'TDS / TCS' });
    expect(classify(null, 'Updated the pfizer folder')).toMatchObject({ categoryId: null, outcome: 'none' });
  });
  test('phrases from two categories are ambiguous, never guessed', () => {
    expect(classify(null, 'Client meeting about GSTR-1')).toMatchObject({
      categoryId: null,
      outcome: 'ambiguous',
      candidates: ['GST', 'Client Communication and Meetings'],
    });
  });
});
