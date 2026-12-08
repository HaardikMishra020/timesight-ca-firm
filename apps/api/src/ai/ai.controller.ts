import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequireRole } from '../auth/auth.decorator';
import { AuthenticatedRequest } from '../auth/auth.guard';
import { DatabaseService } from '../database/database.module';
import { parseInput } from '../http/parse';
import { EnvelopeService } from '../security/envelope';
import { AiConnections, ConnectionError, PROVIDER_TYPES } from './connections';
import { AI_PROVIDER_FACTORIES, ROUTABLE_TASKS, type AiProviderFactories } from './provider';

function connectionHttpError(error: unknown): never {
  if (!(error instanceof ConnectionError)) throw error;
  if (error.code === 'NOT_FOUND') throw new NotFoundException(error.code);
  if (error.code === 'ENCRYPTION_NOT_CONFIGURED') throw new ServiceUnavailableException(error.code);
  if (error.code === 'CONNECTION_IN_USE' || error.code === 'NO_WORKING_CONNECTION') {
    throw new ConflictException(error.code);
  }
  throw new BadRequestException(error.code);
}

/** Keys: printable, no whitespace. Never echoed back, logged or placed in an error message. */
const apiKey = z.string().regex(/^\S{8,512}$/, 'Invalid API key format');
const model = z.string().trim().min(1).max(200);
const money = z.number().min(0).max(1_000_000).nullable();

const createSchema = z
  .object({
    providerType: z.string().trim().min(1).max(50),
    displayName: z.string().trim().min(1).max(120),
    apiKey: apiKey.optional(),
    baseUrl: z.string().trim().max(500).optional(),
    defaultModel: model.optional(),
  })
  .strict();
const updateSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    apiKey: apiKey.optional(),
    baseUrl: z.string().trim().max(500).nullable().optional(),
    defaultModel: model.nullable().optional(),
    paused: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((field) => field !== undefined), 'No changes given');
const settingsSchema = z
  .object({
    routingMode: z.enum(['single', 'per_task']),
    singleConnectionId: z.uuid().nullable().default(null),
    singleModel: model.nullable().default(null),
    budgetDailyUsd: money.default(null),
    budgetMonthlyUsd: money.default(null),
    hardStop: z.boolean().default(false),
  })
  .strict();
const routeSchema = z
  .object({
    connectionId: z.uuid(),
    model,
    fallbackConnectionId: z.uuid().nullable().default(null),
    fallbackModel: model.nullable().default(null),
  })
  .strict();
const priceSchema = z
  .object({
    providerType: z.string().trim().min(1).max(50),
    model,
    inputUsdPerMillion: z.number().min(0).max(100_000),
    outputUsdPerMillion: z.number().min(0).max(100_000),
  })
  .strict();
const usageSchema = z
  .object({ from: z.iso.date(), toExclusive: z.iso.date() })
  .strict()
  .refine((value) => value.from < value.toExclusive, 'from must precede toExclusive');
const task = z.enum(ROUTABLE_TASKS);

/**
 * AI provider settings (PRD 6.8). Admin only (B-12). Responses carry the last four characters of
 * a key at most; configuration changes are audited without key material.
 */
@ApiTags('ai')
@Controller('ai')
@RequireRole('admin')
export class AiController {
  private readonly connections: AiConnections;

  constructor(
    database: DatabaseService,
    envelope: EnvelopeService,
    @Inject(AI_PROVIDER_FACTORIES) private readonly factories: AiProviderFactories,
  ) {
    this.connections = new AiConnections(database.pool, envelope, factories);
  }

  @Get('providers')
  @ApiOperation({ summary: 'Provider types an Admin may add, and which have an adapter installed' })
  providers() {
    const types = new Set<string>([...PROVIDER_TYPES, ...this.factories.keys()]);
    return [...types].map((type) => ({ type, available: this.factories.has(type) }));
  }

  @Get('connections')
  @ApiOperation({ summary: 'Connections with key last four, status, last test result and where each is routed' })
  list() {
    return this.connections.list();
  }

  @Post('connections')
  @ApiOperation({ summary: 'Add a connection; the key is encrypted, then the connection is tested' })
  create(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    return this.connections.create(request.user!.id, parseInput(createSchema, raw)).catch(connectionHttpError);
  }

  @Patch('connections/:id')
  @ApiOperation({ summary: 'Rename, replace the key, change URL or model, or pause; changes are re-tested' })
  update(@Param('id', new ParseUUIDPipe()) id: string, @Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    return this.connections.update(request.user!.id, id, parseInput(updateSchema, raw)).catch(connectionHttpError);
  }

  @Post('connections/:id/test')
  @ApiOperation({ summary: 'Test connection: one minimal structured call and a capability check' })
  test(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthenticatedRequest) {
    return this.connections.test(request.user!.id, id).catch(connectionHttpError);
  }

  @Delete('connections/:id')
  @ApiOperation({ summary: 'Delete a connection: the stored key is wiped; refused while it is routed' })
  remove(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthenticatedRequest) {
    return this.connections.remove(request.user!.id, id).catch(connectionHttpError);
  }

  @Get('settings')
  @ApiOperation({ summary: 'Routing mode, single connection, per-task routes and budget' })
  settings() {
    return this.connections.settings();
  }

  @Put('settings')
  @ApiOperation({ summary: 'Set routing mode and budget; a connection must have passed its test' })
  saveSettings(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    return this.connections.saveSettings(request.user!.id, parseInput(settingsSchema, raw)).catch(connectionHttpError);
  }

  @Put('routes/:task')
  @ApiOperation({ summary: 'Route one task to a connection and model, with an optional fallback' })
  saveRoute(@Param('task') rawTask: string, @Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    return this.connections
      .saveRoute(request.user!.id, parseInput(task, rawTask), parseInput(routeSchema, raw))
      .catch(connectionHttpError);
  }

  @Delete('routes/:task')
  @ApiOperation({ summary: 'Remove the route for one task' })
  removeRoute(@Param('task') rawTask: string, @Req() request: AuthenticatedRequest) {
    return this.connections.removeRoute(request.user!.id, parseInput(task, rawTask)).catch(connectionHttpError);
  }

  @Get('prices')
  @ApiOperation({ summary: 'Model price table used to estimate cost when a provider reports none' })
  prices() {
    return this.connections.prices();
  }

  @Put('prices')
  @ApiOperation({ summary: 'Set the price per million input and output tokens for one model' })
  savePrice(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    return this.connections.savePrice(request.user!.id, parseInput(priceSchema, raw)).catch(connectionHttpError);
  }

  @Delete('prices/:providerType/:model')
  @ApiOperation({ summary: 'Remove one model price' })
  removePrice(
    @Param('providerType') providerType: string,
    @Param('model') modelName: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.connections.removePrice(request.user!.id, providerType, modelName).catch(connectionHttpError);
  }

  @Get('usage')
  @ApiOperation({ summary: 'Calls, outcomes, tokens and estimated cost per task, provider and model' })
  usage(@Query() raw: unknown) {
    const range = parseInput(usageSchema, raw);
    return this.connections.usage({ from: new Date(range.from), toExclusive: new Date(range.toExclusive) });
  }

  @Get('status')
  @ApiOperation({ summary: 'Pause state, budget alert, broken connections and emails waiting on AI' })
  status() {
    return this.connections.status();
  }

  @Post('resume')
  @ApiOperation({ summary: 'Resume paused AI work and release waiting emails' })
  resume(@Req() request: AuthenticatedRequest) {
    return this.connections.resume(request.user!.id).catch(connectionHttpError);
  }
}
