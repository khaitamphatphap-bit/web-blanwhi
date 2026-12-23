import { mkdir, readFile, readdir, stat, writeFile } from "fs/promises";
import path from "path";
import { AsyncLocalStorage } from "node:async_hooks";
import { hasR2ImageStorage, listR2Keys, readR2Text, writeR2Text } from "@/lib/image-storage";

type PgClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; command?: string }>;
  release: (error?: Error) => void;
};

type LockTransaction = { client: PgClient; active: boolean };

type PgPool = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  connect: () => Promise<PgClient>;
};

export type StoreHealthReport = {
  primaryStore: "database" | "r2" | "vercel_blob" | "local_file";
  database: {
    configured: boolean;
    ok: boolean;
    envName?: string;
    sizeBytes?: number;
    limitBytes?: number;
    usedPercent?: number;
    backupPending?: number;
    relations?: Array<{
      name: string;
      rows: number;
      tableBytes: number;
      indexBytes: number;
      totalBytes: number;
    }>;
    historyBreakdown?: Array<{
      storeKey: string;
      reason: string;
      rows: number;
      oldestAt: string;
      newestAt: string;
      estimatedAverageValueBytes: number;
    }>;
    warning?: string;
    error?: string;
  };
  r2: {
    configured: boolean;
    ok: boolean;
    warning?: string;
    error?: string;
  };
  local: {
    dataDir: string;
    ok: boolean;
    sizeBytes?: number;
    error?: string;
  };
};

const boundedStoreHistoryRetention: Record<string, number> = {
  "site-content": 250,
  "pancake-logs": 10,
  "pancake-queue": 50,
  "pancake-routing": 50,
  "pancake-links-shop-2": 50
};

export type InventoryEventWrite = {
  operationId: string;
  orderCode?: string;
  source: "checkout" | "order-release" | "payment" | "reservation-expiry" | "pancake-sync" | "rollback" | "manual";
  direction: "decrease" | "restore" | "sync";
  changes: Array<Record<string, unknown>>;
};

type JsonStoreWriteOptions = {
  inventoryEvent?: InventoryEventWrite;
};

let poolPromise: Promise<PgPool> | null = null;
let schemaReadyPromise: Promise<void> | null = null;
const localStoreLocks = new Map<string, Promise<void>>();
const databaseClientContext = new AsyncLocalStorage<LockTransaction>();

const databaseEnvNames = [
  // Self-hosted Postgres (VPS Singapore). Reverting this commit returns the
  // site to Neon through the STORAGE_* variables below.
  "BLANWHI_VPS_DATABASE_URL",
  "DATABASE_URL",
  "POSTGRES_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_URL_NON_POOLING",
  "STORAGE_DATABASE_URL",
  "STORAGE_POSTGRES_URL",
  "STORAGE_POSTGRES_PRISMA_URL",
  "STORAGE_POSTGRES_URL_NON_POOLING",
  "SUPABASE_DATABASE_URL",
  "NEON_DATABASE_URL"
];

export function writableDataDir() {
  if (process.env.BLANWHI_DATA_DIR) return process.env.BLANWHI_DATA_DIR;
  if (process.env.VERCEL || process.env.NODE_ENV === "production") return path.join("/tmp", "blanwhi-data");
  return path.join(process.cwd(), "data");
}

export function hasDatabase() {
  return Boolean(databaseUrl());
}

export function databaseUrl() {
  for (const name of databaseEnvNames) {
    const value = process.env[name];
    if (value) return value;
  }
  return "";
}

export function databaseEnvName() {
  return databaseEnvNames.find((name) => Boolean(process.env[name])) || "";
}

export function hasBlobStore() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

export function hasR2Store() {
  return hasR2ImageStorage();
}

function shouldUseBlobStore(filename: string) {
  return filename === "site-content.json" && hasBlobStore();
}

function shouldUseDatabaseJsonStore(filename: string) {
  // Merchant keys and the legacy order archive keep their existing stores.
  // Site content must use Postgres when available because checkout updates its
  // inventory counters. A shared R2 JSON object cannot provide an atomic
  // read-modify-write cycle when several customers order at the same time.
  return hasDatabase() && !["integrations.json", "orders.json"].includes(filename);
}

function shouldUseEncryptedBlobStore(filename: string) {
  return ["orders.json", "deleted-orders.json", "integrations.json", "pancake-logs.json", "pancake-queue.json", "pancake-links.json"].includes(filename)
    && hasBlobStore()
    && Boolean(process.env.DATA_ENCRYPTION_KEY || process.env.PANCAKE_WEBHOOK_SECRET || process.env.BLOB_READ_WRITE_TOKEN);
}

const siteContentBlobPath = "blanwhi/content/site-content.json";
const siteContentR2Path = "blanwhi/data/site-content.json";

function encryptedR2Path(filename: string) {
  return "blanwhi/data/private/" + filename.replace(/\.json$/, "") + ".enc.json";
}

function keyedR2IndexPath(namespace: string) {
  return "blanwhi/data/private-keyed-index/" + namespace + ".enc.json";
}

function keyedR2RecordPath(namespace: string, itemKey: string) {
  const encodedKey = Buffer.from(itemKey, "utf8").toString("base64url");
  return `blanwhi/data/private-keyed/${namespace}/${encodedKey}.enc.json`;
}

function databaseBackupR2RecordPath(namespace: string, itemKey: string) {
  const encodedKey = Buffer.from(itemKey, "utf8").toString("base64url");
  return `blanwhi/data/database-keyed-backup/${namespace}/${encodedKey}.enc.json`;
}

function databaseBackupR2HistoryPath(namespace: string, itemKey: string) {
  const encodedKey = Buffer.from(itemKey, "utf8").toString("base64url");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `blanwhi/data/database-keyed-backup-history/${namespace}/${encodedKey}-${timestamp}-${crypto.randomUUID()}.enc.json`;
}

function encryptedBlobPath(filename: string) {
  return `blanwhi/private/${filename.replace(/\.json$/, "")}.enc.json`;
}

function keyedBlobIndexPath(namespace: string) {
  return `blanwhi/private-keyed-index/${namespace}.enc.json`;
}

