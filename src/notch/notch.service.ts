import { Injectable } from '@nestjs/common';
import { apiError } from '../auth/auth.errors';
import { type NotchPlan, readNotchBody, solveNotches } from './notch';

/** No database and no outside service: the answer is arithmetic over the request, so it is always available. */
@Injectable()
export class NotchService {
  solve(body: unknown): NotchPlan {
    const read = readNotchBody(body);
    if (!read.ok) throw apiError(400, read.error, read.message);
    return solveNotches(read.value);
  }
}
