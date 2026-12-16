import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseBatchArgs } from "../src/lib/args.js";
import { NO_ES, countingServer, runBatch, tempDir, writeDefaultCsv } from "./helper.js";

/** 始める前に止めたい引数（どのバッチにも共通） */
const COMMON: string[][] = [["--dryrun"], ["--unknown", "1"], ["-x"], [""]];
const BAD_INTS = ["0", "-1", "abc", "1.5", "1e3", "", "99999999999999999999"];

const BAD: Record<string, string[][]> = {
  "import-naive.ts": [["--limit"], ...BAD_INTS.map((v) => [`--limit=${v}`]), ["--batch", "10"], ["a.csv", "b.csv"]],
  "import-v2.ts": [["--batch"], ...BAD_INTS.map((v) => [`--batch=${v}`]), ["--batch", "10001"], ["--limit=0"], ["a.csv", "b.csv"]],
  "import-v3.ts": [["--chunk-mb"], ...BAD_INTS.map((v) => [`--chunk-mb=${v}`]), ["--chunk-mb", "49"], ["--limit", "10"], ["a.csv", "b.csv"]],
  "import-v5.ts": [["--batch", "0"], ["--batch", "10001"], ["--limit", "abc"], ["--limit", "--batch", "10"], ["a.csv", "b.csv"]],
  "sync-v4.ts": [
    ["--batch", "0"], ["--batch", "10001"], ["--max-delete-ratio"], ["a.csv", "b.csv"], ["--dry-run=false"], ["--force=1"],
    ...["abc", "1", "1.5", "-0.1", "", "10%", "NaN", "Infinity"].map((v) => [`--max-delete-ratio=${v}`]),
  ],
  "es-index.ts": [["--batch", "0"], ["--batch", "10001"], ["--batch", "abc"], ["data.csv"], ["--limit", "10"]],
  "es-verify.ts": [["--seed", "abc"], ["--pairs", "abc"], ["--pairs=-1"], ["data.csv"]],
};

/** npm run に -- を付け忘れたとき、npm が受け取って環境変数に入れるもの（npm 11 で確かめた形） */
const SWALLOWED: [string, Record<string, string>][] = [
  ["sync-v4.ts", { npm_config_dry_run: "true" }],
  ["sync-v4.ts", { npm_config_dryrun: "true" }],
  ["sync-v4.ts", { npm_config_max_delete_ratio: "0.5" }],
  ["sync-v4.ts", { npm_config_dyrun: "true" }],
  ["sync-v4.ts", { npm_config_dry_rnu: "true" }],
  ["sync-v4.ts", { npm_config_limit: "100" }],
  ["import-naive.ts", { npm_config_limit: "10" }],
  ["import-v3.ts", { npm_config_chunk_mb: "16" }],
  ["import-v2.ts", { npm_config_dry_run: "true" }],
  ["es-index.ts", { npm_config_batch: "true" }],
];

async function servers(t: TestContext) {
  const db = await countingServer(t);
  let esCalls = 0;
  const es = createServer((_req, res) => {
    esCalls++;
    res.writeHead(500).end("{}");
  });
  await new Promise<void>((ok) => es.listen(0, "127.0.0.1", ok));
  t.after(() => es.close());
  return {
    databaseUrl: `mysql://u:p@127.0.0.1:${db.port}/abr_test`,
    esUrl: `http://127.0.0.1:${(es.address() as AddressInfo).port}`,
    calls: () => db.connections() + esCalls,
  };
}

for (const [script, list] of Object.entries(BAD)) {
  test(`${script}：引数の間違いは、DB・Elasticsearch につながずに止まる`, async (t) => {
    const cwd = tempDir(t);
    writeDefaultCsv(cwd);
    const s = await servers(t);
    await Promise.all(
      [...COMMON, ...list].map(async (args) => {
        const r = await runBatch(script, args, { cwd, databaseUrl: s.databaseUrl, esUrl: s.esUrl });
        const label = `${args.join(" ")}\n${r.out}`;
        assert.equal(r.code, 1, label);
        assert.match(r.out, /引数が正しくありません/, label);
        assert.match(r.out, /使い方: npm run /, label);
      }),
    );
    assert.equal(s.calls(), 0);
  });
}

for (const [script, env] of SWALLOWED) {
  test(`${script}：-- の付け忘れ（${Object.keys(env)[0]}）は、案内を出して止まる`, async (t) => {
    const cwd = tempDir(t);
    writeDefaultCsv(cwd);
    const s = await servers(t);
    const r = await runBatch(script, [], { cwd, databaseUrl: s.databaseUrl, esUrl: s.esUrl, env });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /npm run \S+ -- /);
    assert.equal(s.calls(), 0);
  });
}

const SPEC = {
  usage: "npm run x -- [--batch 件数]",
  options: {
    batch: { type: "int", min: 1, default: 1000 },
    limit: { type: "int", min: 1, default: Infinity },
    "max-delete-ratio": { type: "ratio", default: 0.1 },
    "dry-run": { type: "flag" },
    force: { type: "flag" },
  },
  csv: true,
} as const;

test("parseBatchArgs：省いたときは既定の値になる", () => {
  const r = parseBatchArgs(SPEC, [], {});
  assert.deepEqual(r.options, { batch: 1000, limit: Infinity, "max-delete-ratio": 0.1, "dry-run": false, force: false });
  assert.equal(r.file, join(process.cwd(), "data/mt_rsdtdsp_rsdt_pref13.csv"));
});

test("parseBatchArgs：README と docs に書いてある形を読める", () => {
  const r = parseBatchArgs(SPEC, ["--dry-run", "--batch", "2000", "--max-delete-ratio", "0", "--force", "data/a.csv"], {});
  assert.deepEqual(r.options, { batch: 2000, limit: Infinity, "max-delete-ratio": 0, "dry-run": true, force: true });
  assert.equal(r.file, join(process.cwd(), "data/a.csv"));
  // CSV のパスが先でも、= でつないでも同じ
  const q = parseBatchArgs(SPEC, ["data/a.csv", "--batch=2000", "--max-delete-ratio=.5"], {});
  assert.equal(q.options.batch, 2000);
  assert.equal(q.options["max-delete-ratio"], 0.5);
  assert.equal(q.file, r.file);
});

test("parseBatchArgs：そのバッチに無いオプションが npm に取られたときは、無いことを伝える", () => {
  const spec = { usage: "", options: { batch: { type: "int", min: 1, default: 1 } } } as const;
  assert.throws(() => parseBatchArgs(spec, [], { npm_config_dry_run: "true" }), /--dry-run はありません/);
});

test("parseBatchArgs：範囲の端の値を読める", () => {
  const spec = { usage: "", options: { seed: { type: "int", min: 0, max: 48, default: 1 } } } as const;
  assert.equal(parseBatchArgs(spec, ["--seed", "0"], {}).options.seed, 0);
  assert.equal(parseBatchArgs(spec, ["--seed", "48"], {}).options.seed, 48);
});

test("parseBatchArgs：npm が普段から入れる環境変数では止まらない", () => {
  const env = { npm_config_user_agent: "npm/11", npm_config_cache: "/tmp", npm_config_force: "true", npm_config_dry_run: "", npm_config_dryrun: "false", npm_config_fund: "false", npm_config_diff: "a" };
  assert.doesNotThrow(() => parseBatchArgs(SPEC, [], env));
});