function warnBlobFallback(action: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[BLANWHI storage] ${action} failed; using the repository fallback. ${message}`);
}

async function encryptionKey() {
  const token = process.env.DATA_ENCRYPTION_KEY || process.env.PANCAKE_WEBHOOK_SECRET || process.env.BLOB_READ_WRITE_TOKEN || process.env.R2_SECRET_ACCESS_KEY;
  if (!token) throw new Error("Thiếu DATA_ENCRYPTION_KEY hoặc PANCAKE_WEBHOOK_SECRET để mã hóa dữ liệu đơn hàng.");
  const { createHash } = await import("crypto");
  return createHash("sha256").update(`blanwhi-admin-v1:${token}`).digest();
}

async function encryptJson(value: unknown) {
  const { createCipheriv, randomBytes } = await import("crypto");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return JSON.stringify({
    version: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: ciphertext.toString("base64")
  });
}

async function decryptJson<T>(text: string) {
  const { createDecipheriv } = await import("crypto");
  const envelope = JSON.parse(text) as { version?: number; iv?: string; tag?: string; data?: string };
  if (envelope.version !== 1 || !envelope.iv || !envelope.tag || !envelope.data) {
    throw new Error("Bản lưu dữ liệu admin không hợp lệ.");
  }
  const decipher = createDecipheriv("aes-256-gcm", await encryptionKey(), Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8")) as T;
}

async function readR2JsonStore<T>() {
  const text = await readR2Text(siteContentR2Path);
  return text === null ? null : JSON.parse(text) as T;
}

async function writeR2JsonStore<T>(value: T) {
  const previous = await readR2Text(siteContentR2Path);
  if (previous !== null) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    await writeR2Text("blanwhi/data/content-history/site-content-" + timestamp + ".json", previous);
  }
  await writeR2Text(siteContentR2Path, JSON.stringify(value));
  return value;
}

async function readEncryptedR2JsonStore<T>(filename: string) {
  const text = await readR2Text(encryptedR2Path(filename));
  return text === null ? null : decryptJson<T>(text);
}

async function writeEncryptedR2JsonStore<T>(filename: string, value: T) {
  const pathname = encryptedR2Path(filename);
  const [previous, encrypted] = await Promise.all([readR2Text(pathname), encryptJson(value)]);
  const writes = [writeR2Text(pathname, encrypted)];
  if (previous !== null) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    writes.push(writeR2Text("blanwhi/data/private-history/" + toStoreKey(filename) + "-" + timestamp + ".enc.json", previous));
  }
  await Promise.all(writes);
  return value;
}

async function readEncryptedR2JsonStoreHistory<T>(filename: string, limit: number) {
  const prefix = "blanwhi/data/private-history/" + toStoreKey(filename) + "-";
  const keys = (await listR2Keys(prefix))
    .filter((key) => key.endsWith(".enc.json"))
    .sort((left, right) => right.localeCompare(left))
    .slice(0, limit);
  const values = await Promise.all(keys.map(async (key) => {
    try {
      const text = await readR2Text(key);
      return text === null ? null : await decryptJson<T>(text);
    } catch {
      return null;
    }
  }));
  return values.filter((value) => value !== null) as T[];
}

async function readKeyedR2Index<T>(namespace: string) {
  const text = await readR2Text(keyedR2IndexPath(namespace));
  return text === null ? null : decryptJson<Record<string, T>>(text);
}

async function readKeyedR2Records<T>(namespace: string) {
  const prefix = `blanwhi/data/private-keyed/${namespace}/`;
  const keys = await listR2Keys(prefix);
  if (!keys.length) return null;
  const entries: Array<readonly [string, T] | null> = [];
  const concurrency = 12;
  for (let index = 0; index < keys.length; index += concurrency) {
    const batch = await Promise.all(keys.slice(index, index + concurrency).map(async (key) => {
      try {
        const text = await readR2Text(key);
        if (text === null) return null;
        const encodedKey = key.slice(prefix.length).replace(/\.enc\.json$/, "");
        const itemKey = Buffer.from(encodedKey, "base64url").toString("utf8");
        return [itemKey, await decryptJson<T>(text)] as const;
      } catch {
        return null;
      }
    }));
    entries.push(...batch);
  }
  return Object.fromEntries(entries.filter((entry) => entry !== null)) as Record<string, T>;
}

async function readDatabaseKeyedBackupR2Records<T>(namespace: string) {
  if (!hasR2Store()) return {};
  const prefix = `blanwhi/data/database-keyed-backup/${namespace}/`;
  const keys = await listR2Keys(prefix);
  const entries: Array<readonly [string, T] | null> = [];
  const concurrency = 12;
  for (let index = 0; index < keys.length; index += concurrency) {
    const batch = await Promise.all(keys.slice(index, index + concurrency).map(async (key) => {
      try {
        const text = await readR2Text(key);
        if (text === null) return null;
        const encodedKey = key.slice(prefix.length).replace(/\.enc\.json$/, "");
        return [Buffer.from(encodedKey, "base64url").toString("utf8"), await decryptJson<T>(text)] as const;
      } catch {
        return null;
      }
    }));
    entries.push(...batch);
  }
  return Object.fromEntries(entries.filter((entry) => entry !== null)) as Record<string, T>;
}

async function writeKeyedR2Index<T>(namespace: string, value: Record<string, T>) {
  await writeR2Text(keyedR2IndexPath(namespace), await encryptJson(value));
}

async function writeKeyedR2Record<T>(namespace: string, itemKey: string, value: T) {
  await writeR2Text(keyedR2RecordPath(namespace, itemKey), await encryptJson(value));
}

async function mirrorDatabaseKeyedRecordToR2<T>(namespace: string, itemKey: string, value: T) {
  if (!hasR2Store()) return;
  try {
    const encrypted = await encryptJson(value);
    await Promise.all([
      writeR2Text(databaseBackupR2RecordPath(namespace, itemKey), encrypted),
      writeR2Text(databaseBackupR2HistoryPath(namespace, itemKey), encrypted)
    ]);
    const pool = await getPool();
    if (pool) {
      await pool.query("delete from blanwhi_backup_outbox where namespace = $1 and item_key = $2", [namespace, itemKey]);
    }
  } catch (error) {
    warnBlobFallback("mirror database keyed record to R2 " + namespace, error);
    const pool = await getPool().catch(() => null);
    if (pool) {
      await pool.query(
        `update blanwhi_backup_outbox
         set attempts = attempts + 1, last_error = $3, updated_at = now()
         where namespace = $1 and item_key = $2`,
        [namespace, itemKey, error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000)]
      ).catch(() => undefined);
    }
  }
}

export async function flushDatabaseBackupOutbox(limit = 100) {
  if (!hasDatabase() || !hasR2Store()) return 0;
  await ensureDatabaseSchema();
  const pool = await getPool();
  if (!pool) return 0;
  const result = await pool.query(
    `select namespace, item_key, item_value
     from blanwhi_backup_outbox
     order by updated_at asc
     limit $1`,
    [Math.max(1, Math.min(500, Math.floor(limit)))]
  );
  for (const row of result.rows) {
    await mirrorDatabaseKeyedRecordToR2(String(row.namespace), String(row.item_key), row.item_value);
  }
  const pending = await pool.query("select count(*)::int as count from blanwhi_backup_outbox");
  return Number(pending.rows[0]?.count || 0);
}

function isRetryableDatabaseWriteError(error: unknown) {
  const code = String((error as { code?: unknown } | null)?.code || "");
  const message = error instanceof Error ? error.message.toLowerCase() : String(error || "").toLowerCase();
  return code === "40P01"
    || code === "40001"
    || message.includes("deadlock detected")
    || message.includes("could not serialize access");
}

async function retryDatabaseWrite<T>(action: () => Promise<T>, attempts = 4) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      lastError = error;
      if (!isRetryableDatabaseWriteError(error) || attempt === attempts - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 80 * (attempt + 1) + Math.floor(Math.random() * 80)));
    }
  }
  throw lastError;
}

function isRetryableDatabaseReadError(error: unknown) {
  const code = String((error as { code?: unknown } | null)?.code || "").toUpperCase();
  const message = error instanceof Error ? error.message.toLowerCase() : String(error || "").toLowerCase();
  return ["08000", "08003", "08006", "57P01", "53300", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "EBUSY"].includes(code)
    || message.includes("timeout exceeded when trying to connect")
    || message.includes("connection terminated unexpectedly")
    || message.includes("connection reset");
}

async function retryDatabaseRead<T>(action: () => Promise<T>, attempts = 3) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      lastError = error;
      if (!isRetryableDatabaseReadError(error) || attempt === attempts - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 75 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function readEncryptedBlobJsonStore<T>(filename: string) {
  const { get } = await import("@vercel/blob");
  const result = await get(encryptedBlobPath(filename), { access: "public", useCache: false });
  if (!result || result.statusCode !== 200) return null;
  return decryptJson<T>(await new Response(result.stream).text());
}

async function readKeyedBlobIndex<T>(namespace: string) {
  const { get } = await import("@vercel/blob");
  const result = await get(keyedBlobIndexPath(namespace), { access: "public", useCache: false });
  if (!result || result.statusCode !== 200) return null;
  return decryptJson<Record<string, T>>(await new Response(result.stream).text());
}

async function writeKeyedBlobIndex<T>(namespace: string, value: Record<string, T>) {
  const { put } = await import("@vercel/blob");
  await put(keyedBlobIndexPath(namespace), await encryptJson(value), {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 60,
    contentType: "application/json"
  });
}

async function writeEncryptedBlobJsonStore<T>(filename: string, value: T) {
  const { get, put } = await import("@vercel/blob");
  const pathname = encryptedBlobPath(filename);
  const [previous, encrypted] = await Promise.all([
    get(pathname, { access: "public", useCache: false }),
    encryptJson(value)
  ]);
  const writes = [put(pathname, encrypted, {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 60,
    contentType: "application/json"
  })];
  if (previous?.statusCode === 200) {
    const previousText = await new Response(previous.stream).text();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    writes.push(put(`blanwhi/private-history/${toStoreKey(filename)}-${timestamp}.enc.json`, previousText, {
      access: "public",
      addRandomSuffix: true,
      contentType: "application/json"
    }));
  }
  await Promise.all(writes);
  return value;
}

async function readBlobJsonStore<T>() {
  const { get } = await import("@vercel/blob");
  const result = await get(siteContentBlobPath, { access: "public", useCache: false });
  if (!result || result.statusCode !== 200) return null;

  const text = await new Response(result.stream).text();
  return JSON.parse(text) as T;
}

async function writeBlobJsonStore<T>(value: T) {
  const { get, put } = await import("@vercel/blob");

  const previous = await get(siteContentBlobPath, { access: "public", useCache: false });
  if (previous?.statusCode === 200) {
    const previousText = await new Response(previous.stream).text();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    await put(`blanwhi/content-history/site-content-${timestamp}.json`, previousText, {
      access: "public",
      addRandomSuffix: true,
      contentType: "application/json"
    });
  }

  await put(siteContentBlobPath, JSON.stringify(value), {
    access: "public",
    addRandomSuffix: false,
    allowOverwrite: true,
    cacheControlMaxAge: 60,
    contentType: "application/json"
  });
  return value;
}

// Only valid while the lock transaction is open. Work left running after the
// commit must go back to the pool instead of using a released connection.
function activeLockClient() {
  const transaction = databaseClientContext.getStore();
  return transaction?.active ? transaction.client : null;
}

async function getPool() {
  const url = databaseUrl();
  if (!url) return null;
  if (!poolPromise) {
    poolPromise = import("pg").then(({ Pool }) => {
      const isLocal = /localhost|127\.0\.0\.1/.test(url);
      const pool = new Pool({
        connectionString: url,
        ssl: process.env.PGSSLMODE === "disable" || isLocal ? false : { rejectUnauthorized: false },
        // Fluid compute can serve a public request while a cron invocation is
        // holding an advisory-lock connection. Six leaves room for those
        // short reads without bringing back the broad background concurrency
        // that previously exhausted the database.
        max: 6,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 10_000,
        allowExitOnIdle: true
      }) as PgPool;
      return {
        // Reuse the transaction connection while a lock action is running.
        // This prevents the lock itself and its nested reads/writes from
        // competing for separate slots in the small serverless pool.
        query: (text: string, params?: unknown[]) => (activeLockClient() || pool).query(text, params),
        connect: () => pool.connect()
      } satisfies PgPool;
    });
  }
  return poolPromise;
}

export async function withDataStoreLock<T>(name: string, action: () => Promise<T>): Promise<T> {
  // v2 leaves any session locks held by an interrupted older deployment
  // behind and uses transaction locks that Postgres always releases.
  const lockName = `blanwhi-v2:${String(name || "default").slice(0, 120)}`;
  if (hasDatabase()) {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (pool) {
      const inheritedClient = activeLockClient();
      if (inheritedClient) {
        await inheritedClient.query("select pg_advisory_xact_lock(hashtext($1))", [lockName]);
        return action();
      }
      const client = await pool.connect();
      const transaction: LockTransaction = { client, active: true };
      let brokenConnection: Error | undefined;
      try {
        await client.query("begin");
        await client.query("set local lock_timeout = '12s'");
        await client.query("select pg_advisory_xact_lock(hashtext($1))", [lockName]);
        const result = await databaseClientContext.run(transaction, action);
        transaction.active = false;
        // Postgres answers COMMIT with ROLLBACK, without an error, when an
        // earlier statement failed. Never report that lost write as saved.
        const commit = await client.query("commit");
        if (commit.command === "ROLLBACK") throw new Error("Database đã hủy giao dịch nên dữ liệu chưa được lưu. Vui lòng thử lại.");
        return result;
      } catch (error) {
        transaction.active = false;
        // Also covers a lock timeout: without this rollback the connection
        // returns to the pool aborted and breaks every later request.
        await client.query("rollback").catch((rollbackError) => {
          brokenConnection = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
        });
        throw error;
      } finally {
        client.release(brokenConnection);
      }
    }
  }

  const previous = localStoreLocks.get(lockName) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  localStoreLocks.set(lockName, queued);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (localStoreLocks.get(lockName) === queued) localStoreLocks.delete(lockName);
  }
}

async function ensureDatabaseSchema() {
  const pool = await getPool();
  if (!pool) return;
  if (!schemaReadyPromise) {
    const schemaRequest = (async () => {
      // Every Fluid instance has its own cold-start promise. Serialize schema
      // DDL across instances so CREATE INDEX cannot deadlock with a live
      // customer write on another instance.
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("set local lock_timeout = '30s'");
        await client.query("select pg_advisory_xact_lock(hashtext('blanwhi-schema-v4'))");
        await client.query(`
        create table if not exists blanwhi_store (
          store_key text primary key,
          store_value jsonb not null,
          updated_at timestamptz not null default now()
        );

        create table if not exists blanwhi_store_history (
          id bigserial primary key,
          store_key text not null,
          store_value jsonb not null,
          reason text not null default 'before-write',
          created_at timestamptz not null default now()
        );

        create index if not exists blanwhi_store_history_key_created_idx
        on blanwhi_store_history (store_key, created_at desc);

        create table if not exists blanwhi_keyed_store (
          namespace text not null,
          item_key text not null,
          item_value jsonb not null,
          updated_at timestamptz not null default now(),
          primary key (namespace, item_key)
        );

        create table if not exists blanwhi_keyed_store_history (
          id bigserial primary key,
          namespace text not null,
          item_key text not null,
          item_value jsonb not null,
          reason text not null default 'before-write',
          created_at timestamptz not null default now()
        );

        create index if not exists blanwhi_keyed_store_history_lookup_idx
        on blanwhi_keyed_store_history (namespace, item_key, created_at desc);

        create index if not exists blanwhi_order_checkout_request_idx
        on blanwhi_keyed_store ((item_value ->> 'checkoutRequestId'))
        where namespace = 'order-records';

        create index if not exists blanwhi_order_customer_device_idx
        on blanwhi_keyed_store ((item_value ->> 'customerDeviceId'))
        where namespace = 'order-records';

        create table if not exists blanwhi_backup_outbox (
          namespace text not null,
          item_key text not null,
          item_value jsonb not null,
          attempts integer not null default 0,
          last_error text,
          updated_at timestamptz not null default now(),
          primary key (namespace, item_key)
        );

        create table if not exists blanwhi_ephemeral_store (
          namespace text not null,
          item_key text not null,
          item_value jsonb not null,
          client_updated_at bigint not null default 0,
          updated_at timestamptz not null default now(),
          expires_at timestamptz not null,
          primary key (namespace, item_key)
        );

        create index if not exists blanwhi_ephemeral_store_expiry_idx
        on blanwhi_ephemeral_store (expires_at);

        create table if not exists blanwhi_inventory_events (
          id bigserial primary key,
          operation_id text not null,
          order_code text,
          source text not null,
          direction text not null,
          changes jsonb not null,
          created_at timestamptz not null default now()
        );

        create index if not exists blanwhi_inventory_events_order_idx
        on blanwhi_inventory_events (order_code, created_at desc);

        create index if not exists blanwhi_inventory_events_operation_idx
        on blanwhi_inventory_events (operation_id, created_at desc);

        create index if not exists blanwhi_inventory_events_created_idx
        on blanwhi_inventory_events (created_at desc);
        `);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })();
    schemaReadyPromise = schemaRequest.catch((error) => {
      schemaReadyPromise = null;
      throw error;
    });
  }
  await schemaReadyPromise;
}

function toStoreKey(filename: string) {
  return filename.replace(/\.json$/, "");
}

async function directorySize(dir: string): Promise<number> {
  let total = 0;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += await directorySize(fullPath);
        return;
      }
      if (entry.isFile()) total += (await stat(fullPath)).size;
    }));
  } catch {
    return total;
  }
  return total;
}

function isStorageLimitError(error: unknown) {
  const candidate = error as { code?: string; message?: string; detail?: string };
  const text = `${candidate.code || ""} ${candidate.message || ""} ${candidate.detail || ""}`.toLowerCase();
  return (
    candidate.code === "53100" ||
    candidate.code === "53200" ||
    text.includes("enospc") ||
    text.includes("no space") ||
    text.includes("disk full") ||
    text.includes("quota") ||
    text.includes("storage limit") ||
    text.includes("storage exceeded")
  );
}

function throwStoreWriteError(error: unknown): never {
  if (isStorageLimitError(error)) {
    throw new Error("Dung lượng lưu trữ đã đầy. Hệ thống chưa xoá dữ liệu cũ và chưa ghi đè bản mới. Vui lòng xoá bớt dữ liệu/ảnh không dùng hoặc nâng cấp dung lượng rồi lưu lại.");
  }
  throw error;
}

async function backupJsonFile<T>(file: string, key: string) {
  try {
    const previous = await readFile(file, "utf8");
    const backupDir = path.join(path.dirname(file), "backups", key);
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    await mkdir(backupDir, { recursive: true });
    await writeFile(path.join(backupDir, `${timestamp}.json`), previous, "utf8");
  } catch {
    // If the first write has no previous file, there is nothing to back up.
  }
}

export async function createJsonStoreBackup<T>(filename: string, value: T, reason = "manual-backup") {
  const key = toStoreKey(filename);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");

  if (hasDatabase()) {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (pool) {
      await pool.query(
        `insert into blanwhi_store_history (store_key, store_value, reason, created_at)
         values ($1, $2::jsonb, $3, now())`,
        [key, JSON.stringify(value), reason]
      );
      return { location: "database", key, createdAt: new Date().toISOString() };
    }
  }

  if (hasR2Store()) {
    const isPrivate = ["orders.json", "deleted-orders.json", "integrations.json", "pancake-logs.json", "pancake-queue.json", "pancake-links.json"].includes(filename);
    const pathname = isPrivate
      ? `blanwhi/data/manual-backups/private/${key}-${timestamp}.enc.json`
      : `blanwhi/data/manual-backups/${key}-${timestamp}.json`;
    await writeR2Text(pathname, isPrivate ? await encryptJson(value) : JSON.stringify(value), "application/json");
    return { location: "r2", key: pathname, createdAt: new Date().toISOString() };
  }

  if (hasBlobStore()) {
    const { put } = await import("@vercel/blob");
    const isPrivate = ["orders.json", "deleted-orders.json", "integrations.json", "pancake-logs.json", "pancake-queue.json", "pancake-links.json"].includes(filename);
    const pathname = isPrivate
      ? `blanwhi/manual-backups/private/${key}-${timestamp}.enc.json`
      : `blanwhi/manual-backups/${key}-${timestamp}.json`;
    await put(pathname, isPrivate ? await encryptJson(value) : JSON.stringify(value), {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json"
    });
    return { location: "vercel_blob", key: pathname, createdAt: new Date().toISOString() };
  }

  const dir = path.join(writableDataDir(), "manual-backups", key);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${timestamp}.json`);
  await writeFile(file, JSON.stringify(value, null, 2), "utf8");
  return { location: "local_file", key: file, createdAt: new Date().toISOString() };
}

