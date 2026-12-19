/**
 * es:index：MySQL の mt_rsdtdsp_rsdt から、Elasticsearch の検索用インデックスを作り直す
 * - 新しいインデックス（rsdt_日時）に全件を入れてから、別名 rsdt を付け替える。作り直し中も AP の検索は止まらない
 * - MySQL は主キー順にキーセット方式で読む（v4 と同じ）。Elasticsearch には Bulk API でまとめて送る
 * - 件数が MySQL と合わなければ別名を付け替えず、作りかけのインデックスを消して止める
 * - 付け替えたあと、古いインデックス（rsdt_ で始まるもの）を消す
 *
 * 使い方: npm run es:index -- [--batch 1回に送る件数]
 */
import type { Connection } from "mariadb";
import { MAX_BATCH, readBatchArgs } from "./lib/args.js";
import { logEnd, logStart } from "./lib/batch-log.js";
import { buildIndex } from "./lib/es-build.js";
import { ALIAS, INDEX_PREFIX } from "./lib/es.js";
import { createConnection } from "./lib/mariadb.js";
import { report } from "./lib/measure.js";
import { ALL_COLUMNS, KEY_COLUMNS, type Row } from "./lib/rsdt-columns.js";
import { stampJst } from "./lib/time.js";

const { options } = readBatchArgs({
  usage: "npm run es:index -- [--batch 1回に送る件数]",
  options: { batch: { type: "int", min: 1, max: MAX_BATCH, default: 5000 } },
});
const batchSize = options.batch;

const TABLE = "mt_rsdtdsp_rsdt";

/** キーセット方式の WHERE 句（v4 と同じ。行値の比較は範囲検索にならないので展開する） */
function keysetWhere(last: Row): { sql: string; params: (string | null)[] } {
  const ors: string[] = [];
  const params: (string | null)[] = [];
  KEY_COLUMNS.forEach((col, i) => {
    const ands = KEY_COLUMNS.slice(0, i).map((c) => {
      params.push(last[c]);
      return `\`${c}\` = ?`;
    });
    ands.push(`\`${col}\` > ?`);
    params.push(last[col]);
    ors.push(`(${ands.join(" AND ")})`);
  });
  return { sql: ors.join(" OR "), params };
}

const COLS_SQL = ALL_COLUMNS.map((c) => `\`${c}\``).join(", ");
const ORDER_SQL = KEY_COLUMNS.map((c) => `\`${c}\``).join(", ");

async function* dbPages(conn: Connection, pageSize: number): AsyncGenerator<Row[]> {
  let last: Row | undefined;
  for (;;) {
    const where = last ? keysetWhere(last) : { sql: "1", params: [] };
    const rows: Row[] = await conn.query(
      `SELECT ${COLS_SQL} FROM ${TABLE} WHERE ${where.sql} ORDER BY ${ORDER_SQL} LIMIT ${pageSize}`,
      where.params,
    );
    if (rows.length > 0) yield rows;
    if (rows.length < pageSize) return;
    last = rows[rows.length - 1];
  }
}

// ---- 本体 ----

const BATCH = "es:index";
const startedAt = process.hrtime.bigint();
const index = `${INDEX_PREFIX}${stampJst()}`;
logStart(BATCH, { index, batchSize });

let conn: Connection | undefined;
const progress = { count: 0 };

try {
  conn = await createConnection({ dateStrings: true });

  const db = conn;
  const countDb = async (): Promise<number> =>
    Number(((await db.query(`SELECT COUNT(*) AS n FROM ${TABLE}`)) as { n: bigint }[])[0]?.n ?? 0);
  const { deleted } = await buildIndex(index, dbPages(db, batchSize), countDb, progress);

  report(`es:index batch=${batchSize}`, progress.count, startedAt);
  console.log(`別名 ${ALIAS} → ${index}${deleted.length ? `（消した古いインデックス: ${deleted.join(", ")}）` : ""}`);
  logEnd(BATCH, "SUCCESS", startedAt, { index, count: progress.count, deleted });
} catch (e) {
  logEnd(BATCH, "FAILED", startedAt, { index, count: progress.count, error: String(e) });
  throw e;
} finally {
  await conn?.end();
}
