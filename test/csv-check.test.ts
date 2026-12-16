import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkRsdtCsv } from "../src/lib/csv-check.js";
import { ALL_COLUMNS } from "../src/lib/rsdt-columns.js";
import { NO_ES, countingServer, csvText, runBatch, tempDir } from "./helper.js";

const header = ALL_COLUMNS.join(",");
const BATCHES = ["import-naive.ts", "import-v2.ts", "import-v3.ts", "import-v5.ts", "sync-v4.ts"];

/** 取り込んではいけない CSV（null は「ファイルが無い」、"dir" は「フォルダ」） */
const BAD_CSVS: [string, string | null, RegExp][] = [
  ["無い", null, /見つかりません/],
  ["フォルダ", "dir", /ファイルではありません/],
  ["空", "", /空/],
  ["ヘッダーだけ", csvText(0), /データの行がありません/],
  ["ヘッダーだけ（改行なし）", header, /データの行がありません/],
  ["ヘッダーのあとが空行だけ", csvText(0) + "\r\n\r\n", /データの行がありません/],
  ["列が足りない", csvText(3, { header: header.replace(",remarks", "") }), /列/],
  ["列の順番が違う", csvText(3, { header: header.replace("lg_code,machiaza_id", "machiaza_id,lg_code") }), /列/],
  ["ヘッダーが無い", csvText(3).split("\r\n").slice(1).join("\r\n"), /列/],
  ["1 行目のデータの列数が違う", csvText(3).replace("内幸町,", "内幸町,余分,"), /列の数/],
  ["改行が混ざっている（ヘッダーだけ CRLF）", csvText(3, { eol: "\n" }).replace("\n", "\r\n"), /改行/],
  ["改行が混ざっている（ヘッダーだけ LF）", csvText(3).replace("\r\n", "\n"), /改行/],
  ["BOM 付き", "\uFEFF" + csvText(3), /BOM/],
];

function place(dir: string, content: string | null): string {
  const path = join(dir, "in.csv");
  if (content === "dir") mkdirSync(path);
  else if (content !== null) writeFileSync(path, content);
  return path;
}

for (const script of BATCHES) {
  for (const [name, content, message] of BAD_CSVS) {
    test(`${script}：CSV が「${name}」のとき、DB につながずに止まる`, async (t) => {
      const cwd = tempDir(t);
      const db = await countingServer(t);
      const r = await runBatch(script, [place(cwd, content)], {
        cwd, databaseUrl: `mysql://u:p@127.0.0.1:${db.port}/abr_test`, esUrl: NO_ES,
      });
      assert.equal(db.connections(), 0, r.out);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, message);
      if (script === "sync-v4.ts") assert.match(r.batchLog, /\[END\].*status="FAILED"/);
    });
  }

  test(`${script}：正しい CSV なら、検査を通って DB につなぎに行く`, async (t) => {
    const cwd = tempDir(t);
    const db = await countingServer(t);
    const r = await runBatch(script, [place(cwd, csvText(3))], {
      cwd, databaseUrl: `mysql://u:p@127.0.0.1:${db.port}/abr_test`, esUrl: NO_ES,
      timeoutMs: 5_000, // Prisma はつながらない DB に 10 秒以上ねばるので、途中で止める
    });
    assert.ok(db.connections() > 0, r.out);
    assert.notEqual(r.code, 0);
  });
}

test("import-v3.ts：改行が LF の CSV は、DB につながずに止まる", async (t) => {
  const cwd = tempDir(t);
  const db = await countingServer(t);
  const r = await runBatch("import-v3.ts", [place(cwd, csvText(3, { eol: "\n" }))], {
    cwd, databaseUrl: `mysql://u:p@127.0.0.1:${db.port}/abr_test`, esUrl: NO_ES,
  });
  assert.equal(db.connections(), 0, r.out);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /CRLF/);
});

test("checkRsdtCsv：改行が LF でも、crlf を求めなければ通る", async (t) => {
  const path = place(tempDir(t), csvText(3, { eol: "\n" }));
  await checkRsdtCsv(path);
  await assert.rejects(checkRsdtCsv(path, { crlf: true }), /CRLF/);
});

test("checkRsdtCsv：最後の行に改行が無くても通る", async (t) => {
  await checkRsdtCsv(place(tempDir(t), csvText(1).trimEnd()), { crlf: true });
});

test("checkRsdtCsv：確かめる範囲（先頭 64 KB）より大きい CSV も通る", async (t) => {
  await checkRsdtCsv(place(tempDir(t), csvText(2000)), { crlf: true });
});