export async function getStoreHealthReport(): Promise<StoreHealthReport> {
  const primaryStore: StoreHealthReport["primaryStore"] = hasDatabase()
    ? "database"
    : hasR2Store()
      ? "r2"
      : hasBlobStore()
        ? "vercel_blob"
        : "local_file";
  const report: StoreHealthReport = {
    primaryStore,
    database: {
      configured: hasDatabase(),
      ok: false,
      envName: databaseEnvName() || undefined
    },
    r2: { configured: false, ok: false },
    local: { dataDir: writableDataDir(), ok: false }
  };

  if (hasDatabase()) {
    try {
      await ensureDatabaseSchema();
      const pool = await getPool();
      if (pool) {
        const [ping, size, relations, historyBreakdown] = await Promise.all([
          pool.query("select 1 as ok"),
          pool.query("select pg_database_size(current_database()) as size_bytes").catch(() => ({ rows: [] })),
          pool.query(
            `select
               relname as name,
               coalesce(n_live_tup, 0)::bigint as rows,
               pg_relation_size(relid) as table_bytes,
               pg_indexes_size(relid) as index_bytes,
               pg_total_relation_size(relid) as total_bytes
             from pg_stat_user_tables
             where schemaname = 'public' and relname like 'blanwhi_%'
             order by pg_total_relation_size(relid) desc`
          ).catch(() => ({ rows: [] })),
          pool.query(
            `with grouped as (
               select store_key, reason, count(*)::bigint as rows,
                      min(created_at) as oldest_at, max(created_at) as newest_at
               from blanwhi_store_history
               group by store_key, reason
             )
             select grouped.store_key, grouped.reason, grouped.rows, grouped.oldest_at, grouped.newest_at,
                    coalesce((
                      select avg(pg_column_size(sample.store_value))::bigint
                      from (
                        select store_value
                        from blanwhi_store_history recent
                        where recent.store_key = grouped.store_key
                          and recent.reason = grouped.reason
                        order by recent.created_at desc
                        limit 10
                      ) sample
                    ), 0) as estimated_average_value_bytes
             from grouped
             order by rows desc`
          ).catch(() => ({ rows: [] }))
        ]);
        report.database.ok = Number(ping.rows[0]?.ok) === 1;
        report.database.backupPending = await flushDatabaseBackupOutbox(100);
        const rawSize = size.rows[0]?.size_bytes;
        const sizeBytes = typeof rawSize === "bigint" ? Number(rawSize) : Number(rawSize || 0);
        if (Number.isFinite(sizeBytes) && sizeBytes > 0) report.database.sizeBytes = sizeBytes;
        report.database.relations = relations.rows.map((row) => ({
          name: String(row.name || ""),
          rows: Number(row.rows || 0),
          tableBytes: Number(row.table_bytes || 0),
          indexBytes: Number(row.index_bytes || 0),
          totalBytes: Number(row.total_bytes || 0)
        })).filter((row) => Boolean(row.name));
        report.database.historyBreakdown = historyBreakdown.rows.map((row) => ({
          storeKey: String(row.store_key || ""),
          reason: String(row.reason || ""),
          rows: Number(row.rows || 0),
          oldestAt: row.oldest_at ? new Date(String(row.oldest_at)).toISOString() : "",
          newestAt: row.newest_at ? new Date(String(row.newest_at)).toISOString() : "",
          estimatedAverageValueBytes: Number(row.estimated_average_value_bytes || 0)
        })).filter((row) => Boolean(row.storeKey));
        const limitMb = Number(process.env.DATABASE_STORAGE_LIMIT_MB || 0);
        if (limitMb > 0) {
          report.database.limitBytes = limitMb * 1024 * 1024;
          report.database.usedPercent = Math.round((sizeBytes / report.database.limitBytes) * 1000) / 10;
          if (report.database.usedPercent >= 80) report.database.warning = "Database sắp đầy. Nên nâng cấp dung lượng hoặc dọn dữ liệu không cần thiết.";
        } else {
          report.database.warning = "Chưa cấu hình DATABASE_STORAGE_LIMIT_MB nên chưa tính được cảnh báo sắp đầy chính xác.";
        }
      }
    } catch (error) {
      report.database.error = error instanceof Error ? error.message : String(error);
    }
  } else {
    report.database.warning = hasR2Store()
      ? "Đơn hàng đang được lưu bền vững trong Cloudflare R2 mã hóa; database URL hiện là tùy chọn."
      : "Chưa có database URL. Production nên dùng database thật để đơn hàng không phụ thuộc server tạm.";
  }

  try {
    report.r2.configured = hasR2Store();
    if (report.r2.configured) {
      await writeR2Text("blanwhi/health/last-check.json", JSON.stringify({ checkedAt: new Date().toISOString() }));
      report.r2.ok = true;
      report.r2.warning = "R2 đang kết nối được. Muốn báo sắp hết dung lượng chính xác cần thêm Cloudflare API token có quyền đọc usage/quota.";
    } else {
      report.r2.warning = "Chưa cấu hình R2. Ảnh production nên lưu ở R2 hoặc kho object storage tương đương.";
    }
  } catch (error) {
    report.r2.error = error instanceof Error ? error.message : String(error);
  }

  try {
    await mkdir(writableDataDir(), { recursive: true });
    report.local.sizeBytes = await directorySize(writableDataDir());
    report.local.ok = true;
  } catch (error) {
    report.local.error = error instanceof Error ? error.message : String(error);
  }

  return report;
}

