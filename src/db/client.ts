import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface TxClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface DbAdapter {
  readonly mode: 'postgres' | 'pglite';
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  exec(sql: string): Promise<void>;
  /**
   * Executes a callback inside a PostgreSQL transaction scoped to `app_user` (NOBYPASSRLS)
   * and sets `app.current_tenant_id` using `set_config(..., true)` (SET LOCAL semantics).
   * Passing `null` intentionally leaves tenant context empty to verify fail-closed RLS.
   */
  withTenant<T>(tenantId: string | null, fn: (tx: TxClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.chain;
    this.chain = previous.then(() => next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export async function createDbAdapter(databaseUrl?: string): Promise<DbAdapter> {
  const url = databaseUrl ?? process.env.DATABASE_URL;

  if (url && url.trim().length > 0) {
    const pool = new pg.Pool({ connectionString: url });
    return {
      mode: 'postgres',
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
        const res = await pool.query(sql, params);
        return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
      },
      async exec(sql: string): Promise<void> {
        await pool.query(sql);
      },
      async withTenant<T>(tenantId: string | null, fn: (tx: TxClient) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('SET LOCAL ROLE app_user');
          await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId ?? '']);
          const tx: TxClient = {
            async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
              const res = await client.query(sql, params);
              return { rows: res.rows as R[], rowCount: res.rowCount ?? res.rows.length };
            }
          };
          const result = await fn(tx);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
      async close(): Promise<void> {
        await pool.end();
      }
    };
  }

  // Local zero-Docker fallback: real PostgreSQL engine compiled to WASM (supports full RLS)
  const pglite = new PGlite();
  await pglite.waitReady;
  const mutex = new AsyncMutex();

  return {
    mode: 'pglite',
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
      return mutex.run(async () => {
        const res = await pglite.query<T>(sql, params);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      });
    },
    async exec(sql: string): Promise<void> {
      await mutex.run(async () => {
        await pglite.exec(sql);
      });
    },
    async withTenant<T>(tenantId: string | null, fn: (tx: TxClient) => Promise<T>): Promise<T> {
      return mutex.run(async () => {
        await pglite.query('BEGIN');
        try {
          await pglite.query('SET LOCAL ROLE app_user');
          await pglite.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId ?? '']);
          const tx: TxClient = {
            async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> {
              const res = await pglite.query<R>(sql, params);
              return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
            }
          };
          const result = await fn(tx);
          await pglite.query('COMMIT');
          return result;
        } catch (err) {
          await pglite.query('ROLLBACK');
          throw err;
        }
      });
    },
    async close(): Promise<void> {
      await pglite.close();
    }
  };
}
