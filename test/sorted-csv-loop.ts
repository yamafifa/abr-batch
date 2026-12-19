/** sorted-csv.test.ts から、何プロセスも同時に動かす：同じ CSV を何度も読み、行が欠けた回数を出す */
import { ALL_COLUMNS } from "../src/lib/rsdt-columns.js";
import { sortedCsvRows } from "../src/lib/sorted-csv.js";

const [path, expected, times] = [process.argv[2]!, Number(process.argv[3]), Number(process.argv[4])];
let bad = 0;
for (let i = 0; i < times; i++) {
  let n = 0;
  try {
    for await (const _ of sortedCsvRows(path, [...ALL_COLUMNS])) n++;
  } catch {
    // 行の数の照合で止まったときも、欠けたことに変わりはない
  }
  if (n !== expected) bad++;
}
console.log(bad);
