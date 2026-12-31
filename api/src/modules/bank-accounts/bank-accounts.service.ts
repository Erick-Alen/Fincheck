import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { CreateBankAccountDto } from './dto/create-bank-account.dto';
import { UpdateBankAccountDto } from './dto/update-bank-account.dto';
import { BankAccountsRepository } from 'src/shared/database/repositories/bank-accounts.repository';
import { AuditLogService } from '../audit-log/audit-log.service';
import { ValidateBankAccountOwnershipService } from './validate-bank-account-ownership.service';

@Injectable()
export class BankAccountsService {
  constructor(
    private readonly bankAccountsRepo: BankAccountsRepository,
    private readonly validateBankAccountOwnershipService: ValidateBankAccountOwnershipService,
    private readonly auditLog: AuditLogService,
  ) { }
  async create(userId: string, createBankAccountDto: CreateBankAccountDto, database?: Prisma.TransactionClient) {
    const { color, initialBalance, name, type } = createBankAccountDto;
    const created = await this.bankAccountsRepo.create({
      data: {
        userId,
        name,
        initialBalance,
        color,
        type,
      }
    }, database);
    await this.auditLog.record(
      {
        userId,
        action: 'BANK_ACCOUNT_CREATED',
        outcome: 'SUCCESS',
        resourceType: 'bank_account',
        resourceId: created.id,
        metadata: { bankAccountType: created.type },
      },
      database,
    );
    return created;
  }

  async findAllByUserId(userId: string) {
    const bankAccounts = await this.bankAccountsRepo.findMany({
      where: {
        userId
      },
      include: {
        // user: true,
        transactions: {
          select: {
            type: true,
            value: true
          }
        }
      }
    });

    return bankAccounts.map(({ transactions, ...bankAccount }) => {
      const totalTransactions = transactions.reduce((acc, transaction) => (
        transaction.type === 'INCOME' ? acc + transaction.value : acc - transaction.value
      ), 0)

      const currentBalance = bankAccount.initialBalance + totalTransactions;

      return  {
          ...bankAccount,
          currentBalance,
          // transactions
        }
      })
  }

  // findOne(id: number) {
  //   return `This action returns a #${id} bankAccount`;
  // }

  async update(userId: string, bankAccountId: string, updateBankAccountDto: UpdateBankAccountDto, database?: Prisma.TransactionClient) {
    await this.validateBankAccountOwnershipService.validate(userId, bankAccountId, database)


    const { color, initialBalance, name, type } = updateBankAccountDto;

    const updated = await this.bankAccountsRepo.update({
      where: {
        id: bankAccountId
      },
      data: {
        color,
        initialBalance,
        name,
        type
      }
    }, database);
    await this.auditLog.record(
      {
        userId,
        action: 'BANK_ACCOUNT_UPDATED',
        outcome: 'SUCCESS',
        resourceType: 'bank_account',
        resourceId: bankAccountId,
        metadata: { bankAccountType: updated.type },
      },
      database,
    );
    return updated;
  }

  async remove(userId: string, bankAccountId: string, database?: Prisma.TransactionClient) {
    await this.validateBankAccountOwnershipService.validate(userId, bankAccountId, database)


    await this.bankAccountsRepo.delete({
      where: {
        id: bankAccountId
      }
    }, database);
    await this.auditLog.record(
      {
        userId,
        action: 'BANK_ACCOUNT_DELETED',
        outcome: 'SUCCESS',
        resourceType: 'bank_account',
        resourceId: bankAccountId,
      },
      database,
    );
  }


}
