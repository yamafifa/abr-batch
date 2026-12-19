import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parse } from "csv-parse";
import { KEY_COLUMNS, normalizeCsvRow, type Row } from "./rsdt-columns.js";

/**
 * CSV を主キー順に並べ替えて、1 行ずつ返す
 * - sort の失敗は、必ずエラーにする（正常に読み終わったことにすると、残りの行が「DB にだけある」と見られて削除される）
 * - 渡した行数と受け取った行数を比べ、合わなければエラーにする（理由が何でも、欠けた行を削除させないため）
 * - 途中で読むのをやめるときは return() を呼ぶ。sort を止めて片付ける（呼ばないと sort が残り、バッチが終わらない）
 * command は、テストで sort の代わりを渡すためのもの
 */
export async function* sortedCsvRows(path: string, header: string[], command = "sort"): AsyncGenerator<Row> {
  const keyFields = KEY_COLUMNS.map((c) => header.indexOf(c) + 1);
  if (keyFields.some((f, i) => f !== i + 1)) {
    throw new Error("CSV の先頭 5 列が主キーになっていない");
  }
  // LC_ALL=C：文字コードの順で並べる（DB の ORDER BY と同じ順になる。主キーは数字だけ）
  // -k1,5：先頭 5 列（主キー）で並べる。区切りの ',' は数字より小さいので、列ごとに比べたのと同じ順になる
  const sort = spawn(command, ["-t", ",", "-k1,5", "-S", "256M"], {
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const sortDone = new Promise<void>((ok, ng) => {
    sort.on("error", (err) => ng(new Error(`sort を起動できません: ${err.message}`)));
    sort.on("close", (code, signal) => (code === 0 ? ok() : ng(new Error(`sort が失敗: ${code ?? signal}`))));
  });
  const fed = { rows: 0 };
  const feeding = pipeline(createReadStream(path), rowsOnly(fed), sort.stdin);
  const parser = parse({ columns: header });
  // 読み口は、渡し始めるのと同時につなぐ。sort が終わったときに誰も読んでいないと、Node が残りの出力を読み捨てて、
  // エラーも無しに 0 行になる（小さい CSV で、ほかの処理が混んでいるときに起きた）。
  // pipeline を使うのは、sort の出力が途中で切れたら parser も失敗させるため（pipe だと、待ったままになる）
  pipeline(sort.stdout, parser).catch(() => {});
  // ここで受け取っておかないと、待つ前に失敗したときに、後始末もログも無しにプロセスが落ちる
  for (const p of [sortDone, feeding]) p.catch(() => {});

  try {
    // 全部渡し終わるまで、行を読まない。途中で失敗すると、sort は渡された分だけを並べて正常に終わってしまうため。
    // sort は全部受け取るまで何も出さないので、ここで待っても止まらない
    try {
      await feeding;
    } catch (err) {
      // sort が先に落ちると、渡す側は EPIPE などになる。本当の理由（sort の失敗）のほうを伝える
      if (!isClosedPipe(err)) throw err;
      sort.stdout.destroy();
      await sortDone;
      throw err;
    }
    let got = 0;
    for await (const r of parser as AsyncIterable<Record<string, string>>) {
      got++;
      yield normalizeCsvRow(r);
    }
    await sortDone;
    if (got !== fed.rows) throw new Error(`並べ替えの前と後で、行の数が合いません（渡した行 ${fed.rows}、受け取った行 ${got}）`);
  } finally {
    sort.kill();
    sort.stdout.destroy();
    parser.destroy();
  }
}

const isClosedPipe = (err: unknown): boolean =>
  ["EPIPE", "ECONNRESET", "ENOENT", "ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_DESTROYED"].includes((err as NodeJS.ErrnoException).code ?? "");

/**
 * ヘッダー行を外して、データの行だけを通す。通した行数を fed.rows に入れる
 * 最後の行に改行が無ければ足す。sort は LF を足すので、CRLF の CSV だと改行が混ざり、最後の列に \r や \n が残るため
 */
function rowsOnly(fed: { rows: number }): Transform {
  let skipped = false;
  let eol = "\n";
  let last = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      let data = chunk;
      if (!skipped) {
        const lf = chunk.indexOf(10);
        if (lf === -1) return cb();
        if (chunk[lf - 1] === 13) eol = "\r\n";
        skipped = true;
        data = chunk.subarray(lf + 1);
      }
      last = data.at(-1) ?? last;
      for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, i + 1)) fed.rows++;
      cb(null, data);
    },
    flush(cb) {
      if (last === 0 || last === 10) return cb();
      fed.rows++;
      // \r と \n の間で切れていたら、\n だけを足す（\r\n を足すと \r が 1 つ余る）
      cb(null, last === 13 ? "\n" : eol);
    },
  });
}
