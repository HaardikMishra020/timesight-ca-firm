import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type DefaultCategory = { name: string; description: string; examplePhrases: string[] };

/**
 * Starter categories from PRD Appendix A. Seeded by `seed-categories`, not by a migration, so the
 * Admin owns every later edit. Phrases are matched as whole words against the work description.
 */
export const DEFAULT_CATEGORIES: DefaultCategory[] = [
  {
    name: 'GST',
    description: 'GST registration, return preparation and filing, reconciliation and notices',
    examplePhrases: [
      'GST',
      'GSTR-1',
      'GSTR-3B',
      'GSTR-9',
      'GSTR-9C',
      'ITC reconciliation',
      'GST return',
      'GST registration',
    ],
  },
  {
    name: 'Income Tax Filing',
    description: 'Income tax returns for individuals, firms and companies, and tax computation',
    examplePhrases: ['ITR', 'ITR-1', 'ITR-3', 'ITR-4', 'ITR-6', 'income tax return', 'income tax computation'],
  },
  {
    name: 'TDS / TCS',
    description: 'TDS and TCS computation, returns, challans and certificates',
    examplePhrases: ['TDS', 'TCS', '24Q', '26Q', '27Q', 'Form 16', 'Form 16A', 'TDS return', 'TDS challan'],
  },
  {
    name: 'Audit',
    description: 'Statutory, tax, internal and stock audits',
    examplePhrases: ['3CD', 'tax audit', 'statutory audit', 'internal audit', 'stock audit', 'balance sheet audit'],
  },
  {
    name: 'Accounting and Bookkeeping',
    description: 'Data entry, reconciliation, ledger scrutiny and MIS',
    examplePhrases: ['data entry', 'bookkeeping', 'ledger scrutiny', 'bank reconciliation', 'MIS', 'Tally entry'],
  },
  {
    name: 'ROC / Company Law Compliance',
    description: 'Annual filing, director KYC, incorporation and company changes',
    examplePhrases: ['AOC-4', 'MGT-7', 'DIR-3 KYC', 'ROC filing', 'ROC', 'incorporation', 'annual filing'],
  },
  {
    name: 'Tax Notices and Litigation',
    description: 'Scrutiny, assessments, appeals and notice replies',
    examplePhrases: ['scrutiny', 'assessment', 'appeal', 'notice reply', 'show cause notice'],
  },
  {
    name: 'Advisory and Consulting',
    description: 'Tax planning, structuring, project reports and valuation',
    examplePhrases: ['tax planning', 'structuring', 'project report', 'valuation', 'advisory'],
  },
  {
    name: 'Payroll and Compliance',
    description: 'PF/ESI and salary processing',
    examplePhrases: ['PF', 'ESI', 'payroll', 'salary processing', 'PF return', 'ESI return'],
  },
  {
    name: 'Registrations and Licenses',
    description: 'PAN, TAN, MSME, FSSAI, IEC and similar registrations',
    examplePhrases: ['PAN application', 'TAN', 'MSME', 'Udyam', 'FSSAI', 'IEC'],
  },
  {
    name: 'Client Communication and Meetings',
    description: 'Calls, meetings and document collection',
    examplePhrases: ['client call', 'client meeting', 'meeting', 'document collection', 'call with client'],
  },
  {
    name: 'Internal / Non-client',
    description: 'Training, administration and firm work',
    examplePhrases: ['training', 'internal work', 'firm work', 'office admin'],
  },
  {
    name: 'Other / Uncategorized',
    description: 'Catch-all; low-confidence work goes to review instead of landing here silently',
    examplePhrases: [],
  },
];

/** Inserts missing defaults; existing categories (by name) are never changed. */
export async function seedDefaultCategories(db: Pool | PoolClient) {
  let created = 0;
  for (const [index, category] of DEFAULT_CATEGORIES.entries()) {
    const result = await db.query(
      `INSERT INTO categories(id,name,description,example_phrases,sort_order)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT(name) DO NOTHING`,
      [randomUUID(), category.name, category.description, JSON.stringify(category.examplePhrases), (index + 1) * 10],
    );
    created += result.rowCount ?? 0;
  }
  return { created, total: DEFAULT_CATEGORIES.length };
}
