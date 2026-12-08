export type Confidence = { client: number; category: number; hours: number };
export type ConfirmationDecision = { status: 'confirmed' | 'needs_review'; overall: number; reasons: string[] };

export function decideConfirmation(input: {
  confidence: Confidence;
  threshold: number;
  minutes: number | null;
  clientId: string | null;
  categoryId: string | null;
  workDate: string | null;
  employeeDayMinutes?: number;
  sentDateInferred?: boolean;
  /** Content had a date that could not be read; distinct from an absent date. */
  dateInvalid?: boolean;
  /** Several clients matched about equally well; distinct from a client never seen before. */
  clientAmbiguous?: boolean;
  todayDate?: string;
}): ConfirmationDecision {
  if (input.threshold < 0 || input.threshold > 1) throw new Error('Invalid threshold');
  const overall = Math.min(input.confidence.client, input.confidence.category, input.confidence.hours);
  if (![overall, ...Object.values(input.confidence)].every((score) => score >= 0 && score <= 1)) {
    throw new Error('Invalid confidence');
  }
  const reasons: string[] = [];
  if (!input.clientId) reasons.push(input.clientAmbiguous ? 'ambiguous_client' : 'unknown_client');
  if (!input.categoryId) reasons.push('uncertain_category');
  if (input.minutes === null || input.minutes <= 0 || input.minutes > 960) reasons.push('invalid_hours');
  if (input.dateInvalid) reasons.push('invalid_date');
  else if (!input.workDate) reasons.push('missing_date');
  if (input.workDate && input.todayDate && input.workDate > input.todayDate) reasons.push('future_date');
  if ((input.employeeDayMinutes ?? 0) > 720) reasons.push('unusual_day_total');
  if (overall < input.threshold) reasons.push('low_confidence');
  // The firm's accepted sent-date fallback does not create a review reason.
  return { status: reasons.length ? 'needs_review' : 'confirmed', overall, reasons };
}
