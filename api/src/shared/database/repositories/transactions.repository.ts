import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { Prisma } from '@prisma/client';

@Injectable()
export class TransactionsRepository {
  constructor(private readonly prismaService: PrismaService) { }

  create(createDto: Prisma.TransactionCreateArgs, database: Prisma.TransactionClient = this.prismaService) {
    return database.transaction.create(createDto)
  }
  findMany<T extends Prisma.TransactionFindManyArgs>(findManyDto: Prisma.SelectSubset<T, Prisma.TransactionFindManyArgs>) {
    return this.prismaService.transaction.findMany(findManyDto)
  }
  findFirst(findFirstDto: Prisma.TransactionFindFirstArgs, database: Prisma.TransactionClient = this.prismaService) {
    return database.transaction.findFirst(findFirstDto)
  }
  update(updateDto: Prisma.TransactionUpdateArgs, database: Prisma.TransactionClient = this.prismaService) {
    return database.transaction.update(updateDto)
  }
  deleteMany(deleteDto: Prisma.TransactionDeleteManyArgs, database: Prisma.TransactionClient = this.prismaService) {
    return database.transaction.deleteMany(deleteDto)
  }

  // findMany(findManyDto: Prisma.CategoryFindManyArgs) {
  //   return this.prismaService.category.findMany(findManyDto)
  // }
}
