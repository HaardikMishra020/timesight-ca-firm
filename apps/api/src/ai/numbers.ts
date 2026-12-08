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

/** Every number written in some text (labels, dates, names) is allowed back as-is. */
export function allowNumbersFrom(allowed: Set<string>, ...texts: Array<string | null | undefined>) {
  for (const text of texts) if (text) for (const number of numbersIn(text)) allowed.add(number);
}

export function unknownNumbers(text: string, allowed: Set<string>) {
  return numbersIn(text).filter((number) => !allowed.has(number));
}