export async function ensureJsonFile<T>(filename: string, fallback: T) {
  const dir = writableDataDir();
  const file = path.join(dir, filename);
  await mkdir(dir, { recursive: true });
  try {
    await readFile(file, "utf8");
  } catch {
    let seed = fallback;
    try {
      seed = JSON.parse(await readFile(path.join(process.cwd(), "data", filename), "utf8")) as T;
    } catch {
      seed = fallback;
    }
    await writeFile(file, JSON.stringify(seed, null, 2), "utf8");
  }
  return file;
}

async function readJsonStoreUncached<T>(filename: string, fallback: T): Promise<T> {
  let databaseReadError: unknown;
  if (shouldUseDatabaseJsonStore(filename)) {
    try {
      await ensureDatabaseSchema();
      const pool = await getPool();
      if (pool) {
        const key = toStoreKey(filename);
        const result = await retryDatabaseRead(() => pool.query("select store_value from blanwhi_store where store_key = $1", [key]));
        if (result.rows[0]?.store_value !== undefined) return result.rows[0].store_value as T;

        // A configured database is the sole live source. If its catalog row is
        // missing, fail visibly instead of silently restoring an older R2 copy.
        if (filename === "site-content.json") {
          throw new Error("SITE_CONTENT_DATABASE_SEED_REQUIRED");
        }

        const file = await ensureJsonFile<T>(filename, fallback);
        let seed = fallback;
        try {
          seed = JSON.parse(await readFile(file, "utf8")) as T;
        } catch {
          seed = fallback;
        }
        await writeJsonStore(filename, seed);
        return seed;
      }
    } catch (error) {
      warnBlobFallback(`read database ${filename}`, error);
      databaseReadError = error;
    }
  }

  // R2 is only the bootstrap source when Postgres is not configured. Once the
  // catalog lives in Postgres, serving an older R2 copy during a transient
  // database error can make published products disappear or restore old image
  // URLs on the storefront.
  if (!hasDatabase() && hasR2Store() && filename === "site-content.json") {
    try {
      const saved = await readR2JsonStore<T>();
      if (saved !== null) return saved;
    } catch (error) {
      warnBlobFallback("read R2 " + filename, error);
    }
  }

  // Never replace the live catalog with repository defaults when Postgres is
  // configured but temporarily unavailable or its first R2 seed cannot be read.
  if (filename === "site-content.json" && hasDatabase()) {
    throw databaseReadError instanceof Error
      ? databaseReadError
      : new Error("SITE_CONTENT_DATABASE_UNAVAILABLE");
  }

  if (hasR2Store() && ["orders.json", "deleted-orders.json", "integrations.json", "pancake-logs.json", "pancake-queue.json", "pancake-links.json"].includes(filename)) {
    try {
      const saved = await readEncryptedR2JsonStore<T>(filename);
      if (saved !== null) return saved;
    } catch (error) {
      warnBlobFallback("read encrypted R2 " + filename, error);
    }
  }

  if (shouldUseBlobStore(filename)) {
    try {
      const saved = await readBlobJsonStore<T>();
      if (saved !== null) return saved;
    } catch (error) {
      warnBlobFallback(`read ${filename}`, error);
    }
  }

  if (shouldUseEncryptedBlobStore(filename)) {
    try {
      const saved = await readEncryptedBlobJsonStore<T>(filename);
      if (saved !== null) return saved;
    } catch (error) {
      warnBlobFallback(`read ${filename}`, error);
    }
  }

  const file = await ensureJsonFile<T>(filename, fallback);
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

const jsonStoreReadRequests = new Map<string, Promise<unknown>>();

export async function readJsonStore<T>(filename: string, fallback: T): Promise<T> {
  // A lock holder must read what is committed now. Joining a read that started
  // before the lock was taken returns a stale value and loses a stock update.
  if (activeLockClient()) return readJsonStoreUncached(filename, fallback);
  const current = jsonStoreReadRequests.get(filename) as Promise<T> | undefined;
  if (current) return current;

  const request = readJsonStoreUncached(filename, fallback);
  jsonStoreReadRequests.set(filename, request);
  try {
    return await request;
  } finally {
    if (jsonStoreReadRequests.get(filename) === request) jsonStoreReadRequests.delete(filename);
  }
}

export async function readAuthoritativeJsonStore<T>(filename: string): Promise<T> {
  if (!shouldUseDatabaseJsonStore(filename)) {
    throw new Error(`DATABASE_STORE_REQUIRED:${toStoreKey(filename)}`);
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await ensureDatabaseSchema();
      const pool = await getPool();
      if (!pool) throw new Error("DATABASE_UNAVAILABLE");
      const key = toStoreKey(filename);
      const result = await pool.query("select store_value from blanwhi_store where store_key = $1", [key]);
      if (result.rows[0]?.store_value === undefined) throw new Error(`DATABASE_STORE_MISSING:${key}`);
      return result.rows[0].store_value as T;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 75 * (attempt + 1)));
    }
  }

  throw lastError instanceof Error ? lastError : new Error("DATABASE_STORE_UNAVAILABLE");
}

