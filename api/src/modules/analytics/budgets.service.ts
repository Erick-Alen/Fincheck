import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/shared/database/prisma.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { categoryLabel } from '../categories/default-categories';
import type { CategoryBudgetItem } from './analytics.types';
import { roundMoney } from './analytics.service';
import { UpsertBudgetDto } from './dto/upsert-budget.dto';

@Injectable()
export class BudgetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  async list(userId: string): Promise<CategoryBudgetItem[]> {
    const budgets = await this.prisma.categoryBudget.findMany({
      where: { userId },
      include: {
        category: {
          select: { id: true, name: true, icon: true, type: true },
        },
      },
      orderBy: { category: { name: 'asc' } },
    });

    return budgets.map(b => ({
      id: b.id,
      categoryId: b.categoryId,
      monthlyLimit: roundMoney(b.monthlyLimit),
      category: {
        ...b.category,
        name: categoryLabel(b.category),
      },
    }));
  }

  async upsert(
    userId: string,
    categoryId: string,
    dto: UpsertBudgetDto,
  ): Promise<CategoryBudgetItem> {
    const category = await this.prisma.category.findFirst({
      where: { id: categoryId, userId },
      select: { id: true, name: true, icon: true, type: true },
    });
    if (!category) {
      throw new NotFoundException('Category not found');
    }
    if (category.type !== 'OUTCOME') {
      throw new BadRequestException('Budgets can only be set for expense (OUTCOME) categories.');
    }

    const monthlyLimit = roundMoney(dto.monthlyLimit);
    const saved = await this.prisma.categoryBudget.upsert({
      where: { userId_categoryId: { userId, categoryId } },
      create: { userId, categoryId, monthlyLimit },
      update: { monthlyLimit },
      include: {
        category: {
          select: { id: true, name: true, icon: true, type: true },
        },
      },
    });

    await this.auditLog.record({
      userId,
      action: 'BUDGET_UPSERTED',
      outcome: 'SUCCESS',
      resourceType: 'category_budget',
      resourceId: saved.id,
    });

    return {
      id: saved.id,
      categoryId: saved.categoryId,
      monthlyLimit: roundMoney(saved.monthlyLimit),
      category: {
        ...saved.category,
        name: categoryLabel(saved.category),
      },
    };
  }

  async remove(userId: string, categoryId: string): Promise<void> {
    const existing = await this.prisma.categoryBudget.findFirst({
      where: { userId, categoryId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Budget not found');
    }

    const { count } = await this.prisma.categoryBudget.deleteMany({
      where: { id: existing.id, userId },
    });
    if (count === 0) {
      throw new NotFoundException('Budget not found');
    }

    await this.auditLog.record({
      userId,
      action: 'BUDGET_DELETED',
      outcome: 'SUCCESS',
      resourceType: 'category_budget',
      resourceId: existing.id,
    });
  }
}
