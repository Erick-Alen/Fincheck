import { Module } from '@nestjs/common';
import { TransactionsModule } from '../transactions/transactions.module';
import { ExpenseIntentExtractor } from './expense-intent';
import { configuredExpenseExtractor } from './expense-model.provider';
import { TransactionChatController } from './transaction-chat.controller';
import { TransactionChatService } from './transaction-chat.service';

@Module({
  imports: [TransactionsModule],
  controllers: [TransactionChatController],
  providers: [
    TransactionChatService,
    { provide: ExpenseIntentExtractor, useFactory: configuredExpenseExtractor },
  ],
})
export class TransactionChatModule {}
