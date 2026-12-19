/** 偽の Elasticsearch：es:index が使う API だけを、メモリの中でまねる。失敗も起こせる */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export type Failure = "before" | "after" | undefined;

export class FakeEs {
  /** インデックスの名前 → 入っているドキュメントの ID */
  readonly indices = new Map<string, Set<string>>();
  /** 別名 rsdt が指すインデックス */
  alias: string[] = [];
  readonly calls: string[] = [];
  /** "before"：何もせずに失敗を返す。"after"：処理はしたのに、応答だけ失敗する（接続が切れる） */
  failOn: (method: string, path: string) => Failure = () => undefined;
  bulkDelayMs = 0;
  /** 検索の条件つきの _count が返す件数 */
  countFor: (query: string) => number = () => 0;
  url = "";

  private server = createServer(async (req, res) => {
    const body = await read(req);
    const [method, path] = [req.method!, req.url!];
    this.calls.push(`${method} ${path}`);
    const failure = this.failOn(method, path);
    if (failure === "before") return void res.writeHead(500).end('{"error":"テストの失敗"}');
    if (path.endsWith("/_bulk")) await new Promise((ok) => setTimeout(ok, this.bulkDelayMs));
    const [status, json] = this.handle(method, path, body);
    if (failure === "after") return void req.socket.destroy();
    res.writeHead(status).end(JSON.stringify(json));
  });

  async start(): Promise<this> {
    await new Promise<void>((ok) => this.server.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private handle(method: string, path: string, body: string): [number, unknown] {
    const [, first = "", rest] = path.split("?")[0]!.split("/");
    if (first === "_alias") return this.alias.length ? [200, Object.fromEntries(this.alias.map((i) => [i, {}]))] : [404, {}];
    if (first === "_aliases") {
      for (const a of JSON.parse(body).actions) {
        if (a.remove) this.alias = this.alias.filter((i) => i !== a.remove.index);
        if (a.add) this.alias.push(a.add.index);
      }
      return [200, {}];
    }
    if (first.endsWith("*")) return [200, Object.fromEntries([...this.indices.keys()].map((i) => [i, {}]))];
    if (method === "PUT" && !rest) return this.indices.has(first) ? [400, {}] : (this.indices.set(first, new Set()), [200, {}]);
    if (method === "DELETE") {
      this.alias = this.alias.filter((i) => i !== first);
      return this.indices.delete(first) ? [200, {}] : [404, {}];
    }
    if (rest === "_bulk") {
      // 本物と同じく、無いインデックスに送ると自動で作られる
      if (!this.indices.has(first)) this.indices.set(first, new Set());
      for (const line of body.trim().split("\n")) {
        const id = JSON.parse(line).index?._id;
        if (id) this.indices.get(first)!.add(id);
      }
      return [200, { errors: false, items: [] }];
    }
    if (rest === "_count" && body) return [200, { count: this.countFor(body) }];
    if (rest === "_count") return [200, { count: this.indices.get(this.alias.includes(first) ? first : first === "rsdt" ? this.alias[0]! : first)?.size ?? 0 }];
    return [200, {}];
  }
}

async function read(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const p of req) parts.push(p as Buffer);
  return Buffer.concat(parts).toString("utf8");
}
