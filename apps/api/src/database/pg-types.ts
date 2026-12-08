import { types } from 'pg';

/** PostgreSQL DATE is a calendar date, not a point in time. Keep it as YYYY-MM-DD. */
export function configurePgTypes(): void {
  types.setTypeParser(types.builtins.DATE, (value) => value);
}
