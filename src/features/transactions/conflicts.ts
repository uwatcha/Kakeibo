/**
 * 記録が重なったときの見分け方とまとめ方（2026-12-03 ユーザーの指定: 定期支払い・メール・写真・手入力のどの組み合わせでも、
 * 同じ支払いを二重に記録しない。タイトルは 手入力 > 定期支払いのルールの名前 > 自動で入った内容、金額は
 * メール > 手入力 > 定期支払いの目安。消した方の記録は record_conflicts に残し、「記録の確認」の「重複」から確かめる）。
 * メールが後から届いたときの見分けは email-import（importer の recurringDuplicate・manualDuplicate）
 */
import {
  closest,
  sameDirectionTypes,
  titlesMatch,
  withinMatchDays,
} from '../../../supabase/functions/_shared/recurringMatch';

export type ExistingRecord = {
  id: string;
  type: string;
  date: string;
  amount: number;
  payee: string | null;
  raw_payee: string | null;
  from_account_id: string | null;
  to_account_id: string | null;
  category_id: string | null;
  memo: string | null;
  auto_source: string | null;
  recurring_rule_id: string | null;
};

type RuleLike = {
  name: string;
  match_names: readonly string[];
  type: string;
  amount: number;
  from_account_id: string | null;
  to_account_id: string | null;
};

/** 記録の口座のうち、比べる側（収入は入金先、それ以外は出金元） */
const sideAccount = (r: { type: string; from_account_id: string | null; to_account_id: string | null }) =>
  r.type === 'income' ? r.to_account_id : r.from_account_id;

type Accounts = { type: string; from_account_id: string | null; to_account_id: string | null };
/**
 * 口座が同じか。振替は入金先もそろっていること（積立の振替と電子マネーへのチャージは、出金元と金額が同じでも別の取引。
 * 2026-12-03 のデータで、積立の予定とチャージが重なって見えた）
 */
const sameAccounts = (a: Accounts, b: Accounts) =>
  !!sideAccount(a) &&
  sideAccount(a) === sideAccount(b) &&
  (a.type !== 'transfer' || b.type !== 'transfer' || a.to_account_id === b.to_account_id);

const dayGap = (a: string, b: string) =>
  Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/**
 * 定期支払いの回を入れる前に、同じ支払いがもう記録されていないか（メール・写真・手入力のどれでも）。前後5日の同じ向きの記録で、
 * 名前（ルールの名前・覚えた利用先）が内容・利用先と同じものを指すか、金額と口座が同じもの。ほかの定期支払いの記録と、
 * もうほかの回と結び付けた記録（used）は除く
 */
export function findRecurringConflict(
  rule: RuleLike,
  date: string,
  existing: readonly ExistingRecord[],
  used: ReadonlySet<string> = new Set(),
): ExistingRecord | undefined {
  const types = sameDirectionTypes(rule.type);
  const matches = existing.filter(
    (t) =>
      !t.recurring_rule_id &&
      !used.has(t.id) &&
      types.includes(t.type) &&
      withinMatchDays(t.date, date) &&
      (titlesMatch([rule.name, ...rule.match_names], [t.payee, t.raw_payee]) ||
        (t.amount === rule.amount && sameAccounts(t, rule))),
  );
  return closest(matches, date);
}

/** 手で入れる記録の形（toTransactionRow の結果のうち、見分けに使うもの） */
export type ManualRow = {
  type: string;
  date: string;
  amount: number;
  payee: string | null;
  from_account_id: string | null;
  to_account_id: string | null;
  category_id: string | null;
  memo: string | null;
};

/**
 * 手で入れる記録と同じ支払いの、自動で入った記録（メール・写真）か定期支払いの記録。
 * - 定期支払い: 前後5日の同じ向きで、内容がルールの名前と同じものを指すか、金額と口座が同じ
 * - メール・写真: メールの重複の見分けと同じ（同じ金額・前後1日・同じ口座。写真は口座を推定で決めているので口座は見ない）
 * 手入力どうしは、本当に同じ買い物を2回したこともあるので、記録の画面のダイアログで確かめる（ここでは見ない）
 */
export function findManualConflict(row: ManualRow, existing: readonly ExistingRecord[]): ExistingRecord | undefined {
  const types = sameDirectionTypes(row.type);
  const matches = existing.filter((t) => {
    if (!types.includes(t.type)) return false;
    if (t.recurring_rule_id) {
      return (
        withinMatchDays(t.date, row.date) &&
        (titlesMatch([t.payee], [row.payee]) || (t.amount === row.amount && sameAccounts(t, row)))
      );
    }
    if (!t.auto_source) return false;
    return (
      dayGap(t.date, row.date) <= 1 && t.amount === row.amount && (t.auto_source === 'photo' || sameAccounts(t, row))
    );
  });
  return closest(matches, row.date);
}

/**
 * 手で入れた記録を、重なった記録にまとめるときに書き換える値。
 * - 定期支払いの記録（目安の金額・推定の口座）: 手で入れた内容に置き換える（ルールとのつながりは残す）
 * - メール・写真の記録: 金額・口座・日付は自動で入ったもの（メールの金額が正しい）のまま、内容・カテゴリ・メモは手入力
 */
export function mergeManualInto<T extends ManualRow>(
  row: T,
  existing: ExistingRecord,
): Partial<T> & { auto_reviewed?: boolean } {
  if (existing.recurring_rule_id) return { ...row, payee: row.payee || existing.payee };
  return {
    payee: row.payee || existing.payee,
    category_id: row.category_id ?? existing.category_id,
    memo: row.memo || existing.memo,
    auto_reviewed: true,
  } as Partial<T> & { auto_reviewed: boolean };
}
