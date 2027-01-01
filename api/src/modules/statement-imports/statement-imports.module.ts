import { Module } from '@nestjs/common';
import { StatementImportProcessor } from './statement-import.processor';
import { StatementImportsController } from './statement-imports.controller';
import { StatementImportsService } from './statement-imports.service';

@Module({
  controllers: [StatementImportsController],
  providers: [StatementImportProcessor, StatementImportsService],
  exports: [StatementImportsService, StatementImportProcessor],
})
export class StatementImportsModule {}
