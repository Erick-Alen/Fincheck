import { Prisma } from '@prisma/client';
import { Injectable, NotFoundException } from '@nestjs/common';
import { CategoriesRepository } from 'src/shared/database/repositories/categories.repository';

@Injectable()
export class ValidateCategoryOwnershipService {
  constructor(private readonly categoriesRepo: CategoriesRepository) { }

  async validate(userId: string, categoryId: string, database?: Prisma.TransactionClient) {
    const isOwner = await this.categoriesRepo.findFirst({
      where: {
        id: categoryId, userId
      }
    }, database);

    if (!isOwner) {
      throw new NotFoundException('Category not found')
    }
  }
}
