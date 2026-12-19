import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ALL_COLUMNS, type Row } from "../src/lib/rsdt-columns.js";
import { sortedCsvRows } from "../src/lib/sorted-csv.js";
import { csvText, tempDir } from "./helper.js";

const HEADER = [...ALL_COLUMNS];
const LIMIT = { timeout: 10_000 };

function csvFile(t: TestContext, text: string): string {
  const path = join(tempDir(t), "in.csv");
  writeFileSync(path, text);
  return path;
}
/** sort の代わりに動かすシェルスクリプト */
function fakeSort(t: TestContext, body: string): string {
  const path = join(tempDir(t), "sort.sh");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
async function collect(rows: AsyncGenerator<Row>): Promise<Row[]> {
  const out: Row[] = [];
  for await (const r of rows) out.push(r);
  return out;
}

/** データ行を逆順にした CSV。最後に改行を付けない形も作れる */
function reversed(rows: number, eol: string, trailing: boolean): string {
  const [header, ...lines] = csvText(rows).trimEnd().split("\r\n");
  return [header, ...lines.reverse()].join(eol) + (trailing ? eol : "");
}

for (const [name, eol] of [["CRLF", "\r\n"], ["LF", "\n"]] as const) {
  for (const trailing of [true, false]) {
    test(`改行が ${name}、最後の行に改行が${trailing ? "ある" : "無い"} CSV を、主キー順に読める`, LIMIT, async (t) => {
      const got = await collect(sortedCsvRows(csvFile(t, reversed(20, eol, trailing)), HEADER));
      assert.deepEqual(got.map((r) => r.rsdt_id), Array.from({ length: 20 }, (_, i) => String(i + 1).padStart(3, "0")));
      // 最後の列に \r や \n が残らない
      assert.deepEqual(new Set(got.map((r) => r.remarks)), new Set([null]));
    });
  }
}

test("CRLF の CSV が、最後の \\r と \\n の間で切れていても、最後の列に \\r が残らない", LIMIT, async (t) => {
  const got = await collect(sortedCsvRows(csvFile(t, csvText(20).slice(0, -1)), HEADER));
  assert.equal(got.length, 20);
  assert.deepEqual(new Set(got.map((r) => r.remarks)), new Set([null]));
});

test("sort を起動できないときは、その理由で失敗する", LIMIT, async (t) => {
  await assert.rejects(collect(sortedCsvRows(csvFile(t, csvText(3)), HEADER, "/no/such/sort")), /sort.*ENOENT/s);
});

test("sort が読み切る前に落ちても、sort の失敗として止まる", LIMIT, async (t) => {
  const sort = fakeSort(t, "exit 2");
  await assert.rejects(collect(sortedCsvRows(csvFile(t, csvText(50_000)), HEADER, sort)), /sort.*2/s);
});

test("sort が途中まで出してから失敗したとき、正常に読み終わったことにしない", LIMIT, async (t) => {
  const sort = fakeSort(t, "head -n 2; cat > /dev/null; exit 2");
  const rows = sortedCsvRows(csvFile(t, csvText(10)), HEADER, sort);
  const got: Row[] = [];
  await assert.rejects(async () => {
    for await (const r of rows) got.push(r);
  }, /sort.*2/s);
  assert.equal(got.length, 2);
});

test("CSV を読めなくなったとき、途中までの行を渡さずに失敗する", LIMIT, async (t) => {
  // フォルダは開けるが読めない（EISDIR）ので、読み込みの途中の失敗の代わりに使う
  await assert.rejects(async () => {
    for await (const _ of sortedCsvRows(tempDir(t), HEADER)) assert.fail("行を渡した");
  }, /EISDIR/);
});

test("途中で読むのをやめたら、sort を止めて片付ける", LIMIT, async (t) => {
  const pidFile = join(tempDir(t), "pid");
  const sort = fakeSort(t, `echo $$ > ${pidFile}; exec sort "$@"`);
  const rows = sortedCsvRows(csvFile(t, csvText(50_000)), HEADER, sort);
  await rows.next();
  await rows.return(undefined);
  const pid = Number(readFileSync(pidFile, "utf8"));
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return; // もう居ない
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.fail("sort が残っている");
});

test("処理が混んでいるときに小さい CSV を読んでも、行が欠けない", { timeout: 120_000 }, async (t) => {
  // sort が終わったときに出力の読み口がつながっていないと、Node は出力を読み捨て、エラーも無しに 0 行になる。
  // 起きるかどうかは順番しだいなので、何プロセスも同時に動かして起きやすくする（前の間違った順番なら、ほぼ毎回見つかる）
  const path = csvFile(t, csvText(20));
  const loop = fileURLToPath(new URL("./sorted-csv-loop.ts", import.meta.url));
  const run = promisify(execFile);
  const outs = await Promise.all(
    Array.from({ length: 32 }, () => run(process.execPath, ["--import", import.meta.resolve("tsx"), loop, path, "20", "60"])),
  );
  assert.deepEqual(new Set(outs.map((o) => o.stdout.trim())), new Set(["0"]));
});

test("sort が行を落としたら、正常に読み終わったことにしない", LIMIT, async (t) => {
  for (const body of ["cat > /dev/null", "head -n 2; cat > /dev/null"]) {
    await assert.rejects(collect(sortedCsvRows(csvFile(t, csvText(10)), HEADER, fakeSort(t, body))), /行の数が合いません/);
  }
});

test("列の数が違う行があれば失敗する", LIMIT, async (t) => {
  const path = csvFile(t, csvText(10).replace("006,005,", "006,005,余分,"));
  await assert.rejects(collect(sortedCsvRows(path, HEADER)), /Invalid Record Length/);
});
