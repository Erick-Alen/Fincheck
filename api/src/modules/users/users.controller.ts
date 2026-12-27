import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { Request } from 'express';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { Roles } from 'src/shared/decorators/Roles';
import { ConfirmAccountDeletionDto } from '../auth/dto/reactivate-account.dto';
import { UsersService } from './users.service';

function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return first?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
}

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get('/me')
  me(@ActiveUserId() userId: string) {
    return this.usersService.getUserById(userId);
  }

  @Get('/me/export')
  exportData(@ActiveUserId() userId: string) {
    return this.usersService.exportUserData(userId);
  }

  @Post('/me/delete/request')
  @HttpCode(200)
  requestDeletion(@ActiveUserId() userId: string, @Req() req: Request) {
    return this.usersService.requestAccountDeletion(userId, extractClientIp(req));
  }

  @Post('/me/delete/confirm')
  @HttpCode(200)
  confirmDeletion(@ActiveUserId() userId: string, @Body() dto: ConfirmAccountDeletionDto) {
    return this.usersService.confirmAccountDeletion(userId, dto);
  }

  @Roles(UserRole.ADMIN)
  @Get('/admin/summary')
  adminSummary() {
    return this.usersService.getAdminSummary();
  }
}
