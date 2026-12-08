/**
 * Post-check for AI prose (PRD 6.7 step 5): every number in the text must already be in the
 * facts the model was given. Prose that introduces a number is rejected, so AI never supplies
 * a figure of its own.
 */
const NUMBER = /\d+(?:[.,]\d+)*/g;

/** Canonical form: no thousands separators, no trailing decimal zeros ("1,234.50" -> "1234.5"). */
export function canonicalNumber(text: string) {
  return String(Number(text.replace(/,(?=\d{3}\b)/g, '').replace(/,/g, '.')));
}

export function numbersIn(text: string): string[] {
  return (text.match(NUMBER) ?? []).map(canonicalNumber);
}

/** The ways a minutes figure may be written: minutes, and hours to 0, 1 or 2 decimals. */
export function minuteForms(minutes: number): string[] {
  const hours = minutes / 60;
  return [minutes, hours, Math.round(hours), Number(hours.toFixed(1)), Number(hours.toFixed(2))].map(String);
}

const HOUR_UNIT = /^(h|hr|hrs|hour|hours)$/i;
const DURATION = /(\d+(?:[.,]\d+)*)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/gi;

/**
 * Durations written with a unit must match a figure in that unit: "135 hours" is rejected when
 * 135 is a minutes figure, even though the bare number 135 is in the facts. Returns the offending
 * phrases.
 */
export function durationMismatches(text: string, minuteFigures: Iterable<number>): string[] {
  const hours = new Set<string>();
  const minutes = new Set<string>();
  for (const figure of minuteFigures) {
    minutes.add(String(figure));
    minuteForms(figure)
      .slice(1)
      .forEach((form) => hours.add(form));
  }
  return [...text.matchAll(DURATION)]
    .filter(([, number, unit]) => !(HOUR_UNIT.test(unit!) ? hours : minutes).has(canonicalNumber(number!)))
    .map(([phrase]) => phrase);
}

/** Every number written in some text (labels, dates, names) is allowed back as-is. */
export function allowNumbersFrom(allowed: Set<string>, ...texts: Array<string | null | undefined>) {
  for (const text of texts) if (text) for (const number of numbersIn(text)) allowed.add(number);
}

export function unknownNumbers(text: string, allowed: Set<string>) {
  return numbersIn(text).filter((number) => !allowed.has(number));
}
