import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/shared/database/prisma.service';
import { UsersRepository } from 'src/shared/database/repositories/users.repositories';

@Injectable()
export class UsersService {
  constructor(
    private readonly usersRepo: UsersRepository,
    private readonly prisma: PrismaService,
  ) {}

  getUserById(userId: string) {
    return this.usersRepo.findUnique({
      where: { id: userId },
      select: {
        name: true,
        email: true,
        role: true,
      },
    });
  }

  async getAdminSummary() {
    const usersCount = await this.prisma.user.count();
    return { usersCount };
  }
}
// const category = await this.usersRepo.category.createMany({
//   data: [
//     // Income
//     { name: 'Salário', icon: 'salary', type: 'INCOME' },
//     { name: 'Freelance', icon: 'freelance', type: 'INCOME' },
//     { name: 'Outro', icon: 'other', type: 'INCOME' },
//     // OUTCOME
//     { name: 'Casa', icon: 'home', type: 'OUTCOME' },
//     { name: 'Alimentação', icon: 'food', type: 'OUTCOME' },
//     { name: 'Educação', icon: 'education', type: 'OUTCOME' },
//     { name: 'Lazer', icon: 'fun', type: 'OUTCOME' },
//     { name: 'Mercado', icon: 'grocery', type: 'OUTCOME' },
//     { name: 'Roupas', icon: 'clothes', type: 'OUTCOME' },
//     { name: 'Transporte', icon: 'transport', type: 'OUTCOME' },
//     { name: 'Viagem', icon: 'travel', type: 'OUTCOME' },
//     { name: 'Outro', icon: 'other', type: 'OUTCOME' },
//   ],
// })

  //role based access control disabled
  // findAll() {
  //   return `This action returns all users`;
  // }

  // findOne(id: number) {
  //   return `This action returns a #${id} user`;
  // }

  // update(id: number, updateUserDto: UpdateUserDto) {
  //   return `This action updates a #${id} user`;
  // }

  // remove(id: number) {
  //   return `This action removes a #${id} user`;
  // }
