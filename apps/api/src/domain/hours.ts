/** Parse an entered duration without floating-point arithmetic in persisted totals. */
export function parseMinutes(raw: string): number | null {
  const value = raw.trim().toLowerCase().replace(/,/g, '');
  let minutes: number | null = null;

  const clock = /^(\d{1,2}):(\d{2})$/.exec(value);
  const hoursAndMinutes = /^(\d+)\s*(?:h|hr|hrs|hour|hours)\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes))?$/.exec(value);
  const onlyMinutes = /^(\d+)\s*(?:m|min|mins|minute|minutes)$/.exec(value);
  const decimalHours = /^(\d+)(?:\.(\d{1,2}))?\s*(?:h|hr|hrs|hour|hours)?$/.exec(value);

  if (clock) {
    const remainder = Number(clock[2]);
    if (remainder >= 60) return null;
    minutes = Number(clock[1]) * 60 + remainder;
  } else if (hoursAndMinutes) {
    const remainder = Number(hoursAndMinutes[2] ?? 0);
    if (remainder >= 60) return null;
    minutes = Number(hoursAndMinutes[1]) * 60 + remainder;
  } else if (onlyMinutes) {
    minutes = Number(onlyMinutes[1]);
  } else if (decimalHours) {
    const whole = Number(decimalHours[1]);
    const decimal = decimalHours[2] ?? '';
    const fractionalMinutes = decimal === '' ? 0 : Math.round(Number(decimal.padEnd(2, '0')) * 60 / 100);
    minutes = whole * 60 + fractionalMinutes;
  }

  return minutes !== null && Number.isSafeInteger(minutes) && minutes > 0 && minutes <= 960
    ? minutes : null;
}

