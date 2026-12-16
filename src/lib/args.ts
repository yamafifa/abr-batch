/**
 * 引数を読む。知らないオプション・値の抜け・範囲の外の値は、何も始めないうちに止める
 * （--dry-run の打ち間違いで本当に更新したり、数字でない値で安全装置が効かなくなったりしないため）
 */
import { resolve } from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_CSV = "data/mt_rsdtdsp_rsdt_pref13.csv";

/**
 * --batch の上限。桁を打ち間違えると、1 回の SQL が max_allowed_packet（64 MB）を超えたり、メモリが足りなくなったりして、
 * テーブルを空にしたあとで失敗する。10,000 件なら v2・v4・v5 とも通ることを確かめた
 */
export const MAX_BATCH = 10_000;

type Option =
  | { readonly type: "flag" }
  /** min 以上 max 以下の整数 */
  | { readonly type: "int"; readonly min: number; readonly max?: number; readonly default: number }
  /** 0 以上 1 未満の割合 */
  | { readonly type: "ratio"; readonly default: number };

type Spec<O extends Record<string, Option>> = {
  /** エラーのときに出す使い方 */
  readonly usage: string;
  readonly options: O;
  /** CSV のパスを 1 つ受け取るか（省いたときは配布 CSV） */
  readonly csv?: boolean;
};

type Parsed<O extends Record<string, Option>> = {
  options: { [K in keyof O]: O[K] extends { type: "flag" } ? boolean : number };
  file: string;
};

/** 引数を読む。間違いがあれば、理由と使い方を出して終了コード 1 で終わる */
export function readBatchArgs<const O extends Record<string, Option>>(spec: Spec<O>): Parsed<O> {
  try {
    return parseBatchArgs(spec);
  } catch (err) {
    console.error(`引数が正しくありません: ${(err as Error).message}\n使い方: ${spec.usage}`);
    process.exit(1);
  }
}

export function parseBatchArgs<const O extends Record<string, Option>>(
  spec: Spec<O>,
  args: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Parsed<O> {
  rejectSwallowedByNpm(Object.keys(spec.options), env);

  const { values, positionals } = parseArgs({
    args,
    options: Object.fromEntries(
      Object.entries(spec.options).map(([name, o]) => [name, { type: o.type === "flag" ? "boolean" : "string" }] as const),
    ),
    allowPositionals: true,
  });
  if (positionals.length > (spec.csv ? 1 : 0)) {
    throw new Error(spec.csv ? `CSV のパスは 1 つだけです（${positionals.join(" ")}）` : `余分な引数があります（${positionals.join(" ")}）`);
  }
  if (positionals[0] === "") throw new Error("CSV のパスが空です");

  const options = Object.fromEntries(
    Object.entries(spec.options).map(([name, o]) => {
      const value = values[name];
      if (o.type === "flag") return [name, value === true];
      if (value === undefined) return [name, o.default];
      return [name, o.type === "int" ? toInt(name, String(value), o) : toRatio(name, String(value))];
    }),
  ) as Parsed<O>["options"];
  return { options, file: resolve(positionals[0] ?? DEFAULT_CSV) };
}

function toInt(name: string, value: string, { min, max = Number.MAX_SAFE_INTEGER }: { min: number; max?: number }): number {
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (n >= min && n <= max) return n;
  const range = max === Number.MAX_SAFE_INTEGER ? `${min} 以上の整数` : `${min}〜${max} の整数`;
  throw new Error(`--${name} は ${range} で指定してください（${JSON.stringify(value)}）`);
}

function toRatio(name: string, value: string): number {
  const n = /^(\d+\.?\d*|\.\d+)$/.test(value) ? Number(value) : NaN;
  if (n >= 0 && n < 1) return n;
  throw new Error(`--${name} は 0 以上 1 未満の数で指定してください（${JSON.stringify(value)}）`);
}

/**
 * npm run sync:v4 --dry-run のように -- を付け忘れると、npm がオプションを自分のものとして受け取り、
 * バッチには届かない（環境変数 npm_config_dry_run にだけ残る）。気づかずに本番の動きをしないよう、ここで止める
 * - ほかのバッチのオプションも見る（sync:v4 に --limit=100 と打って、100 件のつもりで全件を反映しないため）
 * - --dry-run は、2 文字までの打ち間違いも見る（気づかずに本当に更新するのが、いちばん困るため）
 * - --force は見ない。.npmrc の設定でも入るうえ、届かなくても安全装置が効いたままになるだけ
 */
function rejectSwallowedByNpm(names: string[], env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (!/^npm_config_/i.test(key) || !value || value === "false") continue;
    const given = flat(key.slice("npm_config_".length));
    const name = BATCH_OPTIONS.find((o) => flat(o) === given) ?? (distance(given, "dryrun") <= 2 ? "dry-run" : undefined);
    if (!name) continue;
    throw new Error(
      names.includes(name)
        ? `--${name} が npm に取られて、バッチに届いていません。npm run 名前 -- --${name} のように、前に -- を付けてください`
        : `このバッチに --${name} はありません`,
    );
  }
}

/** どれかのバッチにあるオプション（--force を除く）。増やしたらここにも足す */
const BATCH_OPTIONS = ["dry-run", "batch", "limit", "chunk-mb", "max-delete-ratio", "seed", "pairs"];

/** 大文字・小文字と、区切りの - _ の違いを無くす */
const flat = (s: string): string => s.toLowerCase().replace(/[-_]/g, "");

/** 何文字を足す・消す・変えると同じになるか（レーベンシュタイン距離） */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}
