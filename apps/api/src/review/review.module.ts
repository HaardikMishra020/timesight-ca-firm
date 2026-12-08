import { Module } from '@nestjs/common';
import { EntriesController, ReviewController } from './review.controller';

@Module({ controllers: [ReviewController, EntriesController] })
export class ReviewModule {}
