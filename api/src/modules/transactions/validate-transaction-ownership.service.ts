import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { TransactionsRepository } from 'src/shared/database/repositories/transactions.repository';

@Injectable()
export class ValidateTransactionOwnershipService {
  constructor(private readonly transactionsRepo: TransactionsRepository) { }

  async validate(userId: string, transactionId: string, database?: Prisma.TransactionClient) {
    const isOwner = await this.transactionsRepo.findFirst({
      where: {
        id: transactionId, userId
      }
    }, database);

    if (!isOwner) {
      throw new NotFoundException('Transaction not found')
    }
  }
}
