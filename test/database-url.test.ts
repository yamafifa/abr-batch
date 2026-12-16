import assert from "node:assert/strict";
import { test } from "node:test";
import { NO_ES, assertNotShared, runBatch, tempDir, writeDefaultCsv } from "./helper.js";

const SECRET = "s3cret-pass";
const DB_BATCHES = ["import-naive.ts", "import-v2.ts", "import-v3.ts", "import-v5.ts", "sync-v4.ts", "es-index.ts", "es-verify.ts"];

const BAD_URLS: [string, string | undefined][] = [
  ["無い", undefined],
  ["空", ""],
  ["URL の形でない", `abr:${SECRET}@127.0.0.1/abr`],
  ["ポートが数字でない", `mysql://abr:${SECRET}@127.0.0.1:port/abr`],
  ["MySQL でない", `postgresql://abr:${SECRET}@127.0.0.1:1/abr`],
  ["パスワードの @ と / をそのまま書いている", `mysql://abr:pa@${SECRET}/wd@127.0.0.1:1/abr`],
  ["パスワードの / をそのまま書いている", `mysql://abr:1/${SECRET}@127.0.0.1:1/abr`],
  ["パスワードの @ / ? をそのまま書いている", `mysql://abr:pa@${SECRET}/c?d@127.0.0.1:1/abr`],
  ["DB の名前が無い", `mysql://abr:${SECRET}@127.0.0.1:1`],
  ["パスワードの % が壊れている", `mysql://abr:${SECRET}%zz@127.0.0.1:1/abr`],
];

for (const [name, databaseUrl] of BAD_URLS) {
  test(`DATABASE_URL が「${name}」のとき、.env の設定を案内して止まる（パスワードは出さない）`, async (t) => {
    const cwd = tempDir(t);
    writeDefaultCsv(cwd);
    const r = await runBatch("import-v5.ts", [], { cwd, databaseUrl, esUrl: NO_ES });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DATABASE_URL/);
    assert.match(r.out, /\.env/);
    assert.doesNotMatch(r.out, new RegExp(SECRET));
  });
}

for (const script of DB_BATCHES) {
  test(`${script}：DATABASE_URL が無いとき、案内を出して止まる`, async (t) => {
    const cwd = tempDir(t);
    writeDefaultCsv(cwd);
    const r = await runBatch(script, [], { cwd, esUrl: NO_ES });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DATABASE_URL.*\.env/s);
    if (script === "sync-v4.ts" || script === "es-index.ts") assert.match(r.batchLog, /FAILED.*DATABASE_URL/);
  });
}

test("env で渡した接続先も、共用のポートなら動かさない", async (t) => {
  const o = { cwd: tempDir(t), esUrl: NO_ES, env: { DATABASE_URL: "mysql://abr:abr@127.0.0.1:3307/abr" } };
  await assert.rejects(async () => runBatch("no-such-batch.ts", [], o), /3307/);
});

test("共用の DB・Elasticsearch のポートには、テストからつながない", () => {
  assert.throws(() => assertNotShared("mysql://abr:abr@127.0.0.1:3307/abr"), /3307/);
  assert.throws(() => assertNotShared("mysql://abr:abr@localhost:3307"), /3307/);
  assert.throws(() => assertNotShared("http://127.0.0.1:9200"), /9200/);
  assert.throws(() => assertNotShared("mysql://abr:abr@127.0.0.1:03307/abr"), /3307/);
  assert.doesNotThrow(() => assertNotShared("mysql://abr:abr@127.0.0.1:3399/abr"));
});
