/**
 * テストの共通部品
 * - バッチは、一時フォルダを作業フォルダにして、別のプロセスで動かす（リポジトリの .env と logs/ に触らない）
 * - 接続先は毎回ここで渡す。手元の compose.yaml の DB（3307）・Elasticsearch（9200）は、Web アプリも使うので、
 *   間違って向けたら動かす前に止める
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ALL_COLUMNS } from "../src/lib/rsdt-columns.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const TSX = import.meta.resolve("tsx");

/** Web アプリも使う、手元の DB・Elasticsearch のポート */
const SHARED_PORTS = new Set(["3307", "9200"]);

/** 接続先が、手元の共用の DB・Elasticsearch なら止める */
export function assertNotShared(url: string): void {
  // 形の違う URL を渡すテストもあるので、URL として読まずに文字で探す（:03307 も 3307 として読まれる）
  const port = /:0*(\d+)(?:[/?#]|$)/.exec(url)?.[1];
  if (port && SHARED_PORTS.has(port)) {
    throw new Error(`テストの接続先が共用のポート ${port} なので止めました`);
  }
}

/** テストが終わったら消える一時フォルダ */
export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "abr-batch-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export type Result = { code: number | null; signal: string | null; out: string; batchLog: string };

/** src/ のバッチを動かす。databaseUrl・esUrl を省くと、その環境変数は渡さない */
export function runBatch(
  script: string,
  args: string[],
  o: { cwd: string; databaseUrl?: string; esUrl: string; env?: Record<string, string>; timeoutMs?: number },
): Promise<Result> {
  // 親の環境変数は引き継がない（DATABASE_URL や npm_config_* が混ざらないように）
  const env: Record<string, string> = { PATH: process.env["PATH"] ?? "", ES_URL: o.esUrl, ...o.env };
  if (o.databaseUrl !== undefined) env["DATABASE_URL"] = o.databaseUrl;
  for (const url of [env["DATABASE_URL"], env["ES_URL"]]) if (url !== undefined) assertNotShared(url);
  return new Promise((ok, ng) => {
    const child = spawn(process.execPath, ["--import", TSX, join(SRC, script), ...args], {
      cwd: o.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: o.timeoutMs ?? 30_000,
      killSignal: "SIGKILL",
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", ng);
    child.on("close", (code, signal) => {
      const log = join(o.cwd, "logs/batch.log");
      ok({ code, signal, out, batchLog: existsSync(log) ? readFileSync(log, "utf8") : "" });
    });
  });
}

/** 接続された回数を数えて、すぐ切るだけのサーバー（「つなぐ前に止まった」ことを確かめる） */
export async function countingServer(t: TestContext): Promise<{ port: number; connections: () => number }> {
  let n = 0;
  const server = createServer((s) => {
    n++;
    s.on("error", () => {});
    s.destroy();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  return { port: (server.address() as AddressInfo).port, connections: () => n };
}

/** どこにもつながらない Elasticsearch の接続先（ポート 1） */
export const NO_ES = "http://127.0.0.1:1";

/** CSV の中身を作る（改行は配布ファイルと同じ CRLF）。行は主キーの rsdt_id だけが違う */
export function csvText(rows: number, o: { eol?: string; header?: string } = {}): string {
  const eol = o.eol ?? "\r\n";
  const lines = [o.header ?? ALL_COLUMNS.join(",")];
  for (let i = 1; i <= rows; i++) {
    const id = String(i).padStart(3, "0");
    lines.push(`131016,0001001,006,${id},,千代田区,,内幸町,一丁目,,,6,${i},,0,1,1,0,1947-04-17,,0,`);
  }
  return lines.join(eol) + eol;
}

/** バッチが引数なしで読む場所（data/）に CSV を置く */
export function writeDefaultCsv(dir: string, text = csvText(3)): void {
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data/mt_rsdtdsp_rsdt_pref13.csv"), text);
}
