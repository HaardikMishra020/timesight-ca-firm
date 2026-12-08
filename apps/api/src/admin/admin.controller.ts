import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequireRole } from '../auth/auth.decorator';
import { AuthenticatedRequest } from '../auth/auth.guard';
import { mergeCategories, mergeClients, MergeError } from '../clients/merge';
import { DatabaseService } from '../database/database.module';
import { reprocessHttpError } from '../emails/emails.controller';
import { layoutMappingSchema } from '../extraction/sheet-parser';
import { requestReprocess } from '../extraction/reprocess';
import { parseInput } from '../http/parse';
import { ReviewError } from '../review/review-actions';
import { reviewHttpError } from '../review/review.controller';
import {
  addAlias,
  AdminError,
  approveLayout,
  createCategory,
  createEmployee,
  listAliases,
  listCategories,
  listEmployees,
  listPendingLayouts,
  removeAlias,
  updateCategory,
  updateEmployee,
} from './admin-reference';

function adminHttpError(error: unknown): never {
  if (error instanceof ReviewError) reviewHttpError(error);
  if (error instanceof MergeError) {
    if (error.code === 'NOT_FOUND') throw new NotFoundException(error.code);
    if (error.code === 'SAME_RECORD') throw new BadRequestException(error.code);
    throw new ConflictException(error.code);
  }
  if (!(error instanceof AdminError)) throw error;
  switch (error.code) {
    case 'NOT_FOUND':
      throw new NotFoundException(error.code);
    case 'NAME_TAKEN':
    case 'EMAIL_TAKEN':
    case 'ALIAS_TAKEN':
    case 'LAST_ALIAS':
    case 'LAYOUT_APPROVED':
    case 'CATEGORY_MERGED':
      throw new ConflictException(error.code);
    case 'CLIENT_INACTIVE':
      throw new ForbiddenException(error.code);
    default:
      throw new BadRequestException(error.code);
  }
}

const phrases = z.array(z.string().trim().min(1).max(100)).max(50);
const categorySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(500),
    examplePhrases: phrases.default([]),
    sortOrder: z.number().int().min(0).max(100_000).optional(),
  })
  .strict();

const employeeSchema = z.object({ name: z.string().trim().min(1).max(120), email: z.email().trim().max(254) }).strict();

const mergeSchema = z.object({ targetId: z.uuid(), dryRun: z.boolean().default(false) }).strict();

@ApiTags('admin')
@Controller()
@RequireRole('admin')
export class AdminController {
  constructor(private readonly database: DatabaseService) {}

  @Get('categories')
  @ApiOperation({ summary: 'All categories, including inactive and merged, with active entry counts' })
  categories() {
    return listCategories(this.database.pool);
  }

  @Post('categories')
  @ApiOperation({ summary: 'Create a category with description and example phrases' })
  async createCategory(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const input = parseInput(categorySchema, raw);
    return createCategory(this.database.pool, request.user!.id, input).catch(adminHttpError);
  }

  @Patch('categories/:id')
  @ApiOperation({ summary: 'Rename, describe, reorder, deactivate or reactivate a category (audited)' })
  async updateCategory(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(
      categorySchema
        .omit({ examplePhrases: true })
        .partial()
        .extend({ examplePhrases: phrases.optional(), active: z.boolean().optional() })
        .strict()
        .refine((value) => Object.values(value).some((field) => field !== undefined), 'No changes given'),
      raw,
    );
    return updateCategory(this.database.pool, request.user!.id, id, input).catch(adminHttpError);
  }

  @Get('employees')
  @ApiOperation({
    summary: 'All employees, active first, with entry counts and last email; only active senders are read',
  })
  employees() {
    return listEmployees(this.database.pool);
  }

  @Post('employees')
  @ApiOperation({ summary: 'Add an employee; mail from their address is read from the next sync (audited)' })
  async createEmployee(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    return createEmployee(this.database.pool, request.user!.id, parseInput(employeeSchema, raw)).catch(adminHttpError);
  }

  @Patch('employees/:id')
  @ApiOperation({
    summary: 'Rename, change the address of, deactivate or reactivate an employee; entries stay (audited)',
  })
  async updateEmployee(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(
      employeeSchema
        .partial()
        .extend({ active: z.boolean().optional() })
        .strict()
        .refine((value) => Object.values(value).some((field) => field !== undefined), 'No changes given'),
      raw,
    );
    return updateEmployee(this.database.pool, request.user!.id, id, input).catch(adminHttpError);
  }

  @Post('categories/:id/merge')
  @ApiOperation({
    summary: 'Merge this category into another: entries and learning examples move; `dryRun` only counts',
  })
  async mergeCategory(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(mergeSchema, raw);
    return mergeCategories(this.database.pool, request.user!.id, id, input.targetId, input.dryRun).catch(
      adminHttpError,
    );
  }

  @Post('reference/clients/:id/merge')
  @ApiOperation({
    summary: 'Merge this duplicate client into another: entries and aliases move; `dryRun` only counts',
  })
  async mergeClient(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(mergeSchema, raw);
    return mergeClients(this.database.pool, request.user!.id, id, input.targetId, input.dryRun).catch(adminHttpError);
  }

  @Get('reference/clients/:id/aliases')
  @ApiOperation({ summary: 'Aliases of one client and where each came from (seed, admin, learned)' })
  aliases(@Param('id', new ParseUUIDPipe()) id: string) {
    return listAliases(this.database.pool, id);
  }

  @Post('reference/clients/:id/aliases')
  @ApiOperation({ summary: 'Add an alias so that spelling resolves to this client automatically' })
  async addAlias(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(z.object({ alias: z.string().trim().min(1).max(200) }).strict(), raw);
    return addAlias(this.database.pool, request.user!.id, id, input.alias).catch(adminHttpError);
  }

  @Delete('reference/aliases/:aliasId')
  @ApiOperation({ summary: "Remove a wrong alias; a client's last alias cannot be removed" })
  async removeAlias(@Param('aliasId', new ParseUUIDPipe()) aliasId: string, @Req() request: AuthenticatedRequest) {
    return removeAlias(this.database.pool, request.user!.id, aliasId).catch(adminHttpError);
  }

  @Get('layouts/pending')
  @ApiOperation({ summary: 'Spreadsheet layouts waiting for an Admin column mapping' })
  layouts() {
    return listPendingLayouts(this.database.pool);
  }

  @Post('layouts/:id/approve')
  @ApiOperation({
    summary: 'Approve a column mapping; optionally queue the sender emails that failed on this layout',
  })
  async approveLayout(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(
      z.object({ mapping: layoutMappingSchema, reprocess: z.boolean().default(false) }).strict(),
      raw,
    );
    const approved = await approveLayout(this.database.pool, request.user!.id, id, input.mapping).catch(adminHttpError);
    if (!input.reprocess || !approved.waitingEmailIds.length) return { ...approved, queued: [] };
    const queued = await requestReprocess(this.database.pool, request.user!.id, approved.waitingEmailIds).catch(
      reprocessHttpError,
    );
    return { ...approved, queued: queued.queued };
  }
}
