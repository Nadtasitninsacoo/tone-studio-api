// Applies db/schema.sql. Needs an ADMIN account (CREATE), which the app's own user must not have:
//   DB_USER=root DB_PASSWORD=... npm run db:schema
// Every statement is IF NOT EXISTS, so it is safe to re-run. DB_SCHEMA_NAME renames the database
// (for a throwaway test database).
try {
  process.loadEnvFile();
} catch {
  /* no .env is normal */
}
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');

(async () => {
  let sql = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'schema.sql'),
    'utf8',
  );
  const name = process.env.DB_SCHEMA_NAME?.trim();
  if (name) {
    if (!/^[A-Za-z0-9_]+$/.test(name))
      throw new Error('DB_SCHEMA_NAME must be letters, digits, underscore');
    sql = sql.replaceAll('tone_studio_db', name);
  }
  const host = process.env.DB_HOST?.trim() || '127.0.0.1';
  // Honoured only for this machine: see publicKeyRetrievalAllowed() in src/database/database.service.ts.
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host.toLowerCase());
  const connection = await mysql.createConnection({
    host,
    allowPublicKeyRetrieval: loopback && process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL?.trim() === '1',
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER?.trim() || 'root',
    password: process.env.DB_PASSWORD ?? '',
    multipleStatements: true,
  });
  try {
    await connection.query(sql);
    console.log('schema applied');
  } finally {
    await connection.end();
  }
})().catch((error) => {
  console.error(
    error.code === 'ER_TABLEACCESS_DENIED_ERROR' ||
      error.code === 'ER_DBACCESS_DENIED_ERROR'
      ? 'This needs an admin account: DB_USER=root DB_PASSWORD=... npm run db:schema'
      : error.message,
  );
  process.exit(1);
});
