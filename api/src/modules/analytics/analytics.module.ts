import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';
import { BudgetsController } from './budgets.controller';
import { BudgetsService } from './budgets.service';

@Module({
  controllers: [AnalyticsController, BudgetsController],
  providers: [AnalyticsService, BudgetsService],
  exports: [AnalyticsService, BudgetsService],
})
export class AnalyticsModule {}
