import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { DatabaseService } from './database/database.module';
import { AuthenticatedRequest } from './auth/auth.guard';
import { RequireRole } from './auth/auth.decorator';
import { parseInput } from './http/parse';
import { createClient } from './clients/create-client';
import { setClientTaxIds, TaxIdError } from './clients/client-tax-ids';
import { ClientImportError, importClients } from './clients/import-clients';
import { EnvelopeService } from './security/envelope';
import { z } from 'zod';

@ApiTags('reference')
@Controller('reference')
export class ReferenceController {
  constructor(
    private readonly database: DatabaseService,
    private readonly envelope: EnvelopeService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Active clients, categories and employees for review and filters' })
  async list() {
    const [clients, categories, employees] = await Promise.all([
      this.database.pool.query(`SELECT id,canonical_name AS name FROM clients
        WHERE active = true AND merged_into_id IS NULL ORDER BY canonical_name`),
      this.database.pool.query(`SELECT id,name FROM categories
        WHERE active = true AND merged_into_id IS NULL ORDER BY sort_order,name`),
      this.database.pool.query(`SELECT id,name FROM employees WHERE active = true ORDER BY name`),
    ]);
    return { clients: clients.rows, categories: categories.rows, employees: employees.rows };
  }

  @Post('clients')
  @RequireRole('admin')
  @ApiOperation({ summary: 'Create a client and its exact-match alias with audit history' })
  async createClient(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const input = parseInput(z.object({ name: z.string().trim().min(1).max(200) }).strict(), raw);
    try {
      return await createClient(this.database.pool, input.name, request.user!.id);
    } catch (error) {
      if (error instanceof Error && error.message === 'Client name already exists') {
        throw new ConflictException(error.message);
      }
      throw error;
    }
  }

  @Post('clients/import')
  @RequireRole('admin')
  @ApiOperation({
    summary: 'Seed clients from CSV text (name, optional code, PAN, GSTIN); reports created and skipped rows',
  })
  async importClients(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const input = parseInput(z.object({ csv: z.string().min(1).max(1_000_000) }).strict(), raw);
    try {
      return await importClients(this.database.pool, this.envelope, request.user!.id, Buffer.from(input.csv, 'utf8'));
    } catch (error) {
      if (!(error instanceof ClientImportError)) throw error;
      if (error.code === 'ADMIN_REQUIRED') throw new ForbiddenException('Admin role required');
      throw new BadRequestException(error.code);
    }
  }

  @Put('clients/:id/tax-ids')
  @RequireRole('admin')
  @ApiOperation({ summary: 'Set or clear encrypted client PAN/GSTIN; the response reports only whether each is set' })
  async setTaxIds(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(
      z
        .object({ pan: z.string().max(20).nullable().optional(), gstin: z.string().max(20).nullable().optional() })
        .strict(),
      raw,
    );
    try {
      return await setClientTaxIds(this.database.pool, this.envelope, id, request.user!.id, input);
    } catch (error) {
      if (!(error instanceof TaxIdError)) throw error;
      if (error.code === 'CLIENT_NOT_FOUND') throw new NotFoundException('Client not found');
      if (error.code === 'ADMIN_REQUIRED') throw new ForbiddenException('Admin role required');
      throw new BadRequestException(error.code === 'INVALID_PAN' ? 'Invalid PAN format' : 'Invalid GSTIN format');
    }
  }
}
