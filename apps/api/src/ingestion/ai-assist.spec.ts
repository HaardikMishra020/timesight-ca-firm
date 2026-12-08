import { insideRange } from '../ai/tasks';
import { isRelativeDate, relativeDate } from '../domain/dates';
import { currentMessage, parseTextBody } from '../extraction/text-parser';
import { tiedOnWords } from './ai-assist';

describe('relative work dates', () => {
  // 8 Dec 2026 is a Tuesday.
  const sent = '2026-12-08';
  test.each([
    ['today', '2026-12-08'],
    ['Today.', '2026-12-08'],
    ['this afternoon', '2026-12-08'],
    ['yesterday', '2026-12-07'],
    ['day before yesterday', '2026-12-06'],
    ['3 days ago', '2026-12-05'],
    ['two days ago', '2026-12-06'],
    ['tomorrow', '2026-12-09'],
    ['Monday', '2026-12-07'],
    ['on Tuesday', '2026-12-08'],
    ['last Tuesday', '2026-12-01'],
    ['last Fri', '2026-12-04'],
    ['tues', '2026-12-08'],
    ['next Monday', '2026-12-14'],
  ])('"%s" sent on Tue 8 Dec is %s', (text, expected) => {
    expect(relativeDate(text, sent)).toBe(expected);
  });

  test('anything else is not a relative date', () => {
    for (const text of ['07/12/2026', 'monkey', 'Mondays', 'the busy season', 'last Diwali', '']) {
      expect(isRelativeDate(text)).toBe(false);
    }
  });

  test('line-format emails keep a relative date for the sent date instead of calling it invalid', () => {
    const [line] = parseTextBody('Mehta Traders | GST return | 2h | yesterday');
    expect(line).toMatchObject({ workDate: null, dateInvalid: false, relativeDate: 'yesterday' });
    const [bad] = parseTextBody('Mehta Traders | GST return | 2h | someday');
    expect(bad).toMatchObject({ workDate: null, dateInvalid: true });
  });
});

describe('free-form email text', () => {
  test('only the new part of a reply is read, including Gmail headers wrapped onto two lines', () => {
    const body = [
      '1h Mehta call',
      '',
      'On Mon, 5 Oct 2026 at 18:02, Parth <',
      'parth@example.test> wrote:',
      '> 3h Gupta',
    ];
    expect(currentMessage(body.join('\n'))).toBe('1h Mehta call');
    expect(currentMessage('2h Sharma\n-----Original Message-----\n3h Gupta')).toBe('2h Sharma');
    expect(currentMessage('2h Sharma\n> quoted\nThen 1h Gupta')).toBe('2h Sharma\nThen 1h Gupta');
  });

  test('a duration inside a range is detected, a single duration is not', () => {
    expect(insideRange('approx 2-3 hours on mehta', '3 hours')).toBe(true);
    expect(insideRange('2 to 3 hrs on mehta', '3 hrs')).toBe(true);
    expect(insideRange('2h on mehta, then 3 hours on gupta', '3 hours')).toBe(false);
    expect(insideRange('about 45 mins on mehta', '45 mins')).toBe(false);
  });
});

describe('client candidates', () => {
  const candidate = (name: string) => ({ id: name, name });
  test('a name whose words fit two clients equally is a tie for a person to settle', () => {
    expect(tiedOnWords('Patel', [candidate('Patel Sons'), candidate('Patel Traders')])).toBe(true);
    expect(tiedOnWords("Sharma ji's firm", [candidate('Sharma & Sons'), candidate('Sharma Traders')])).toBe(true);
    expect(tiedOnWords('Patel Sons', [candidate('Patel Sons'), candidate('Patel Traders')])).toBe(false);
    expect(tiedOnWords('Mehta', [candidate('Mehta Traders'), candidate('Gupta Associates')])).toBe(false);
    // Initials carry no words, so the AI may still consider them.
    expect(tiedOnWords('MT', [candidate('Mehta Traders'), candidate('Mehta Textiles')])).toBe(false);
  });
});
