import { parseSignedYen } from '@/lib/money';

/**
 * 1つの記録の内訳（2026-11-02 改善要望）。記録の金額は支払った合計のまま、品目の行（品名・カテゴリ・金額）を持ち、
 * 最後の「調整」の行 = 合計 − 品目の合計 で、割引・消費税の端数のずれなどを吸収する（ユーザーの指定で案C + 調整の行）。
 * 集計のカテゴリ別は内訳で数え、調整の行は「割引・調整」として数える。
 * shared は立て替えに含める品目（2026-12-19 ユーザーの指定: 相手の分は記録全体で相手と金額を決め、品目には印だけ付ける）
 */
export type TransactionItem = {
  category_id: string | null;
  name: string | null;
  amount: number;
  is_adjustment: boolean;
  shared?: boolean;
};

/** 入力中の品目の行（金額は入力のままの文字。品目ごとの割引はマイナスも書ける） */
export type ItemDraft = {
  key: string;
  name: string;
  categoryId: string | null;
  amount: string;
  /** 立て替えに含める */
  shared?: boolean;
};

/**
 * 支払いに含まれる立て替え（2026-12-19）。相手ごとに金額を決め、保存すると口座のない立て替えの記録（split_from_id）になる。
 * id は作ってある立て替えの記録（編集のとき）
 */
export type ShareDraft = { key: string; toAccountId: string | null; amount: string; id?: string };

/** 立て替えの記録にする相手の分（相手と金額が読めるもの） */
export type SplitAdvance = { id?: string; toAccountId: string; amount: number };

export function splitAdvances(shares: readonly ShareDraft[]): SplitAdvance[] {
  return shares.flatMap((s) => {
    const amount = parseSignedYen(s.amount);
    return s.toAccountId && amount !== null ? [{ id: s.id, toAccountId: s.toAccountId, amount }] : [];
  });
}

/** 立て替えの合計（読めない金額は 0） */
export const sharesTotal = (shares: readonly Pick<ShareDraft, 'amount'>[]) =>
  shares.reduce((sum, s) => sum + (parseSignedYen(s.amount) ?? 0), 0);

/** 自分の分 = 合計 − 立て替え */
export const ownAmount = (total: number, shares: readonly Pick<ShareDraft, 'amount'>[]) => total - sharesTotal(shares);

/**
 * 立て替えを相手の人数＋自分で同じ額に分ける（印の付いた品目があればその合計、なければ記録の合計を分ける）。
 * 端数は自分の分に入れる
 */
export function evenShare(total: number, items: readonly ItemDraft[], people: number): number {
  const marked = items.filter((i) => i.shared);
  const base = marked.length > 0 ? itemsTotal(marked) : total;
  return Math.floor(base / (people + 1));
}

/** 記録のうち自分の支出として数える額（払った額 − 含まれる立て替え） */
export const ownExpense = (t: { amount: number; shared_amount?: number | null }) => t.amount - (t.shared_amount ?? 0);

/** 集計で調整の行を数えるときのカテゴリの代わり */
export const ADJUSTMENT_KEY = 'adjustment';
export const ADJUSTMENT_LABEL = '割引・調整';

/** 品目の合計（読めない金額は 0） */
export function itemsTotal(items: readonly Pick<ItemDraft, 'amount'>[]): number {
  return items.reduce((sum, i) => sum + (parseSignedYen(i.amount) ?? 0), 0);
}

/** 調整の行の額 = 合計 − 品目の合計（立て替えの行も品目として引く） */
export function adjustmentOf(total: number, items: readonly Pick<ItemDraft, 'amount'>[]): number {
  return total - itemsTotal(items);
}

/** 保存する内訳の行: 品目（金額が読めて、品名か金額があるもの）と、0 でなければ調整の行。total は払った合計 */
export function toItemRows(total: number, items: readonly ItemDraft[]): TransactionItem[] {
  const rows: TransactionItem[] = items
    .filter((i) => parseSignedYen(i.amount) !== null)
    .map((i) => ({
      category_id: i.categoryId,
      name: i.name.trim() || null,
      amount: parseSignedYen(i.amount)!,
      is_adjustment: false,
      shared: !!i.shared,
    }));
  if (rows.length === 0) return [];
  const adjustment = total - rows.reduce((sum, r) => sum + r.amount, 0);
  return adjustment === 0
    ? rows
    : [...rows, { category_id: null, name: null, amount: adjustment, is_adjustment: true, shared: false }];
}

/** 内訳があるときの記録のカテゴリ（一覧などに出す代表）: いちばん金額の大きい品目のカテゴリ */
export function mainCategory(items: readonly TransactionItem[]): string | null {
  const products = items.filter((i) => !i.is_adjustment);
  if (products.length === 0) return null;
  return [...products].sort((a, b) => b.amount - a.amount)[0].category_id;
}

/**
 * 集計のための分け方（自分の分だけ）: 内訳があれば品目ごと（調整の行は ADJUSTMENT_KEY）、なければ記録のカテゴリで1つ。
 * 含まれる立て替え（shared_amount）は、立て替えに含める印の付いた品目から金額の割合で引く（印がなければ品目全体から。
 * 端数はいちばん大きい品目から引く）
 */
export function categoryPieces(t: {
  amount: number;
  category_id: string | null;
  shared_amount?: number | null;
  items?: readonly TransactionItem[] | null;
}): { categoryId: string | null; amount: number }[] {
  const share = t.shared_amount ?? 0;
  if (!t.items || t.items.length === 0) return [{ categoryId: t.category_id, amount: t.amount - share }];
  const pieces = t.items.map((i) => ({
    categoryId: i.is_adjustment ? ADJUSTMENT_KEY : i.category_id,
    amount: i.amount,
  }));
  if (share === 0) return pieces;
  const products = t.items.flatMap((i, n) =>
    !i.is_adjustment && i.amount > 0 ? [{ n, amount: i.amount, shared: !!i.shared }] : [],
  );
  const marked = products.filter((p) => p.shared);
  const targets = marked.length > 0 ? marked : products;
  const base = targets.reduce((sum, p) => sum + p.amount, 0);
  if (base === 0) return [...pieces, { categoryId: t.category_id, amount: -share }];
  let left = share;
  for (const p of targets) {
    const cut = Math.floor((share * p.amount) / base);
    pieces[p.n].amount -= cut;
    left -= cut;
  }
  const largest = [...targets].sort((a, b) => b.amount - a.amount)[0];
  pieces[largest.n].amount -= left;
  return pieces;
}

/** 編集画面に読み込むときの品目の行（調整の行は計算で出すので入れない） */
export function toItemDrafts(items: readonly TransactionItem[] | null | undefined): ItemDraft[] {
  return (items ?? [])
    .filter((i) => !i.is_adjustment)
    .map((i, n) => ({
      key: `item-${n}`,
      name: i.name ?? '',
      categoryId: i.category_id,
      amount: String(i.amount),
      shared: !!i.shared,
    }));
}

/** 編集画面に読み込むときの立て替え（その支払いから分けた立て替えの記録） */
export function toShareDrafts(
  advances: readonly { id: string; to_account_id: string | null; amount: number }[],
): ShareDraft[] {
  return advances.map((a) => ({
    key: `share-${a.id}`,
    id: a.id,
    toAccountId: a.to_account_id,
    amount: String(a.amount),
  }));
}
