import { Module } from '@nestjs/common';
import { TransactionsModule } from '../transactions/transactions.module';
import { BankAccountsModule } from '../bank-accounts/bank-accounts.module';
import { ChatActionsService } from './chat-actions.service';
import { ExpenseIntentExtractor } from './expense-intent';
import { configuredExpenseExtractor } from './expense-model.provider';
import { TransactionChatController } from './transaction-chat.controller';
import { TransactionChatService } from './transaction-chat.service';

@Module({
  imports: [TransactionsModule, BankAccountsModule],
  controllers: [TransactionChatController],
  providers: [
    TransactionChatService,
    ChatActionsService,
    { provide: ExpenseIntentExtractor, useFactory: configuredExpenseExtractor },
  ],
})
export class TransactionChatModule {}
