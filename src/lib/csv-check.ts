import { open, type FileHandle } from "node:fs/promises";
import { ALL_COLUMNS } from "./rsdt-columns.js";

/** 先頭から確かめる大きさ。ヘッダー行（約 250 バイト）とデータ数百行が入る */
const HEAD_BYTES = 64 * 1024;

/**
 * 取り込む CSV かどうかを、DB につなぐ前に確かめる（取り込みは最初にテーブルを空にするため）
 * - ファイルがあり、中身があるか
 * - 1 行目が、配布 CSV と同じ列名・同じ並びか
 * - データの行が 1 行以上あるか
 * - 文字コードが UTF-8 か
 * - 空行や、列の数が違う行が無いか
 * - 改行が CRLF と LF で混ざっていないか（csv-parse は最初の改行を全体の区切りと決めるので、
 *   混ざっていると、途中で失敗するか、最後の列に \r が残る）
 * - crlf を付けたときは、改行が CRLF か（v3 の LOAD DATA は、行の区切りを CRLF と決めている）
 * 見るのは先頭の 64 KB だけ。途中の行が壊れているかは分からない
 */
export async function checkRsdtCsv(path: string, options: { crlf?: boolean } = {}): Promise<void> {
  const head = await readHead(path);
  if (head.length === 0) throw new Error(`CSV が空です: ${path}`);

  let text: string;
  try {
    // stream：64 KB の切れ目で割れた最後の文字は、間違いにしない。ignoreBOM：BOM を消さずに残す（下で止める）
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(head, { stream: true });
  } catch {
    throw new Error(`CSV の文字コードが UTF-8 ではありません: ${path}`);
  }
  if (text.startsWith("\uFEFF")) {
    throw new Error(`CSV の先頭に BOM（文字コードの目印）が付いています。BOM なしの UTF-8 にしてください: ${path}`);
  }
  const eol = text.indexOf("\n");
  const header = (eol < 0 ? text : text.slice(0, eol)).replace(/\r$/, "");
  if (header !== ALL_COLUMNS.join(",")) {
    throw new Error(
      `CSV の列が違います: ${path}\n  あるべき 1 行目: ${ALL_COLUMNS.join(",")}\n  実際の 1 行目:   ${header.slice(0, 500)}`,
    );
  }
  if (eol < 0 || text.slice(eol).trim() === "") throw new Error(`CSV にデータの行がありません: ${path}`);
  const lines = text.split("\n");
  // 最後は、改行のあとの空文字か、64 KB で切れた途中の行。ファイルの最後の行（改行なし）なら見る
  if (lines.at(-1) === "" || head.length === HEAD_BYTES) lines.pop();
  for (const [i, line] of lines.entries()) {
    // 値を " で囲んだ行が出たら、値の中に , や改行があるかもしれないので、そこから先は行ごとには見ない
    if (line.includes('"')) break;
    const columns = line.trim() === "" ? 0 : line.split(",").length;
    if (columns !== ALL_COLUMNS.length) {
      const problem = columns === 0 ? "空行です" : ` ${columns} 列です（${ALL_COLUMNS.length} 列のはず）`;
      throw new Error(`CSV の ${i + 1} 行目が${problem}: ${path}`);
    }
  }
  if (/\r\n/.test(text) && /(?<!\r)\n/.test(text)) {
    throw new Error(`CSV の改行に CRLF と LF が混ざっています。どちらかにそろえてください: ${path}`);
  }
  if (options.crlf && /(?<!\r)\n/.test(text)) {
    throw new Error(`CSV の改行が CRLF ではありません（v3 は CRLF の CSV だけを読めます）: ${path}`);
  }
}

async function readHead(path: string): Promise<Buffer> {
  let file: FileHandle | undefined;
  try {
    file = await open(path);
    if (!(await file.stat()).isFile()) throw new Error(`CSV のパスが、ファイルではありません: ${path}`);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`CSV が見つかりません: ${path}`);
    throw err;
  } finally {
    await file?.close();
  }
}
