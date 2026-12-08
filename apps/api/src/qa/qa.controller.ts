import { Body, Controller, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AuthenticatedRequest } from '../auth/auth.guard';
import { parseInput } from '../http/parse';
import { MAX_QUESTION_CHARS, qaPlanSchema } from './plan';
import { QaService } from './qa.service';

const askSchema = z
  .object({
    question: z.string().trim().min(3).max(MAX_QUESTION_CHARS),
    // A plan from an earlier clarification answer: validated exactly like the model's output.
    plan: qaPlanSchema.optional(),
    choices: z
      .object({ client: z.uuid().optional(), employee: z.uuid().optional(), category: z.uuid().optional() })
      .strict()
      .optional(),
  })
  .strict();

@ApiTags('qa')
@Controller('qa')
export class QaController {
  constructor(private readonly qa: QaService) {}

  @Post('ask')
  @ApiOperation({
    summary: 'Answer a question about hours: direct answer, supporting rows, filters applied and source entry IDs',
  })
  ask(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    return this.qa.ask(request.user!.id, parseInput(askSchema, raw));
  }
}