/**
 * For settings where a wrong value is worse than an error (for example which
 * Pancake shop receives new orders). The fallback is used only when the row has
 * never been saved; a failed database read throws instead of being hidden.
 */
export async function readCriticalJsonStore<T>(filename: string, fallback: T): Promise<T> {
  if (!shouldUseDatabaseJsonStore(filename)) return readJsonStore<T>(filename, fallback);
  try {
    return await readAuthoritativeJsonStore<T>(filename);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === `DATABASE_STORE_MISSING:${toStoreKey(filename)}`) return fallback;
    console.error(`[BLANWHI storage] critical read ${filename} failed. ${message}`);
    throw Object.assign(new Error("Hệ thống đang bận. Vui lòng thử lại sau vài giây."), {
      status: 503,
      code: "CRITICAL_STORE_UNAVAILABLE",
      cause: error
    });
  }
}

export async function readJsonStoreVersionDatabaseStatus(filename: string): Promise<{ ok: boolean; updatedAt: string }> {
  if (!hasDatabase()) return { ok: false, updatedAt: "" };
  try {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) return { ok: false, updatedAt: "" };
    const result = await pool.query(
      "select updated_at from blanwhi_store where store_key = $1 limit 1",
      [toStoreKey(filename)]
    );
    const updatedAt = result.rows[0]?.updated_at;
    return { ok: Boolean(updatedAt), updatedAt: updatedAt ? new Date(String(updatedAt)).toISOString() : "" };
  } catch (error) {
    warnBlobFallback(`read database store version ${filename}`, error);
    return { ok: false, updatedAt: "" };
  }
}

export async function readJsonStoreFallbackStores<T>(filename: string, fallback: T): Promise<T> {
  if (hasR2Store() && filename === "site-content.json") {
    try {
      const saved = await readR2JsonStore<T>();
      if (saved !== null) return saved;
    } catch (error) {
      warnBlobFallback("read R2 fallback " + filename, error);
    }
  }

  if (hasR2Store() && ["orders.json", "deleted-orders.json", "integrations.json", "pancake-logs.json", "pancake-queue.json", "pancake-links.json"].includes(filename)) {
    try {
      const saved = await readEncryptedR2JsonStore<T>(filename);
      if (saved !== null) return saved;
    } catch (error) {
      warnBlobFallback("read encrypted R2 fallback " + filename, error);
    }
  }

  if (shouldUseBlobStore(filename)) {
    try {
      const saved = await readBlobJsonStore<T>();
      if (saved !== null) return saved;
    } catch (error) {
      warnBlobFallback("read Blob fallback " + filename, error);
    }
  }

  if (shouldUseEncryptedBlobStore(filename)) {
    try {
      const saved = await readEncryptedBlobJsonStore<T>(filename);
      if (saved !== null) return saved;
    } catch (error) {
      warnBlobFallback("read encrypted Blob fallback " + filename, error);
    }
  }

  const file = await ensureJsonFile<T>(filename, fallback);
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export async function readKeyedJsonStoreDatabaseStatus<T>(namespace: string): Promise<{ ok: boolean; records: Record<string, T> }> {
  if (!hasDatabase()) return { ok: false, records: {} };
  try {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) return { ok: false, records: {} };
    const result = await retryDatabaseRead(() => pool.query(
      "select item_key, item_value from blanwhi_keyed_store where namespace = $1",
      [namespace]
    ));
    return {
      ok: true,
      records: Object.fromEntries(result.rows.map((row) => [String(row.item_key), row.item_value as T])) as Record<string, T>
    };
  } catch (error) {
    warnBlobFallback(`read database keyed store ${namespace}`, error);
    return { ok: false, records: {} };
  }
}

