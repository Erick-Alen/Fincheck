import { calendarFormatter, startOfLocalDay } from 'src/shared/dates/local-calendar';
import { Prisma } from '@prisma/client';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import { TransactionsRepository } from 'src/shared/database/repositories/transactions.repository';
import { ValidateBankAccountOwnershipService } from '../bank-accounts/validate-bank-account-ownership.service';
import { ValidateCategoryOwnershipService } from '../categories/validate-category-ownership.service';
import { ValidateTransactionOwnershipService } from './validate-transaction-ownership.service';
import { filter } from 'rxjs';
import { TransactionType } from './entities/Transaction';
import { categoryLabel } from '../categories/default-categories';
import { AuditLogService } from '../audit-log/audit-log.service';

@Injectable()
export class TransactionsService {
  constructor(
    private readonly transactionsRepo: TransactionsRepository,
    private readonly validateBankAccountOwnershipService: ValidateBankAccountOwnershipService,
    private readonly validateCategoryOwnershipService: ValidateCategoryOwnershipService,
    private readonly validateTransactionOwnershipService: ValidateTransactionOwnershipService,
    private readonly auditLog: AuditLogService,
  ) { }
  async create(userId: string, createTransactionDto: CreateTransactionDto, database?: Prisma.TransactionClient) {
    const { bankAccountId, categoryId, name, value, type, date } = createTransactionDto
    await this.validateEntitiesOwnership({ userId, bankAccountId, categoryId, database })
    const created = await this.transactionsRepo.create({
      data: {
        userId, bankAccountId, categoryId, name, value, type, date
      }
    }, database);
    await this.auditLog.record(
      {
        userId,
        action: 'TRANSACTION_CREATED',
        outcome: 'SUCCESS',
        resourceType: 'transaction',
        resourceId: created.id,
        metadata: { transactionType: created.type },
      },
      database,
    );
    return created;
  }

  async findAllByUserId(userId: string, filters: { month: number, year: number, bankAccountId?: string, type: TransactionType, timeZone?: string }) {

    const utcMonthStart = new Date(Date.UTC(filters.year, filters.month));
    const utcNextMonth = new Date(Date.UTC(filters.year, filters.month + 1));
    const monthStart = filters.timeZone ? startOfLocalDay(utcMonthStart.toISOString().slice(0, 10), calendarFormatter(filters.timeZone)) : utcMonthStart;
    const nextMonth = filters.timeZone ? startOfLocalDay(utcNextMonth.toISOString().slice(0, 10), calendarFormatter(filters.timeZone)) : utcNextMonth;
    const transactions = await this.transactionsRepo.findMany({
      where: {
        userId,
        bankAccountId: filters.bankAccountId,
        type: filters.type,
        date: {
          gte: monthStart,
          lt: nextMonth
        }
      },
      include: {
        category: {
          select: {
            id: true,
            name: true,
            icon: true,
          }
        }
      }
    });
    return transactions.map(transaction => ({
      ...transaction,
      category: transaction.category && { ...transaction.category, name: categoryLabel(transaction.category) },
    }));
  }

  // findOne(id: number) {
  //   return `This action returns a #${id} transaction`;
  // }

  async update(
    userId: string,
    transactionId: string,
    updateTransactionDto: UpdateTransactionDto, database?: Prisma.TransactionClient) {
    const { bankAccountId, categoryId, date, name, type, value } = updateTransactionDto
    await this.validateEntitiesOwnership({ userId, bankAccountId, categoryId, transactionId, database })
    const updated = await this.transactionsRepo.update({
      where: {
        id: transactionId
      },
      data: {
        bankAccountId,
        categoryId,
        date,
        name,
        type,
        value,
      }
    }, database);
    await this.auditLog.record(
      {
        userId,
        action: 'TRANSACTION_UPDATED',
        outcome: 'SUCCESS',
        resourceType: 'transaction',
        resourceId: transactionId,
        metadata: { transactionType: updated.type },
      },
      database,
    );
    return updated;
  }

  async remove(userId: string, transactionId: string, confirmation?: {
    expected: Prisma.TransactionWhereInput;
    database: Prisma.TransactionClient;
  }) {
    const { count } = await this.transactionsRepo.deleteMany({
      where: { id: transactionId, userId, AND: confirmation?.expected },
    }, confirmation?.database);
    if (!count) {
      if (confirmation) {
        throw new ConflictException('The expense changed or was removed. Start a new request.');
      }
      throw new NotFoundException('Transaction not found');
    }
    await this.auditLog.record(
      {
        userId,
        action: 'TRANSACTION_DELETED',
        outcome: 'SUCCESS',
        resourceType: 'transaction',
        resourceId: transactionId,
      },
      confirmation?.database,
    );
  }

  private async validateEntitiesOwnership({
    userId,
    bankAccountId,
    categoryId,
    transactionId,
    database
  }: { userId: string, bankAccountId?: string, categoryId?: string, transactionId?: string, database?: Prisma.TransactionClient }) {
    await Promise.all([
      transactionId && this.validateTransactionOwnershipService.validate(userId, transactionId, database),
      bankAccountId && this.validateBankAccountOwnershipService.validate(userId, bankAccountId, database),
      categoryId && this.validateCategoryOwnershipService.validate(userId, categoryId, database)
    ])
  }
}
