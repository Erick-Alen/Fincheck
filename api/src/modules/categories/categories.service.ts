import { CategoriesRepository } from './../../shared/database/repositories/categories.repository';
import { Injectable } from '@nestjs/common';
import { categoryLabel } from './default-categories';

@Injectable()
export class CategoriesService {
  constructor(private readonly categoriesRepo: CategoriesRepository) { }

  async findAllByUserId(userId: string) {
    const categories = await this.categoriesRepo.findMany({
      where: { userId }
    });
    return categories.map(category => ({ ...category, name: categoryLabel(category) }));
  }

  // create(createCategoryDto: CreateCategoryDto) {
  //   return 'This action adds a new category';
  // }

  // findOne(id: number) {
  //   return `This action returns a #${id} category`;
  // }

  // update(id: number, updateCategoryDto: UpdateCategoryDto) {
  //   return `This action updates a #${id} category`;
  // }

  // remove(id: number) {
  //   return `This action removes a #${id} category`;
  // }
}
