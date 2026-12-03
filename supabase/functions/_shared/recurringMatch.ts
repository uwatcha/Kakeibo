/**
 * 定期支払いの記録と、メールから入れた記録が同じ支払いかを見分ける（2026-12-03 ユーザーの指定: 定期支払いの自動の記録と
 * メールからの記録が二重になっていた。近い時期に、タイトルから同じものと考えられる記録を重複とする。先に入った記録を残し、
 * 後の記録は入れない。金額はメールの金額）。アプリ（定期支払いの予定を入れるとき）と email-import の両方で使うので、
 * ほかのファイルを読み込まない
 */

/** どこまで日付がずれても同じ回とみなすか（カードの請求日・口座振替の日は、定期支払いの日から数日ずれる） */
export const RECURRING_MATCH_DAYS = 5;

/** 比べるための形: 全角半角・大文字小文字をそろえ、空白・記号・長音を取る（「U-NEXT」と「ＵＮＥＸＴ」を同じに） */
export function normalizeTitle(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}ー]/gu, '');
}

/**
 * 名前（定期支払いの名前と、前に同じと分かったメールの利用先）のどれかと、タイトル（メールの利用先・内容）のどれかが、
 * 片方がもう片方を含めば同じとみなす。2文字未満は比べない
 */
export function titlesMatch(names: readonly (string | null)[], titles: readonly (string | null)[]): boolean {
  const a = names.flatMap((n) => (n ? [normalizeTitle(n)] : [])).filter((n) => n.length >= 2);
  const b = titles.flatMap((t) => (t ? [normalizeTitle(t)] : [])).filter((t) => t.length >= 2);
  return a.some((x) => b.some((y) => x.includes(y) || y.includes(x)));
}

/** 口座から出ていく（支払い・振替）か、入ってくる（収入）か。同じ向きの記録どうしだけを比べる */
export const sameDirectionTypes = (type: string): string[] =>
  type === 'income' ? ['income'] : ['expense', 'transfer'];

const dayGap = (a: string, b: string) =>
  Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

export const withinMatchDays = (a: string, b: string) => dayGap(a, b) <= RECURRING_MATCH_DAYS;

/** 候補のうち、日付がいちばん近いもの */
export function closest<T extends { date: string }>(items: readonly T[], date: string): T | undefined {
  return [...items].sort((x, y) => dayGap(x.date, date) - dayGap(y.date, date))[0];
}

/** 名前で見分けられなかったとき、AI に同じ支払いか決めてもらう */
export type SameTitleCandidate = { index: number; name: string; date: string; amount: number };

export function sameTitlePrompt(): string {
  return [
    'あなたは家計簿の入力係です。カード・銀行のメールの1件の利用が、登録してある定期支払い（サブスク・公共料金など）の候補の',
    'どれかと同じ支払いかを、名前から判断してください。略称・英語とカタカナ・会社名とサービス名の違いは同じとみなします',
    '（例: 「アマプラ」と「ｱﾏｿﾞﾝﾌﾟﾗｲﾑｶｲﾋ」、「電気」と「北海道電力」）。金額が違っても、名前が同じものを指していれば同じです。',
    '別の店・別のサービスなら同じではありません。',
    '次の JSON だけを返してください: {"match": 候補の index（同じものがなければ null）}',
  ].join('\n');
}

export function sameTitleQuestion(
  mail: { date: string; amount: number; titles: readonly (string | null)[] },
  candidates: readonly SameTitleCandidate[],
): string {
  return JSON.stringify({
    mail: { date: mail.date, amount: mail.amount, names: mail.titles.filter(Boolean) },
    candidates,
  });
}

/** AI の返事から、同じとされた候補の index を読む（読めなければ null） */
export function readSameTitleAnswer(text: string, candidates: readonly SameTitleCandidate[]): number | null {
  try {
    const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { match?: unknown };
    return typeof json.match === 'number' && candidates.some((c) => c.index === json.match) ? json.match : null;
  } catch {
    return null;
  }
}
