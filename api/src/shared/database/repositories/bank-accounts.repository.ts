import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { Prisma } from '@prisma/client';

@Injectable()
export class BankAccountsRepository {
  constructor(private readonly prismaService: PrismaService) { }

  create(createDto: Prisma.BankAccountCreateArgs, database: Prisma.TransactionClient = this.prismaService) {
    return database.bankAccount.create(createDto)
  }
  findMany<T extends Prisma.BankAccountFindManyArgs>(findManyDto: Prisma.SelectSubset<T, Prisma.BankAccountFindManyArgs>) {
    return this.prismaService.bankAccount.findMany(findManyDto)
  }
  findFirst(findFirstDto: Prisma.BankAccountFindFirstArgs, database: Prisma.TransactionClient = this.prismaService) {
    return database.bankAccount.findFirst(findFirstDto)
  }
  update(updateDto: Prisma.BankAccountUpdateArgs, database: Prisma.TransactionClient = this.prismaService) {
    return database.bankAccount.update(updateDto)
  }
  delete(deleteDto: Prisma.BankAccountDeleteArgs, database: Prisma.TransactionClient = this.prismaService) {
    return database.bankAccount.delete(deleteDto)
  }

  // findMany(findManyDto: Prisma.CategoryFindManyArgs) {
  //   return this.prismaService.category.findMany(findManyDto)
  // }
}
