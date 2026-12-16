import mariadb, { type Connection, type ConnectionConfig } from "mariadb";
import { databaseConfig } from "./database-url.js";

/** .env の DATABASE_URL で mariadb ドライバーの接続を作る */
export async function createConnection(
  extra: Partial<ConnectionConfig> = {},
): Promise<Connection> {
  return mariadb.createConnection({
    ...databaseConfig(),
    // MySQL 8.4 の caching_sha2_password で、再起動直後の最初のログインに必要（TLS を使わないため）。
    // 公開鍵をサーバーから受け取るので、手元の Docker の DB に接続する前提の設定
    allowPublicKeyRetrieval: true,
    ...extra,
  });
}