export async function readKeyedJsonStoreDatabase<T>(namespace: string) {
  return (await readKeyedJsonStoreDatabaseStatus<T>(namespace)).records;
}

export async function readKeyedJsonRecordDatabaseStatus<T>(namespace: string, itemKey: string): Promise<{ ok: boolean; record: T | null }> {
  if (!hasDatabase()) return { ok: false, record: null };
  try {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) return { ok: false, record: null };
    const result = await pool.query(
      "select item_value from blanwhi_keyed_store where namespace = $1 and item_key = $2 limit 1",
      [namespace, itemKey]
    );
    return { ok: true, record: (result.rows[0]?.item_value as T | undefined) ?? null };
  } catch (error) {
    warnBlobFallback(`read database keyed record ${namespace}/${itemKey}`, error);
    return { ok: false, record: null };
  }
}

export async function readKeyedJsonRecordsDatabaseStatus<T>(
  namespace: string,
  itemKeys: string[]
): Promise<{ ok: boolean; records: Record<string, T> }> {
  if (!hasDatabase()) return { ok: false, records: {} };
  const keys = Array.from(new Set(itemKeys.map((key) => String(key || "").trim()).filter(Boolean))).slice(0, 500);
  if (!keys.length) return { ok: true, records: {} };
  try {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) return { ok: false, records: {} };
    const result = await pool.query(
      "select item_key, item_value from blanwhi_keyed_store where namespace = $1 and item_key = any($2::text[])",
      [namespace, keys]
    );
    return {
      ok: true,
      records: Object.fromEntries(result.rows.map((row) => [String(row.item_key), row.item_value as T])) as Record<string, T>
    };
  } catch (error) {
    warnBlobFallback(`read selected database keyed records ${namespace}`, error);
    return { ok: false, records: {} };
  }
}

export async function findKeyedJsonRecordsByFieldDatabaseStatus<T>(
  namespace: string,
  field: string,
  value: string,
  limit = 500
): Promise<{ ok: boolean; records: Record<string, T> }> {
  if (!hasDatabase()) return { ok: false, records: {} };
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) return { ok: true, records: {} };
  try {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) return { ok: false, records: {} };
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const result = await pool.query(
      `select item_key, item_value
       from blanwhi_keyed_store
       where namespace = $1 and item_value ->> $2 = $3
       order by updated_at desc
       limit $4`,
      [namespace, field, normalizedValue, safeLimit]
    );
    return {
      ok: true,
      records: Object.fromEntries(result.rows.map((row) => [String(row.item_key), row.item_value as T])) as Record<string, T>
    };
  } catch (error) {
    warnBlobFallback(`find database keyed records ${namespace}/${field}`, error);
    return { ok: false, records: {} };
  }
}

export async function readStoredOrderSummary() {
  await ensureDatabaseSchema();
  const pool = await getPool();
  if (!pool) throw new Error("Order database unavailable.");
  const { rows } = await pool.query(
    `with orders as (
       select upper(trim(item_value ->> 'code')) as code,
              nullif(item_value ->> 'createdAt', '') as created_at,
              nullif(item_value ->> 'updatedAt', '') as updated_at
       from blanwhi_keyed_store where namespace = 'order-records'
     ), deleted_codes as (
       select upper(trim(coalesce(item_value ->> 'code', ''))) as code
       from blanwhi_keyed_store where namespace = 'deleted-order-records'
       union
       select upper(trim(coalesce(item_value ->> 'shortCode', '')))
       from blanwhi_keyed_store where namespace = 'deleted-order-records'
     ), live_orders as (
       select distinct on (code) code, created_at, updated_at
       from orders
       where code <> '' and not exists (
         select 1 from deleted_codes d
         where d.code = orders.code
            or d.code = regexp_replace(orders.code, '^BLW-[0-9]{2}([0-9]{12}-[A-Z0-9]{5})$', 'BLW-' || chr(92) || '1')
       )
       order by code, coalesce(updated_at, created_at) desc nulls last
     )
     select count(*)::int as count,
            (select created_at from live_orders
             order by coalesce(created_at, updated_at) desc nulls last limit 1) as last_created_at,
            max(coalesce(updated_at, created_at)) as last_updated_at
     from live_orders`
  );
  const row = rows[0];
  return { count: Number(row.count), lastCreatedAt: row.last_created_at || "", lastUpdatedAt: row.last_updated_at || "" };
}

export async function findStoredOrdersByPancakeId<T>(remoteId: string): Promise<T[]> {
  await ensureDatabaseSchema();
  const pool = await getPool();
  if (!pool) throw new Error("Order database unavailable.");
  const result = await pool.query(
    `select item_value
     from blanwhi_keyed_store
     where namespace = 'order-records'
       and upper(btrim(item_value ->> 'pancakeOrderId')) = $1`,
    [remoteId]
  );
  return result.rows.map((row) => row.item_value as T);
}

export async function findKeyedJsonRecordByFieldDatabaseStatus<T>(
  namespace: string,
  field: string,
  value: string
): Promise<{ ok: boolean; record: T | null }> {
  if (!hasDatabase()) return { ok: false, record: null };
  try {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) return { ok: false, record: null };
    const result = await pool.query(
      "select item_value from blanwhi_keyed_store where namespace = $1 and item_value ->> $2 = $3 limit 1",
      [namespace, field, value]
    );
    return { ok: true, record: (result.rows[0]?.item_value as T | undefined) ?? null };
  } catch (error) {
    warnBlobFallback(`find database keyed record ${namespace}/${field}`, error);
    return { ok: false, record: null };
  }
}

export async function readKeyedJsonStoreDatabaseBackups<T>(namespace: string) {
  try {
    return await readDatabaseKeyedBackupR2Records<T>(namespace);
  } catch (error) {
    warnBlobFallback(`read database keyed backup ${namespace}`, error);
    return {};
  }
}

export async function readKeyedJsonStoreFallbackStores<T>(namespace: string, fallback: Record<string, T> = {}) {
  if (hasR2Store()) {
    try {
      const [indexed, legacy] = await Promise.all([
        readKeyedR2Index<T>(namespace),
        readJsonStoreFallbackStores<Record<string, T>>(namespace + ".json", fallback)
      ]);
      if (indexed) return { ...legacy, ...indexed };
      const records = await readKeyedR2Records<T>(namespace);
      if (records) return { ...legacy, ...records };
      if (Object.keys(legacy).length) return legacy;
    } catch (error) {
      warnBlobFallback("read R2 keyed fallback store " + namespace, error);
    }
  }

  if (hasBlobStore()) {
    try {
      const indexed = await readKeyedBlobIndex<T>(namespace);
      const legacy = await readJsonStoreFallbackStores<Record<string, T>>(namespace + ".json", fallback);
      if (indexed) return { ...legacy, ...indexed };
      if (Object.keys(legacy).length) return legacy;
    } catch (error) {
      warnBlobFallback("read Blob keyed fallback store " + namespace, error);
    }
  }

  return readJsonStoreFallbackStores<Record<string, T>>(namespace + ".json", fallback);
}

