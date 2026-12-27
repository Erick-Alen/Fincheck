import { JwtService } from '@nestjs/jwt';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { env } from 'src/shared/config/env';
import { PrismaService } from 'src/shared/database/prisma.service';
import { Reflector } from '@nestjs/core';
import { PUBLIC_KEY } from 'src/shared/decorators/SetPublic';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    private reflector: Reflector,
    private prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {

    // console.log({
    //   class: context.getClass(),
    //   method: context.getHandler()
    // });

    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, [
      context.getHandler(),
      context.getClass()
    ])
    if (isPublic) {
      return true;
    }
    const request = context.switchToHttp().getRequest();
    const token = this.extractTokenFromHeader(request);
    if (!token) {
      throw new UnauthorizedException('Missing access token');
    }
    try {
      const payload = await this.jwtService.verifyAsync<{
        sub: string;
        tokenVersion?: number;
        iat?: number;
      }>(token, {
        secret: env.jwtSecret,
      });
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { id: true, tokenVersion: true, passwordChangedAt: true, role: true, deletedAt: true },
      });
      if (!user || user.deletedAt !== null) {
        throw new UnauthorizedException('Invalid access token');
      }
      if (
        typeof payload.tokenVersion === 'number'
          ? payload.tokenVersion !== user.tokenVersion
          : user.tokenVersion > 0
      ) {
        throw new UnauthorizedException('Invalid access token');
      }
      if (
        user.passwordChangedAt &&
        typeof payload.iat === 'number' &&
        payload.iat < Math.floor(user.passwordChangedAt.getTime() / 1000)
      ) {
        throw new UnauthorizedException('Invalid access token');
      }
      // 💡 We're assigning the payload to the request object here
      // so that we can access it in our route handlers
      request['userId'] = payload.sub;
      request['userRole'] = user.role;
    } catch {
      throw new UnauthorizedException('Invalid access token');
    }
    return true;
  }

  private extractTokenFromHeader(request: Request): string | undefined {
    const [type, token] = request.headers.authorization?.split(' ') ?? [];
    return type === 'Bearer' ? token : undefined;
  }
}
