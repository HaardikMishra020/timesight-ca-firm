import { Body, ConflictException, Controller, Get, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { DatabaseService } from './database/database.module';
import { AuthenticatedRequest } from './auth/auth.guard';
import { RequireRole } from './auth/auth.decorator';
import { parseInput } from './http/parse';
import { createClient } from './clients/create-client';
import { z } from 'zod';

@ApiTags('reference')
@Controller('reference')
export class ReferenceController {
  constructor(private readonly database: DatabaseService) {}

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
}
