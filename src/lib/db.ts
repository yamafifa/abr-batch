import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "../generated/prisma/client.js";
import { databaseConfig } from "./database-url.js";

export function createPrisma(): PrismaClient {
  const adapter = new PrismaMariaDb({
    ...databaseConfig(),
    connectionLimit: 5,
    // MySQL 8.4 の caching_sha2_password で、再起動直後の最初のログインに必要（TLS を使わないため）。
    // 公開鍵をサーバーから受け取るので、手元の Docker の DB に接続する前提の設定
    allowPublicKeyRetrieval: true,
  });
  return new PrismaClient({ adapter });
}
