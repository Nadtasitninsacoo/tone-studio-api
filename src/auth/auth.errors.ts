import { HttpException } from '@nestjs/common';

/** `{ error, message }` is the body shape the web app already reads on every failure. */
export function apiError(
  status: number,
  error: string,
  message: string,
  extra?: object,
) {
  return new HttpException({ error, message, ...extra }, status);
}

export const noDatabase = () =>
  apiError(
    503,
    'no-database',
    'ยังไม่ได้ตั้งค่าฐานข้อมูล (DB_NAME) — เก็บข้อมูลไม่ได้',
  );

/** Says "unauthorized" in the body so a client can tell it from other 4xx and clear its session. */
export const unauthorized = (message = 'ต้องเข้าสู่ระบบก่อน') =>
  apiError(401, 'unauthorized', message);
