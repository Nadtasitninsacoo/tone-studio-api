import {
  CanActivate,
  ExecutionContext,
  Injectable,
  createParamDecorator,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuthService, bearerFrom, type AuthUser } from './auth.service';
import { noDatabase, unauthorized } from './auth.errors';
import { DatabaseService } from '../database/database.service';

type AuthedRequest = Request & { user?: AuthUser };

/**
 * Runs before every handler that touches a row. No database means there are no accounts to
 * require, which is reported as 503 rather than silently letting everyone in.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly database: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.database.isConfigured()) throw noDatabase();
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    const user = await this.auth.userFromToken(bearerFrom(request.headers));
    if (user === null) throw unauthorized();
    request.user = user;
    return true;
  }
}

/** The signed-in user. Only meaningful on a route behind `AuthGuard`. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => {
    return context.switchToHttp().getRequest<AuthedRequest>().user as AuthUser;
  },
);
