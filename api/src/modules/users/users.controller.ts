import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import type { Request, Response } from 'express';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { Roles } from 'src/shared/decorators/Roles';
import {
  clearRefreshTokenCookie,
  isSecureCookieRequest,
  setRefreshTokenCookie,
} from 'src/shared/http/cookies';
import { extractAuditContext } from 'src/shared/http/request-context';
import { AuditLogService } from '../audit-log/audit-log.service';
import { ConfirmAccountDeletionDto } from '../auth/dto/reactivate-account.dto';
import { ListAuditLogsQueryDto } from './dto/list-audit-logs.dto';
import { SetPasswordDto } from './dto/set-password.dto';
import { UsersService } from './users.service';

interface AuthenticatedRequest extends Request {
  authTime?: number;
}

@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get('/me')
  me(@ActiveUserId() userId: string) {
    return this.usersService.getUserById(userId);
  }

  @Get('/me/audit-logs')
  listAuditLogs(@ActiveUserId() userId: string, @Query() query: ListAuditLogsQueryDto) {
    return this.auditLog.listForUser(userId, query);
  }

  @Get('/me/export')
  exportData(@ActiveUserId() userId: string, @Req() req: Request) {
    return this.usersService.exportUserData(userId, extractAuditContext(req));
  }

  @Post('/me/delete/request')
  @HttpCode(200)
  requestDeletion(@ActiveUserId() userId: string, @Req() req: Request) {
    const audit = extractAuditContext(req);
    return this.usersService.requestAccountDeletion(userId, audit.clientIp ?? 'unknown', audit);
  }

  @Post('/me/delete/confirm')
  @HttpCode(200)
  async confirmDeletion(
    @ActiveUserId() userId: string,
    @Body() dto: ConfirmAccountDeletionDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.usersService.confirmAccountDeletion(userId, dto, extractAuditContext(req));
    clearRefreshTokenCookie(res, isSecureCookieRequest(req));
    return result;
  }

  @Post('/me/reactivate')
  @HttpCode(200)
  reactivateSelf(@ActiveUserId() userId: string, @Req() req: Request) {
    return this.usersService.reactivateSelf(userId, extractAuditContext(req));
  }

  @Get('/me/connections')
  getConnections(@ActiveUserId() userId: string) {
    return this.usersService.getConnections(userId);
  }

  @Delete('/me/connections/:provider')
  unlinkConnection(@ActiveUserId() userId: string, @Param('provider') provider: string, @Req() req: Request) {
    return this.usersService.unlinkOAuthProvider(userId, provider, extractAuditContext(req));
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('/me/password')
  @HttpCode(200)
  async setPassword(
    @ActiveUserId() userId: string,
    @Body() dto: SetPasswordDto,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.usersService.setPassword(userId, dto, req.authTime, extractAuditContext(req));
    setRefreshTokenCookie(
      res,
      result.refreshToken,
      result.refreshMaxAgeSeconds,
      isSecureCookieRequest(req),
    );
    return {
      message: result.message,
      accessToken: result.accessToken,
    };
  }

  @Roles(UserRole.ADMIN)
  @Get('/admin/summary')
  adminSummary() {
    return this.usersService.getAdminSummary();
  }
}