export async function readKeyedJsonStore<T>(namespace: string, fallback: Record<string, T> = {}) {
  if (hasDatabase()) {
    const result = await readKeyedJsonStoreDatabaseStatus<T>(namespace);
    if (result.ok) return result.records;
    return readKeyedJsonStoreFallbackStores<T>(namespace, fallback);
  }
  if (hasR2Store()) {
    try {
      const [indexed, records] = await Promise.all([
        readKeyedR2Index<T>(namespace),
        readKeyedR2Records<T>(namespace)
      ]);
      if (indexed || records) {
        const legacy = await readJsonStore<Record<string, T>>(namespace + ".json", fallback);
        return { ...legacy, ...(indexed || {}), ...(records || {}) };
      }
    } catch (error) {
      warnBlobFallback("read R2 keyed store " + namespace, error);
    }
  }
  if (hasBlobStore()) {
    try {
      const indexed = await readKeyedBlobIndex<T>(namespace);
      if (indexed) {
        const legacy = await readJsonStore<Record<string, T>>(`${namespace}.json`, fallback);
        return { ...legacy, ...indexed };
      }

      // One-time migration for stores created before the compact index existed.
      // Avoid Blob.list() on every request because it consumes the limited
      // advanced-operations quota and can suspend the whole store.
      const { get, list } = await import("@vercel/blob");
      const prefix = `blanwhi/private-keyed/${namespace}/`;
      const result = await list({ prefix, limit: 1000 });
      if (result.blobs.length) {
        const entries = await Promise.all(result.blobs.map(async (blob) => {
          try {
            const saved = await get(blob.pathname, { access: "public", useCache: false });
            if (!saved || saved.statusCode !== 200) return null;
            const encodedKey = blob.pathname.slice(prefix.length).replace(/\.enc\.json$/, "");
            const key = Buffer.from(encodedKey, "base64url").toString("utf8");
            return [key, await decryptJson<T>(await new Response(saved.stream).text())] as const;
          } catch {
            return null;
          }
        }));
        const legacy = await readJsonStore<Record<string, T>>(`${namespace}.json`, fallback);
        const merged = { ...legacy, ...Object.fromEntries(entries.filter((entry) => entry !== null)) };
        await writeKeyedBlobIndex(namespace, merged);
        return merged;
      }
    } catch (error) {
      warnBlobFallback(`read keyed store ${namespace}`, error);
    }
  }
  return readJsonStore<Record<string, T>>(`${namespace}.json`, fallback);
}

export async function writeKeyedJsonRecord<T>(namespace: string, itemKey: string, value: T) {
  if (hasDatabase()) {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (pool) {
      const serialized = JSON.stringify(value);
      const saved = await retryDatabaseWrite(() => pool.query(
        `with saved as (
           insert into blanwhi_keyed_store (namespace, item_key, item_value, updated_at)
           values ($1, $2, $3::jsonb, now())
           on conflict (namespace, item_key)
           do update set item_value = excluded.item_value, updated_at = now()
           where blanwhi_keyed_store.item_value is distinct from excluded.item_value
           returning namespace, item_key, item_value
         ), history as (
           insert into blanwhi_keyed_store_history (namespace, item_key, item_value, reason)
           select namespace, item_key, item_value, 'after-write' from saved
         ), backup as (
           insert into blanwhi_backup_outbox (namespace, item_key, item_value, attempts, last_error, updated_at)
           select namespace, item_key, item_value, 0, null, now() from saved
           on conflict (namespace, item_key)
           do update set item_value = excluded.item_value, attempts = 0, last_error = null, updated_at = now()
         )
         select 1 as changed from saved`,
        [namespace, itemKey, serialized]
      ), 6);
      // The primary row, immutable history and durable backup outbox commit in
      // one database statement. R2 mirroring is drained by cron, never checkout.
      if (!saved.rows.length) return value;
      return value;
    }
  }
  return withDataStoreLock(`keyed-store:${namespace}`, async () => {
    if (hasR2Store()) {
      const indexed = await readKeyedR2Index<T>(namespace) || {};
      await Promise.all([
        writeKeyedR2Record(namespace, itemKey, value),
        writeKeyedR2Index(namespace, { ...indexed, [itemKey]: value })
      ]);
      return value;
    }
    if (hasBlobStore()) {
      const { put } = await import("@vercel/blob");
      const encodedKey = Buffer.from(itemKey, "utf8").toString("base64url");
      await put(`blanwhi/private-keyed/${namespace}/${encodedKey}.enc.json`, await encryptJson(value), {
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: true,
        cacheControlMaxAge: 60,
        contentType: "application/json"
      });
      const indexed = await readKeyedBlobIndex<T>(namespace) || {};
      await writeKeyedBlobIndex(namespace, { ...indexed, [itemKey]: value });
      return value;
    }
    const current = await readJsonStore<Record<string, T>>(`${namespace}.json`, {});
    await writeJsonStore(`${namespace}.json`, { ...current, [itemKey]: value });
    return value;
  });
}

export async function readKeyedJsonStoreHistory<T>(namespace: string, itemKey?: string, limit = 250): Promise<T[]> {
  if (!hasDatabase()) return [];
  await ensureDatabaseSchema();
  const pool = await getPool();
  if (!pool) return [];
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const result = itemKey
    ? await pool.query(
      `select item_value
       from blanwhi_keyed_store_history
       where namespace = $1 and item_key = $2
       order by created_at desc, id desc
       limit $3`,
      [namespace, itemKey, safeLimit]
    )
    : await pool.query(
      `select item_value
       from blanwhi_keyed_store_history
       where namespace = $1
       order by created_at desc, id desc
       limit $2`,
      [namespace, safeLimit]
    );
  return result.rows
    .map((row) => row.item_value as T)
    .filter((value): value is T => value !== undefined && value !== null);
}

export async function writeKeyedJsonRecords<T>(namespace: string, values: Record<string, T>) {
  const entries = Object.entries(values).filter(([key]) => Boolean(key));
  if (!entries.length) return values;

  if (hasDatabase()) {
    const concurrency = 3;
    for (let index = 0; index < entries.length; index += concurrency) {
      await Promise.all(entries.slice(index, index + concurrency).map(([itemKey, value]) => (
        writeKeyedJsonRecord(namespace, itemKey, value)
      )));
    }
    return values;
  }

  if (hasR2Store()) {
    const indexed = await readKeyedR2Index<T>(namespace) || {};
    await Promise.all([
      ...entries.map(([itemKey, value]) => writeKeyedR2Record(namespace, itemKey, value)),
      writeKeyedR2Index(namespace, { ...indexed, ...Object.fromEntries(entries) })
    ]);
    return values;
  }

  if (hasBlobStore()) {
    await Promise.all(entries.map(([itemKey, value]) => writeKeyedJsonRecord(namespace, itemKey, value)));
    return values;
  }

  const current = await readJsonStore<Record<string, T>>(`${namespace}.json`, {});
  await writeJsonStore(`${namespace}.json`, { ...current, ...Object.fromEntries(entries) });
  return values;
}

export async function readEphemeralJsonRecord<T>(namespace: string, itemKey: string): Promise<T | null> {
  if (hasDatabase()) {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) return null;
    const result = await pool.query(
      `select item_value
       from blanwhi_ephemeral_store
       where namespace = $1 and item_key = $2 and expires_at > now()
       limit 1`,
      [namespace, itemKey]
    );
    return (result.rows[0]?.item_value as T | undefined) ?? null;
  }
  const records = await readJsonStore<Record<string, T>>(`${namespace}-ephemeral.json`, {});
  return records[itemKey] ?? null;
}

export async function writeEphemeralJsonRecord<T>(
  namespace: string,
  itemKey: string,
  value: T,
  clientUpdatedAt: number,
  ttlSeconds: number
) {
  const safeUpdatedAt = Math.max(0, Math.floor(clientUpdatedAt));
  const safeTtlSeconds = Math.max(60, Math.min(60 * 60 * 24 * 90, Math.floor(ttlSeconds)));
  if (hasDatabase()) {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) throw new Error("Không kết nối được database lưu giỏ hàng.");
    await retryDatabaseWrite(() => pool.query(
      `insert into blanwhi_ephemeral_store
         (namespace, item_key, item_value, client_updated_at, updated_at, expires_at)
       values ($1, $2, $3::jsonb, $4, now(), now() + make_interval(secs => $5::integer))
       on conflict (namespace, item_key)
       do update set
         item_value = excluded.item_value,
         client_updated_at = excluded.client_updated_at,
         updated_at = now(),
         expires_at = excluded.expires_at
       where excluded.client_updated_at >= blanwhi_ephemeral_store.client_updated_at`,
      [namespace, itemKey, JSON.stringify(value), safeUpdatedAt, safeTtlSeconds]
    ), 4);
    // Dọn dữ liệu tạm hết hạn, không đụng tới bảng đơn hàng hoặc lịch sử đơn.
    if (Math.random() < 0.02) {
      void pool.query("delete from blanwhi_ephemeral_store where expires_at <= now()").catch(() => undefined);
    }
    return value;
  }
  return withDataStoreLock(`ephemeral:${namespace}`, async () => {
    const records = await readJsonStore<Record<string, T>>(`${namespace}-ephemeral.json`, {});
    await writeJsonStore(`${namespace}-ephemeral.json`, { ...records, [itemKey]: value });
    return value;
  });
}

