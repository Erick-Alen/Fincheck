import { Module } from '@nestjs/common';
import { TransactionsModule } from '../transactions/transactions.module';
import { BankAccountsModule } from '../bank-accounts/bank-accounts.module';
import { ChatActionsService } from './chat-actions.service';
import { ChatTranscriptionService } from './chat-transcription.service';
import { ExpenseIntentExtractor } from './expense-intent';
import { configuredExpenseExtractor } from './expense-model.provider';
import { SpeechTranscriber } from './speech-transcriber';
import { configuredSpeechTranscriber } from './speech-transcriber.provider';
import { TransactionChatController } from './transaction-chat.controller';
import { TransactionChatService } from './transaction-chat.service';

@Module({
  imports: [TransactionsModule, BankAccountsModule],
  controllers: [TransactionChatController],
  providers: [
    TransactionChatService,
    ChatActionsService,
    ChatTranscriptionService,
    { provide: ExpenseIntentExtractor, useFactory: configuredExpenseExtractor },
    { provide: SpeechTranscriber, useFactory: configuredSpeechTranscriber },
  ],
})
export class TransactionChatModule {}
