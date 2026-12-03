import { Prisma } from '@prisma/client';
import { Injectable, NotFoundException } from '@nestjs/common';
import { BankAccountsRepository } from 'src/shared/database/repositories/bank-accounts.repository';

@Injectable()
export class ValidateBankAccountOwnershipService {
  constructor(private readonly bankAccountsRepo: BankAccountsRepository) { }

  async validate(userId: string, bankAccountId: string, database?: Prisma.TransactionClient) {
    const isOwner = await this.bankAccountsRepo.findFirst({
      where: {
        id: bankAccountId, userId
      }
    }, database);

    if (!isOwner) {
      throw new NotFoundException('Bank Account not found')
    }
  }
}
