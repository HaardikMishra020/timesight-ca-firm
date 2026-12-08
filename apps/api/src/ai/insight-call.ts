import type { Pool } from 'pg';
import { withTransaction } from '../review/review-actions';
import { AiGatewayError, writeUsage, type AiCallSpec, type AiGateway, type AiUsageRecord } from './ai-gateway';
import { markRejectedKeys } from './pause';

export type InsightResult<T> =
  { status: 'ok'; data: T; providerType: string; model: string } | { status: 'unavailable'; code: string };

/**
 * One AI call for Q&A or summaries: never throws for provider trouble, always logs usage (so it
 * counts against the budget) and flags a rejected key. Nothing here touches entries or reports.
 */
export async function callInsight<T>(gateway: AiGateway, pool: Pool, spec: AiCallSpec<T>): Promise<InsightResult<T>> {
  const usage: AiUsageRecord[] = [];
  try {
    const result = await gateway.call(spec, usage);
    if (result.status === 'unavailable') return result;
    return { status: 'ok', data: result.data, providerType: result.providerType, model: result.model };
  } catch (error) {
    if (error instanceof AiGatewayError) return { status: 'unavailable', code: error.code };
    throw error;
  } finally {
    if (usage.length) {
      await withTransaction(pool, (client) => writeUsage(client, usage, null));
      await markRejectedKeys(pool, usage).catch(() => undefined);
    }
  }
}
