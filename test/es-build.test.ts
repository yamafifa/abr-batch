import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { ALL_COLUMNS, type Row } from "../src/lib/rsdt-columns.js";
import { FakeEs, type Failure } from "./fake-es.js";

const es = await new FakeEs().start();
// es.ts は読み込まれたときに ES_URL を見るので、渡してから読み込む
process.env["ES_URL"] = es.url;
const { ES_URL } = await import("../src/lib/es.js");
assert.equal(ES_URL, es.url);
const { buildIndex } = await import("../src/lib/es-build.js");

const OLD = "rsdt_old";
const NEW = "rsdt_new";

beforeEach(() => {
  es.indices.clear();
  es.indices.set(OLD, new Set(["a"]));
  es.alias = [OLD];
  es.calls.length = 0;
  es.failOn = () => undefined;
  es.bulkDelayMs = 0;
});
after(() => es.stop());

const row = (id: number): Row =>
  ({ ...Object.fromEntries(ALL_COLUMNS.map((c) => [c, null])), lg_code: "131016", rsdt_id: String(id), city: "千代田区" }) as Row;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function* pages(n: number, o: { delayMs?: number; failAt?: number } = {}): AsyncGenerator<Row[]> {
  for (let i = 0; i < n; i++) {
    if (i > 0 && o.delayMs) await sleep(o.delayMs);
    if (i === o.failAt) throw new Error("DB が切れた");
    yield [row(i * 2), row(i * 2 + 1)];
  }
}
const build = (n: number, o?: Parameters<typeof pages>[1]) =>
  buildIndex(NEW, pages(n, o), async () => n * 2, { count: 0 });
const fail = (method: string, pattern: RegExp, how: Failure) => {
  es.failOn = (m, p) => (m === method && pattern.test(p) ? how : undefined);
};
/** 前のまま：別名は古いほうを指し、作りかけは残っていない */
const assertUntouched = () => {
  assert.deepEqual(es.alias, [OLD]);
  assert.deepEqual([...es.indices.keys()], [OLD]);
};

test("成功したら、別名が新しいほうを指し、古いほうは消える", async () => {
  const progress = { count: 0 };
  const { deleted } = await buildIndex(NEW, pages(3), async () => 6, progress);
  assert.deepEqual(es.alias, [NEW]);
  assert.deepEqual([...es.indices.keys()], [NEW]);
  assert.deepEqual(deleted, [OLD]);
  assert.equal(progress.count, 6);
});

test("古いインデックスを消せなくても、使えている新しいほうは消さない", async () => {
  fail("DELETE", /rsdt_old/, "before");
  await assert.rejects(build(3), /rsdt_new.*残/s);
  assert.deepEqual(es.alias, [NEW]);
  assert.ok(es.indices.has(NEW));
});

test("付け替えは済んだのに応答だけ失敗しても、新しいほうは消さない", async () => {
  fail("POST", /_aliases/, "after");
  await assert.rejects(build(3), /残/);
  assert.deepEqual(es.alias, [NEW]);
  assert.ok(es.indices.has(NEW));
});

test("付け替えができなかったときは、古いほうがそのまま使える", async () => {
  fail("POST", /_aliases/, "before");
  await assert.rejects(build(3));
  assert.deepEqual(es.alias, [OLD]);
  assert.ok(es.indices.has(OLD));
});

for (const [name, method, pattern] of [
  ["送信", "POST", /_bulk/],
  ["refresh", "POST", /_refresh/],
  ["件数の確認", "GET", /_count/],
  ["今の別名の確認", "GET", /_alias\/rsdt/],
] as const) {
  test(`付け替えの前（${name}）で失敗したら、作りかけを消して、前のままにする`, async () => {
    fail(method, pattern, "before");
    await assert.rejects(build(3));
    assertUntouched();
  });
}

test("次のページを読んでいる間に送信が失敗しても、作りかけを消して、送信の失敗として止まる", async () => {
  fail("POST", /_bulk/, "before");
  // 受け取る前に失敗が確定するよう、DB の読み込みを送信より遅くする（受け手が無いと、プロセスごと落ちる）
  await assert.rejects(build(3, { delayMs: 200 }), /_bulk/);
  assertUntouched();
});

test("DB の読み込みが失敗したら、送信が終わるのを待ってから作りかけを消す", async () => {
  es.bulkDelayMs = 200;
  await assert.rejects(build(3, { failAt: 1 }), /DB が切れた/);
  // 待たずに消すと、あとから届いた送信が、同じ名前のインデックスを作り直してしまう
  await sleep(400);
  assertUntouched();
});

test("DB の読み込みと、そのとき送っていた分の両方が失敗しても、DB の失敗として止まる", async () => {
  es.bulkDelayMs = 200;
  fail("POST", /_bulk/, "after");
  await assert.rejects(build(3, { failAt: 1 }), /DB が切れた/);
  assertUntouched();
});

test("件数が合わなければ、付け替えない", async () => {
  await assert.rejects(buildIndex(NEW, pages(3), async () => 7, { count: 0 }), /件数が合いません/);
  assertUntouched();
});

test("DB が 0 件なら、付け替えずに止まる", async () => {
  await assert.rejects(build(0), /0 件/);
  assertUntouched();
});

test("同じ名前のインデックスがもうあるときは、それを消さない", async () => {
  es.indices.set(NEW, new Set(["x"]));
  await assert.rejects(build(3));
  assert.deepEqual([...es.indices.get(NEW)!], ["x"]);
});

test("rsdt_ で始まらないインデックスは消さない", async () => {
  es.indices.set("other", new Set(["x"]));
  await build(3);
  assert.deepEqual([...es.indices.keys()].sort(), ["other", NEW].sort());
});
