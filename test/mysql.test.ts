/**
 * 本物の MySQL が要るテスト。テーブルを空にするので、使い捨ての DB だけで動かす
 * TEST_DATABASE_URL が無いとき（CI など）は飛ばす。動かし方は README の「テスト」
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import mariadb, { type Connection } from "mariadb";
import { FakeEs } from "./fake-es.js";
import { databaseConfig } from "../src/lib/database-url.js";
import { fold } from "../src/lib/fold.js";
import { ALL_COLUMNS } from "../src/lib/rsdt-columns.js";
import { NO_ES, assertNotShared, csvText, runBatch, tempDir } from "./helper.js";

const databaseUrl = process.env["TEST_DATABASE_URL"];
const TABLE = "mt_rsdtdsp_rsdt";
const IMPORTS = ["import-naive.ts", "import-v2.ts", "import-v3.ts", "import-v5.ts"];

describe("本物の MySQL", { skip: databaseUrl ? false : "TEST_DATABASE_URL が無い" }, () => {
  let conn: Connection;

  before(async () => {
    assertNotShared(databaseUrl!);
    const config = databaseConfig(databaseUrl);
    // テーブルを消すので、名前が test か、_test で終わる DB だけで動かす
    if (!/(^|_)test$/.test(config.database)) throw new Error("TEST_DATABASE_URL の DB 名が _test で終わっていないので止めました");
    conn = await mariadb.createConnection({
      ...config,
      allowPublicKeyRetrieval: true, multipleStatements: true,
    });
    await conn.query(`DROP TABLE IF EXISTS ${TABLE}`);
    const dir = fileURLToPath(new URL("../prisma/migrations/", import.meta.url));
    for (const d of readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
      await conn.query(readFileSync(join(dir, d, "migration.sql"), "utf8"));
    }
  });
  after(() => conn?.end());

  const state = async (): Promise<{ n: number; checksum: string }> => {
    const n = Number((await conn.query(`SELECT COUNT(*) AS n FROM ${TABLE}`))[0].n);
    const checksum = String((await conn.query(`CHECKSUM TABLE ${TABLE}`))[0].Checksum);
    return { n, checksum };
  };
  const run = (script: string, args: string[], cwd: string) =>
    runBatch(script, args, { cwd, databaseUrl: databaseUrl!, esUrl: NO_ES });
  /** バッチがつないでいる接続を、待っている間（SQL を動かしていないとき）に切る。切った数を返す */
  const killIdle = async (): Promise<number> => {
    const ids: { id: bigint }[] = await conn.query(
      "SELECT id FROM information_schema.processlist WHERE id <> CONNECTION_ID() AND user = SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AND command = 'Sleep'",
    );
    for (const { id } of ids) await conn.query(`KILL ${id}`);
    return ids.length;
  };
  const waitFor = async (ready: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !ready(); i++) await new Promise((ok) => setTimeout(ok, 50));
    assert.ok(ready(), "10 秒待っても、切る場面にならなかった");
  };
  const csv = (dir: string, name: string, text: string): string => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };

  test("取り込み 4 本は、どれも同じ中身になる", async (t) => {
    const cwd = tempDir(t);
    const file = csv(cwd, "in.csv", csvText(50));
    const sums = new Set<string>();
    for (const script of IMPORTS) {
      const r = await run(script, [file], cwd);
      assert.equal(r.code, 0, r.out);
      const s = await state();
      assert.equal(s.n, 50);
      sums.add(s.checksum);
    }
    assert.equal(sums.size, 1);
  });

  for (const script of [...IMPORTS, "sync-v4.ts"]) {
    test(`${script}：CSV のパスや中身が違っても、テーブルの中身は変わらない`, async (t) => {
      const cwd = tempDir(t);
      assert.equal((await run("import-v3.ts", [csv(cwd, "in.csv", csvText(50))], cwd)).code, 0);
      const before = await state();
      const bad = [
        join(cwd, "typo.csv"),
        csv(cwd, "columns.csv", csvText(50, { header: ALL_COLUMNS.join(",").replace(",remarks", "") })),
        ...(script === "import-v3.ts" ? [csv(cwd, "lf.csv", csvText(50, { eol: "\n" }))] : []),
      ];
      for (const file of bad) {
        assert.equal((await run(script, [file], cwd)).code, 1);
        assert.deepEqual(await state(), before);
      }
    });
  }

  test("sync:v4：追加・更新・削除の件数が合い、反映後は CSV と同じ中身になる", async (t) => {
    const cwd = tempDir(t);
    assert.equal((await run("import-v3.ts", [csv(cwd, "a.csv", csvText(50))], cwd)).code, 0);
    // 1 行目を消し、2 行目を変え、最後に 2 行足す
    const lines = csvText(52).split("\r\n");
    lines.splice(1, 1);
    lines[1] = lines[1]!.replace("内幸町", "外幸町");
    const file = csv(cwd, "b.csv", lines.join("\r\n"));

    const before = await state();
    const dry = await run("sync-v4.ts", ["--dry-run", file], cwd);
    assert.equal(dry.code, 0, dry.out);
    assert.deepEqual(await state(), before);

    const r = await run("sync-v4.ts", [file], cwd);
    assert.equal(r.code, 0, r.out);
    // 先に動かした dry-run の行も残っているので、最後の行だけを見る
    assert.match(r.batchLog.trimEnd().split("\n").at(-1)!, /status="SUCCESS".*unchanged=48 insert=2 update=1 delete=1/);
    const synced = await state();
    assert.equal((await run("import-v3.ts", [file], cwd)).code, 0);
    assert.deepEqual(await state(), synced);
  });

  test("sync:v4：主キーが重複した大きい CSV でも、すぐ終わって FAILED が残る", async (t) => {
    const cwd = tempDir(t);
    assert.equal((await run("import-v3.ts", [csv(cwd, "a.csv", csvText(50))], cwd)).code, 0);
    const before = await state();
    const lines = csvText(50).trimEnd().split("\r\n");
    // 同じ主キーの行をたくさん並べて、重複が見つかったときに sort がまだ出力中の状態にする
    const file = csv(cwd, "dup.csv", [...lines, ...Array(200_000).fill(lines[1])].join("\r\n") + "\r\n");
    const r = await run("sync-v4.ts", [file], cwd);
    assert.equal(r.signal, null, "終わらないので止めた");
    assert.equal(r.code, 1, r.out);
    assert.match(r.batchLog, /status="FAILED".*主キーの重複/);
    assert.deepEqual(await state(), before);
  });

  test("sync:v4：sort を起動できなくても、FAILED が残り、何も削除しない", async (t) => {
    const cwd = tempDir(t);
    const file = csv(cwd, "a.csv", csvText(50));
    assert.equal((await run("import-v3.ts", [file], cwd)).code, 0);
    const before = await state();
    const r = await runBatch("sync-v4.ts", [file], { cwd, databaseUrl, esUrl: NO_ES, env: { PATH: cwd } });
    assert.equal(r.code, 1, r.out);
    assert.match(r.batchLog, /status="FAILED".*sort を起動できません/);
    assert.deepEqual(await state(), before);
  });

  test("sync:v4：並べ替えを待つ間に DB の接続が切れても、FAILED が残り、何も変えない", async (t) => {
    const cwd = tempDir(t);
    assert.equal((await run("import-v3.ts", [csv(cwd, "a.csv", csvText(50))], cwd)).code, 0);
    const before = await state();
    // 並べ替えに 2 秒かかる sort。始まったら sorting というファイルを作る
    const bin = join(cwd, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sort"), `#!/bin/sh\n: > "${cwd}/sorting"\nsleep 2\nPATH=/usr/bin:/bin exec sort "$@"\n`, { mode: 0o755 });
    const running = runBatch("sync-v4.ts", [csv(cwd, "b.csv", csvText(52))], {
      cwd, databaseUrl, esUrl: NO_ES, env: { PATH: `${bin}:/usr/bin:/bin` },
    });
    await waitFor(() => existsSync(join(cwd, "sorting")));
    assert.equal(await killIdle(), 2);
    const r = await running;
    assert.equal(r.code, 1, r.out);
    assert.match(r.batchLog, /status="FAILED"/);
    assert.deepEqual(await state(), before);
  });

  test("sync:v4：最後の行に改行が無い CSV でも、同じ中身なら更新は 0 件", async (t) => {
    const cwd = tempDir(t);
    assert.equal((await run("import-v3.ts", [csv(cwd, "a.csv", csvText(50))], cwd)).code, 0);
    const r = await run("sync-v4.ts", [csv(cwd, "b.csv", csvText(50).trimEnd())], cwd);
    assert.equal(r.code, 0, r.out);
    assert.match(r.batchLog, /unchanged=50 insert=0 update=0 delete=0/);
  });

  test("es:index：失敗したら FAILED と終了コード 1。使えているインデックスは残る", async (t) => {
    const cwd = tempDir(t);
    const es = await new FakeEs().start();
    t.after(() => es.stop());
    es.indices.set("rsdt_old", new Set(["a"]));
    es.alias = ["rsdt_old"];
    const index = () => runBatch("es-index.ts", ["--batch", "20"], { cwd, databaseUrl, esUrl: es.url });

    await conn.query(`TRUNCATE TABLE ${TABLE}`);
    const empty = await index();
    assert.equal(empty.code, 1, empty.out);
    assert.match(empty.batchLog, /status="FAILED".*0 件/);
    assert.deepEqual(es.alias, ["rsdt_old"]);

    assert.equal((await run("import-v3.ts", [csv(cwd, "a.csv", csvText(50))], cwd)).code, 0);
    es.failOn = (m, p) => (m === "DELETE" && p === "/rsdt_old" ? "before" : undefined);
    const r = await index();
    assert.equal(r.code, 1, r.out);
    assert.match(r.batchLog.trimEnd().split("\n").at(-1)!, /status="FAILED".*count=50/);
    assert.notDeepEqual(es.alias, ["rsdt_old"]);
    assert.equal(es.indices.get(es.alias[0]!)?.size, 50);

    // もう一度動かして成功すれば、残っていたものも消える（インデックスの名前は秒までなので、次の秒まで待つ）
    es.failOn = () => undefined;
    await new Promise((ok) => setTimeout(ok, 1100));
    const again = await index();
    assert.equal(again.code, 0, again.out);
    assert.deepEqual([...es.indices.keys()], es.alias);
  });

  test("es:index：送信を待つ間に DB の接続が切れても、FAILED が残り、別名は古いまま", async (t) => {
    const cwd = tempDir(t);
    assert.equal((await run("import-v3.ts", [csv(cwd, "a.csv", csvText(50))], cwd)).code, 0);
    const es = await new FakeEs().start();
    t.after(() => es.stop());
    es.indices.set("rsdt_old", new Set(["a"]));
    es.alias = ["rsdt_old"];
    es.bulkDelayMs = 2000;
    const running = runBatch("es-index.ts", ["--batch", "20"], { cwd, databaseUrl, esUrl: es.url });
    await waitFor(() => es.calls.some((c) => c.endsWith("/_bulk")));
    // 送っている間に次のページも読み終わり、DB の接続は待つだけになる
    await new Promise((ok) => setTimeout(ok, 500));
    assert.equal(await killIdle(), 1);
    const r = await running;
    assert.equal(r.code, 1, r.out);
    assert.match(r.batchLog, /status="FAILED"/);
    assert.deepEqual(es.alias, ["rsdt_old"]);
    assert.deepEqual([...es.indices.keys()], ["rsdt_old"]);
  });

  test("es:verify：すべて合えば 0、合わなければ 1 で終わる。結果の TSV はどちらでも書く", async (t) => {
    const cwd = tempDir(t);
    assert.equal((await run("import-v3.ts", [csv(cwd, "a.csv", csvText(50))], cwd)).code, 0);
    const es = await new FakeEs().start();
    t.after(() => es.stop());
    es.indices.set("rsdt_a", new Set(Array.from({ length: 50 }, (_, i) => String(i))));
    es.alias = ["rsdt_a"];
    const tsv = (): string[][] => {
      const name = readdirSync(join(cwd, "logs")).filter((f) => f.startsWith("es-verify-")).sort().at(-1)!;
      return readFileSync(join(cwd, "logs", name), "utf8").trimEnd().split("\n").map((l) => l.split("\t"));
    };
    const verify = async () => {
      const r = await runBatch("es-verify.ts", [], { cwd, databaseUrl, esUrl: es.url });
      // TSV の名前は秒までなので、次に動かすときに同じ名前にならないようにする
      await new Promise((ok) => setTimeout(ok, 1100));
      return r;
    };

    // csvText の行は、検索する列がどれも同じ値。その値に当たれば全件、当たらなければ 0 件を返す
    const values: Record<string, string> = { city: "千代田区", oaza_cho: "内幸町", chome: "一丁目" };
    const correct = (query: string): number => {
      const should: { wildcard: Record<string, { value: string }> }[] = JSON.parse(query).query.bool.should;
      return should.some(({ wildcard }) =>
        Object.entries(wildcard).some(([f, { value }]) => fold(values[f.replace("fold.", "")] ?? "").includes(value.slice(1, -1))),
      ) ? 50 : 0;
    };
    es.countFor = correct;
    const same = await verify();
    assert.equal(same.code, 0, same.out);
    assert.deepEqual(tsv()[0], ["group", "term", "mysql", "es", "same"]);
    assert.ok(tsv().length > 30);
    assert.ok(tsv().slice(1).every((l) => l[4] === "1"));

    // 検索語のうち 1 つだけ合わない
    es.countFor = (q) => (q.includes("*千*") ? 49 : correct(q));
    const one = await verify();
    assert.equal(one.code, 1, one.out);
    assert.deepEqual(tsv().slice(1).filter((l) => l[4] === "0"), [["city", "千", "50", "49", "0"]]);

    // 検索語はすべて合うが、全件の数が違う（Elasticsearch の中身が古い）
    es.countFor = correct;
    es.indices.get("rsdt_a")!.add("extra");
    const stale = await verify();
    assert.equal(stale.code, 1, stale.out);
    assert.match(stale.out, /全件の数が違います/);
    // 終わるまで何分もかかるので、最後の行だけを見ても分かるようにする
    assert.match(stale.out.trimEnd().split("\n").at(-1)!, /合わない 0 .*全件の数が違います/);
    assert.ok(tsv().slice(1).every((l) => l[4] === "1"));

    // どちらも 0 件だと件数は合うが、何も確かめていない
    await conn.query(`TRUNCATE TABLE ${TABLE}`);
    es.indices.get("rsdt_a")!.clear();
    es.countFor = () => 0;
    const empty = await verify();
    assert.equal(empty.code, 1, empty.out);
    assert.match(empty.out, /0 件/);
  });
});