export async function deleteEphemeralJsonRecord(namespace: string, itemKey: string) {
  if (hasDatabase()) {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (!pool) throw new Error("Không kết nối được database lưu giỏ hàng.");
    await pool.query("delete from blanwhi_ephemeral_store where namespace = $1 and item_key = $2", [namespace, itemKey]);
    return;
  }
  await withDataStoreLock(`ephemeral:${namespace}`, async () => {
    const records = await readJsonStore<Record<string, unknown>>(`${namespace}-ephemeral.json`, {});
    delete records[itemKey];
    await writeJsonStore(`${namespace}-ephemeral.json`, records);
  });
}

// Runs one action at a time per name across all server instances. Unlike
// withDataStoreLock it holds no database connection meanwhile, so it is safe
// around slow calls to Pancake. The lease expires if its server is killed.
export async function withExclusiveLease<T>(
  name: string,
  action: (waited: boolean) => Promise<T>,
  onBusy: () => Promise<T>,
  options: { ttlSeconds?: number; waitMs?: number; pollMs?: number } = {}
): Promise<T> {
  if (!hasDatabase()) return withDataStoreLock(`lease:${name}`, () => action(true));
  await ensureDatabaseSchema();
  const pool = await getPool();
  if (!pool) throw new Error("Không kết nối được database để giữ lượt xử lý.");
  const owner = crypto.randomUUID();
  const deadline = Date.now() + (options.waitMs ?? 8_000);
  let waited = false;
  for (;;) {
    const claimed = await pool.query(
      `insert into blanwhi_ephemeral_store as lease
         (namespace, item_key, item_value, client_updated_at, updated_at, expires_at)
       values ('exclusive-lease', $1, jsonb_build_object('owner', $2::text), 0, now(), now() + make_interval(secs => $3::integer))
       on conflict (namespace, item_key)
       do update set item_value = excluded.item_value, updated_at = now(), expires_at = excluded.expires_at
       where lease.expires_at <= now()
       returning item_key`,
      [name, owner, Math.max(10, Math.floor(options.ttlSeconds ?? 180))]
    );
    if (claimed.rows.length) break;
    if (Date.now() >= deadline) return onBusy();
    waited = true;
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 400));
  }
  try {
    return await action(waited);
  } finally {
    // An expired lease may already belong to someone else: delete only ours.
    await pool.query(
      "delete from blanwhi_ephemeral_store where namespace = 'exclusive-lease' and item_key = $1 and item_value->>'owner' = $2",
      [name, owner]
    ).catch(() => undefined);
  }
}

export async function readJsonStoreHistory<T>(filename: string, limit = 100): Promise<T[]> {
  const safeLimit = Math.max(1, Math.min(250, Math.floor(limit)));
  const history: T[] = [];

  if (hasDatabase()) {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (pool) {
      const result = await pool.query(
        `select store_value
         from blanwhi_store_history
         where store_key = $1
         order by created_at desc
         limit $2`,
        [toStoreKey(filename), safeLimit]
      );
      history.push(...result.rows
        .map((row) => row.store_value as T)
        .filter((value): value is T => value !== undefined && value !== null));
    }
  }

  if (shouldUseBlobStore(filename)) {
    const { get, list } = await import("@vercel/blob");
    const result = await list({ prefix: "blanwhi/content-history/site-content-", limit: safeLimit });
    const blobs = [...result.blobs]
      .sort((left, right) => right.uploadedAt.getTime() - left.uploadedAt.getTime())
      .slice(0, safeLimit);
    const values = await Promise.all(blobs.map(async (blob) => {
      try {
        const saved = await get(blob.pathname, { access: "public", useCache: false });
        if (!saved || saved.statusCode !== 200) return null;
        return JSON.parse(await new Response(saved.stream).text()) as T;
      } catch {
        return null;
      }
    }));
    history.push(...values.filter((value) => value !== null) as T[]);
  }

  if (history.length > 0) return history;

  if (hasR2Store() && ["orders.json", "deleted-orders.json", "integrations.json", "pancake-logs.json", "pancake-queue.json", "pancake-links.json"].includes(filename)) {
    try {
      const values = await readEncryptedR2JsonStoreHistory<T>(filename, safeLimit);
      if (values.length > 0) return values;
    } catch (error) {
      warnBlobFallback("read encrypted R2 history " + filename, error);
    }
  }

  const backupDir = path.join(writableDataDir(), "backups", toStoreKey(filename));
  try {
    const files = (await readdir(backupDir))
      .filter((name) => name.endsWith(".json"))
      .sort((left, right) => right.localeCompare(left))
      .slice(0, safeLimit);
    const values = await Promise.all(files.map(async (name) => {
      try {
        return JSON.parse(await readFile(path.join(backupDir, name), "utf8")) as T;
      } catch {
        return null;
      }
    }));
    return values.filter((value) => value !== null) as T[];
  } catch {
    return [];
  }
}

export async function writeJsonStore<T>(filename: string, value: T, options: JsonStoreWriteOptions = {}) {
  if (shouldUseDatabaseJsonStore(filename)) {
    await ensureDatabaseSchema();
    const pool = await getPool();
    if (pool) {
      const key = toStoreKey(filename);
      try {
        if (filename === "site-content.json" && options.inventoryEvent) {
          const event = options.inventoryEvent;
          await pool.query(
            `with incoming as (
               select $6::text as store_key, $7::jsonb as store_value
             ), saved as (
               insert into blanwhi_store (store_key, store_value, updated_at)
               select store_key, store_value, now()
               from incoming
               on conflict (store_key)
               do update set store_value = excluded.store_value, updated_at = now()
               returning store_key
             ), inventory_event as (
               insert into blanwhi_inventory_events
                 (operation_id, order_code, source, direction, changes, created_at)
               select $1, $2, $3, $4, $5::jsonb, now()
               from saved
               returning id
             )
             select 1 as changed from saved`,
            [
              event.operationId,
              event.orderCode || null,
              event.source,
              event.direction,
              JSON.stringify(event.changes),
              key,
              JSON.stringify(value)
            ]
          );
          return value;
        }
        await pool.query(
          `with incoming as (
             select $1::text as store_key, $2::jsonb as store_value
           ),
           previous as (
             select current.store_key, current.store_value
             from blanwhi_store current
             join incoming on incoming.store_key = current.store_key
             where current.store_value is distinct from incoming.store_value
           ),
           backup as (
             insert into blanwhi_store_history (store_key, store_value, reason)
             select store_key, store_value, 'before-write'
             from previous
             returning id
           )
           insert into blanwhi_store (store_key, store_value, updated_at)
           select store_key, store_value, now()
           from incoming
           on conflict (store_key)
           do update set store_value = excluded.store_value, updated_at = now()`,
          [key, JSON.stringify(value)]
        );
        const retention = boundedStoreHistoryRetention[key];
        if (retention) {
          await pool.query(
            `delete from blanwhi_store_history
             where id in (
               select id
               from blanwhi_store_history
               where store_key = $1 and reason = 'before-write'
               order by created_at desc, id desc
               offset $2
               limit 500
             )`,
            [key, retention]
          ).catch((cleanupError) => warnBlobFallback(`prune bounded history ${key}`, cleanupError));
        }
      } catch (error) {
        throwStoreWriteError(error);
      }
      return value;
    }
  }

  if (hasR2Store() && filename === "site-content.json") {
    return writeR2JsonStore(value);
  }

  if (hasR2Store() && ["orders.json", "deleted-orders.json", "integrations.json", "pancake-logs.json", "pancake-queue.json", "pancake-links.json"].includes(filename)) {
    return writeEncryptedR2JsonStore(filename, value);
  }

  if (shouldUseBlobStore(filename)) {
    return writeBlobJsonStore(value);
  }

  if (shouldUseEncryptedBlobStore(filename)) {
    return writeEncryptedBlobJsonStore(filename, value);
  }

  const file = await ensureJsonFile<T>(filename, value);
  await backupJsonFile(file, toStoreKey(filename));
  try {
    await writeFile(file, JSON.stringify(value, null, 2), "utf8");
  } catch (error) {
    throwStoreWriteError(error);
  }
  return value;
}
