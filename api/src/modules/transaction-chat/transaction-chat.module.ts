import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../analytics/analytics.module';
import { BankAccountsModule } from '../bank-accounts/bank-accounts.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { ChatActionsService } from './chat-actions.service';
import { ChatTranscriptionService } from './chat-transcription.service';
import { CopilotInsightsService } from './copilot-insights.service';
import { CopilotSessionsService } from './copilot-sessions.service';
import { ExpenseIntentExtractor } from './expense-intent';
import { configuredExpenseExtractor } from './expense-model.provider';
import { SpeechTranscriber } from './speech-transcriber';
import { configuredSpeechTranscriber } from './speech-transcriber.provider';
import { TransactionChatController } from './transaction-chat.controller';
import { TransactionChatService } from './transaction-chat.service';

@Module({
  imports: [TransactionsModule, BankAccountsModule, AnalyticsModule],
  controllers: [TransactionChatController],
  providers: [
    TransactionChatService,
    ChatActionsService,
    ChatTranscriptionService,
    CopilotSessionsService,
    CopilotInsightsService,
    { provide: ExpenseIntentExtractor, useFactory: configuredExpenseExtractor },
    { provide: SpeechTranscriber, useFactory: configuredSpeechTranscriber },
  ],
  exports: [TransactionChatService, CopilotSessionsService, CopilotInsightsService],
})
export class TransactionChatModule {}
