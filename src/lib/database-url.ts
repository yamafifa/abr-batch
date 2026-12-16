import "dotenv/config";

export type DatabaseConfig = { host: string; port: number; user: string; password: string; database: string };

/**
 * .env の DATABASE_URL を読んで、接続に使う形にする
 * 無い・形が違うときは、.env の設定を案内して止める。
 * URL の中身はエラー文に出さない（パスワードが入っているため。new URL のエラーをそのまま投げると、中身が画面に出る）
 */
export function databaseConfig(value = process.env["DATABASE_URL"]): DatabaseConfig {
  if (!value) throw guide("DATABASE_URL がありません");
  try {
    const url = new URL(value);
    const config = {
      // IPv6 は URL では [::1] と書くが、接続には角かっこの無い形を渡す
      host: url.hostname.replace(/^\[(.*)\]$/, "$1"),
      port: Number(url.port || 3306),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.replace(/^\//, "")),
    };
    // パスワードの @ / ? # をそのまま書くと、URL の区切りがずれて、パスワードの一部がホスト名や DB 名になる。
    // ホスト名は接続のエラー文に出るので、つなぐ前に止める
    const shifted = /[@/]/.test(url.pathname.slice(1)) || /@/.test(url.search + url.hash);
    if (!shifted && /^(mysql|mariadb):$/.test(url.protocol) && config.host && config.database) return config;
  } catch {
    // 下で案内を出す。元のエラーは、URL の中身が入っているので付けない
  }
  throw guide("DATABASE_URL の形が正しくありません");
}

function guide(problem: string): Error {
  return new Error(
    `${problem}。.env に DATABASE_URL="mysql://ユーザー:パスワード@ホスト:ポート/DB名" の形で書いてください。パスワードの記号は、@ は %40、/ は %2F、? は %3F、# は %23 のように書きます` +
      "（手元の DB なら cp .env.example .env）",
  );
}
