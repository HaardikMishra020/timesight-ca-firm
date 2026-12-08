const legalSuffix = /\b(?:private|pvt|limited|ltd|llp|incorporated|inc)\b/g;

/** Deterministic key for exact alias matching; fuzzy review remains separate. */
export function normalizeClientName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(legalSuffix, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export type ClientAlias = { clientId: string; normalizedText: string };

export function resolveExactAlias(rawName: string, aliases: ClientAlias[]): string | null {
  const normalized = normalizeClientName(rawName);
  return aliases.find((alias) => alias.normalizedText === normalized)?.clientId ?? null;
}
