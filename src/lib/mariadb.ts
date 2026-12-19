import mariadb, { type Connection, type ConnectionConfig } from "mariadb";
import { databaseConfig } from "./database-url.js";

/** .env の DATABASE_URL で mariadb ドライバーの接続を作る */
export async function createConnection(
  extra: Partial<ConnectionConfig> = {},
): Promise<Connection> {
  const conn = await mariadb.createConnection({
    ...databaseConfig(),
    // MySQL 8.4 の caching_sha2_password で、再起動直後の最初のログインに必要（TLS を使わないため）。
    // 公開鍵をサーバーから受け取るので、手元の Docker の DB に接続する前提の設定
    allowPublicKeyRetrieval: true,
    ...extra,
  });
  // SQL を動かしていない間に接続が切れると、error イベントで知らされる。受け取らないと、その場でプロセスが落ちて、
  // FAILED のログも後始末も飛ばしてしまう。ここでは理由を出すだけにする（次に SQL を動かしたところで失敗する）
  conn.on("error", (err) => console.error(`DB との接続が切れました: ${err.message}`));
  return conn;
}
