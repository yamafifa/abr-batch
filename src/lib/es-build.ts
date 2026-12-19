import { ALIAS, INDEX_PREFIX, aliasTargets, es } from "./es.js";
import { fold } from "./fold.js";
import { ALL_COLUMNS, KEY_COLUMNS, type Row } from "./rsdt-columns.js";

/** 部分一致で探す列（AP の LIKE '%…%' と同じように探せる wildcard 型） */
const WILDCARD_COLUMNS = ["city", "ward", "oaza_cho", "koaza", "chome"] as const;
/** 完全一致で探す列 */
const EXACT_COLUMNS = ["blk_num", "rsdt_num"] as const;

const MAPPING = {
  dynamic: "strict",
  properties: {
    // 主キー 5 列を _ でつないだもの（例：131016_0001001_006_001_）。Rails の to_param と同じ形。
    // 主キーの各列は桁数が決まっていて数字だけなので、この文字列の順 = 主キーの順。並べ替えと search_after に使う
    key: { type: "keyword" },
    // 検索に使う値（fold.ts で文字をそろえたもの）。MySQL の utf8mb4_unicode_ci と同じように見つけるため
    fold: {
      properties: {
        ...Object.fromEntries(WILDCARD_COLUMNS.map((c) => [c, { type: "wildcard" }])),
        ...Object.fromEntries(EXACT_COLUMNS.map((c) => [c, { type: "keyword" }])),
      },
    },
    // 元の 22 列は表示に使うだけなので、検索用の索引を作らない
    ...Object.fromEntries(ALL_COLUMNS.map((c) => [c, { type: "keyword", index: false, doc_values: false }])),
  },
};

const keyString = (r: Row): string => KEY_COLUMNS.map((c) => r[c] ?? "").join("_");

type BulkResponse = { errors: boolean; items: { index: { _id: string; status: number; error?: unknown } }[] };

async function bulk(index: string, rows: Row[]): Promise<void> {
  const lines: string[] = [];
  for (const r of rows) {
    const key = keyString(r);
    const folded = Object.fromEntries(
      [...WILDCARD_COLUMNS, ...EXACT_COLUMNS].filter((c) => r[c] !== null).map((c) => [c, fold(r[c]!)]),
    );
    lines.push(JSON.stringify({ index: { _id: key } }), JSON.stringify({ key, ...r, fold: folded }));
  }
  const res = await es<BulkResponse>("POST", `/${index}/_bulk`, lines.join("\n") + "\n", "application/x-ndjson");
  if (res.errors) {
    const failed = res.items.filter((i) => i.index.error);
    throw new Error(`Bulk で ${failed.length} 件失敗しました。最初の 1 件: ${JSON.stringify(failed[0])}`);
  }
}

/**
 * 新しいインデックスに全件を入れて、別名を付け替え、古いものを消す
 * - 付け替えを送る前に失敗したら、作りかけを消す。別名は古いほうを指したまま
 * - 付け替えを送ったあとの失敗では、新しいインデックスを消さない。応答が失敗でも、付け替えは済んでいるかもしれず、
 *   消すと AP の検索が使えなくなるため。残ったものは、次に成功したときに「古いインデックス」として消える
 * progress.count には、送った件数を入れていく（失敗したときも、呼んだ側がログに書けるように）
 */
export async function buildIndex(
  index: string,
  pages: AsyncIterable<Row[]>,
  countDb: () => Promise<number>,
  progress: { count: number },
): Promise<{ deleted: string[] }> {
  let created = false;
  let switching = false;
  let sending: Promise<void> | undefined;
  try {
    // 取り込み中は refresh（検索に出す処理）を止めて速くする。1 台なので複製は作らない
    await es("PUT", `/${index}`, {
      settings: { number_of_shards: 1, number_of_replicas: 0, refresh_interval: "-1" },
      mappings: MAPPING,
    });
    created = true;

    // DB から次のページを読む間に、前のページを Elasticsearch に送る
    for await (const rows of pages) {
      await sending;
      sending = bulk(index, rows);
      // 次のページを読む間に失敗すると、await する前なので受け手が無く、プロセスごと落ちる。ここで受けておく（失敗は次の await で伝わる）
      sending.catch(() => {});
      progress.count += rows.length;
    }
    await sending;

    await es("PUT", `/${index}/_settings`, { index: { refresh_interval: null } });
    await es("POST", `/${index}/_refresh`);

    // 0 件どうしでも件数は合うので、先に見る。付け替えると AP の検索が空になる
    if (progress.count === 0) throw new Error("DB が 0 件なので止めました。先に npm run import:v3 などでデータを入れてください");

    // 確かめる：MySQL と件数が同じか
    const dbCount = await countDb();
    const esCount = (await es<{ count: number }>("GET", `/${index}/_count`)).count;
    console.log(`MySQL: ${dbCount.toLocaleString()} 件  Elasticsearch: ${esCount.toLocaleString()} 件`);
    if (esCount !== dbCount || esCount !== progress.count) {
      throw new Error(`件数が合いません（MySQL ${dbCount}、送った件数 ${progress.count}、Elasticsearch ${esCount}）`);
    }

    // 別名を付け替える（外すのと付けるのを 1 回で行うので、AP から見て別名が無くなる瞬間は無い）
    const olds = await aliasTargets();
    switching = true;
    await es("POST", "/_aliases", {
      actions: [...olds.map((o) => ({ remove: { index: o, alias: ALIAS } })), { add: { index, alias: ALIAS } }],
    });

    // 古いインデックスを消す（このバッチが作った rsdt_ で始まるものだけ）
    const all = Object.keys(await es<Record<string, unknown>>("GET", `/${INDEX_PREFIX}*?expand_wildcards=open,closed`));
    const deleted = all.filter((i) => i !== index && i.startsWith(INDEX_PREFIX));
    for (const d of deleted) await es("DELETE", `/${d}`);
    return { deleted };
  } catch (e) {
    if (switching) {
      throw new Error(
        `別名の付け替えを始めたあとで失敗しました。新しいインデックス ${index} は、もう使われているかもしれないので残しています` +
          `（もう一度 npm run es:index が成功すれば、要らないものは消えます）。原因: ${String(e)}`,
        { cause: e },
      );
    }
    // 送っている途中なら、終わるのを待つ。先に消すと、あとから届いた分で同じ名前のインデックスが作り直されてしまう
    await sending?.catch(() => {});
    // 作りかけのインデックスは消す（別名はまだ古いほうを指している）
    if (created) await es("DELETE", `/${index}`).catch(() => {});
    throw e;
  }
}
