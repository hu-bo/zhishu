import {
  DATABASE_CONNECT_TIMEOUT_MS,
  DATABASE_POOL_MAX,
  DATABASE_QUERY_TIMEOUT_MS,
  TENANT_MAX_ASSET_BYTES,
  loadConfig,
} from "../config.js";
import { createDatabase, createPool } from "../../database/index.js";
import { AssetRepository } from "../modules/assets/asset.repository.js";
import { AssetService } from "../modules/assets/asset.service.js";
import { AssetObjectStorage } from "../modules/assets/asset-storage.js";

const config = loadConfig();
if (
  !config.ASSET_STORAGE_ENDPOINT ||
  !config.ASSET_STORAGE_ACCESS_KEY_ID ||
  !config.ASSET_STORAGE_SECRET_ACCESS_KEY
) {
  throw new Error("Asset storage configuration is required to run orphan cleanup");
}

const pool = createPool({
  connectionString: config.DATABASE_URL,
  max: DATABASE_POOL_MAX,
  connectionTimeoutMillis: DATABASE_CONNECT_TIMEOUT_MS,
  query_timeout: DATABASE_QUERY_TIMEOUT_MS,
});
const storage = new AssetObjectStorage(config);

try {
  await storage.initialize();
  const service = new AssetService(new AssetRepository(createDatabase(pool)), storage, {
    maxBytes: 10_485_760,
    maxTenantBytes: TENANT_MAX_ASSET_BYTES,
    uploadTtlSeconds: 3_600, // 1 hour
    accessUrlTtlSeconds: 60,
    orphanRetentionSeconds: 86_400,
  });
  const result = await service.cleanOrphans();
  process.stdout.write(`Removed ${result.deleted} orphaned asset object(s).\n`);
} finally {
  await pool.end();
}
