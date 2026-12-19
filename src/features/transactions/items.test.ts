import { parseSignedYen } from '@/lib/money';

import {
  ADJUSTMENT_KEY,
  adjustmentOf,
  categoryPieces,
  evenShare,
  mainCategory,
  ownExpense,
  toItemDrafts,
  toItemRows,
} from './items';

const item = (name: string, categoryId: string | null, amount: string) => ({ key: name, name, categoryId, amount });

describe('内訳', () => {
  it('品目の金額はマイナス（品目の割引）も読む', () => {
    expect(parseSignedYen('120')).toBe(120);
    expect(parseSignedYen('−20')).toBe(-20);
    expect(parseSignedYen('-1,000')).toBe(-1000);
    expect(parseSignedYen('')).toBeNull();
    expect(parseSignedYen('-')).toBeNull();
  });

  it('調整の行 = 合計 − 品目の合計（割引・消費税の端数のずれ）', () => {
    // レシートの合計 1,058円、品目は税込で計算すると 1,060円 → 調整 −2円
    const items = [item('おにぎり', 'food', '540'), item('洗剤', 'daily', '520')];
    expect(adjustmentOf(1058, items)).toBe(-2);
    expect(toItemRows(1058, items)).toEqual([
      { category_id: 'food', name: 'おにぎり', amount: 540, is_adjustment: false, shared: false },
      { category_id: 'daily', name: '洗剤', amount: 520, is_adjustment: false, shared: false },
      { category_id: null, name: null, amount: -2, is_adjustment: true, shared: false },
    ]);
  });

  it('合計と品目の合計が同じなら調整の行は作らない。品目がなければ内訳なし', () => {
    expect(toItemRows(1060, [item('おにぎり', 'food', '540'), item('洗剤', 'daily', '520')])).toHaveLength(2);
    expect(toItemRows(500, [item('空', null, '')])).toEqual([]);
  });

  it('代表のカテゴリは、いちばん金額の大きい品目のもの', () => {
    const rows = toItemRows(1000, [item('a', 'food', '300'), item('b', 'daily', '700')]);
    expect(mainCategory(rows)).toBe('daily');
  });

  it('集計では品目ごとのカテゴリと、調整の行に分ける。内訳がなければ記録のカテゴリ', () => {
    const rows = toItemRows(1058, [item('おにぎり', 'food', '540'), item('洗剤', 'daily', '520')]);
    expect(categoryPieces({ amount: 1058, category_id: 'food', items: rows })).toEqual([
      { categoryId: 'food', amount: 540 },
      { categoryId: 'daily', amount: 520 },
      { categoryId: ADJUSTMENT_KEY, amount: -2 },
    ]);
    expect(categoryPieces({ amount: 500, category_id: 'food', items: [] })).toEqual([
      { categoryId: 'food', amount: 500 },
    ]);
  });

  it('編集に読み込むときは、調整の行を除く', () => {
    const rows = toItemRows(1058, [item('おにぎり', 'food', '540')]);
    expect(toItemDrafts(rows).map((d) => [d.name, d.amount])).toEqual([['おにぎり', '540']]);
  });
});

describe('支払いに含まれる立て替え（2026-12-19）', () => {
  const row = (category_id: string | null, amount: number, shared = false, is_adjustment = false) => ({
    category_id,
    name: null,
    amount,
    is_adjustment,
    shared,
  });

  it('自分の支出 = 払った額 − 含まれる立て替え', () => {
    expect(ownExpense({ amount: 3000, shared_amount: 800 })).toBe(2200);
    expect(ownExpense({ amount: 3000 })).toBe(3000);
  });

  it('内訳がなければ、記録のカテゴリから相手の分を引く', () => {
    expect(categoryPieces({ amount: 3000, shared_amount: 800, category_id: 'food' })).toEqual([
      { categoryId: 'food', amount: 2200 },
    ]);
  });

  it('相手の分は、印の付いた品目から金額の割合で引く（端数はいちばん大きい品目から）', () => {
    const pieces = categoryPieces({
      amount: 1000,
      shared_amount: 301,
      category_id: 'food',
      items: [row('food', 600, true), row('snack', 300, true), row('daily', 100)],
    });
    expect(pieces).toEqual([
      { categoryId: 'food', amount: 399 },
      { categoryId: 'snack', amount: 200 },
      { categoryId: 'daily', amount: 100 },
    ]);
    expect(pieces.reduce((sum, p) => sum + p.amount, 0)).toBe(699);
  });

  it('印がなければ品目全体から引き、調整の行は引かない', () => {
    expect(
      categoryPieces({
        amount: 990,
        shared_amount: 500,
        category_id: 'food',
        items: [row('food', 500), row('daily', 500), row(null, -10, false, true)],
      }),
    ).toEqual([
      { categoryId: 'food', amount: 250 },
      { categoryId: 'daily', amount: 250 },
      { categoryId: ADJUSTMENT_KEY, amount: -10 },
    ]);
  });

  it('人数で割る: 印の付いた品目の合計（なければ記録の合計）を、相手＋自分で同じ額に分ける', () => {
    const items = [
      { key: 'a', name: '', categoryId: null, amount: '900', shared: true },
      { key: 'b', name: '', categoryId: null, amount: '500' },
    ];
    expect(evenShare(1400, items, 2)).toBe(300);
    expect(evenShare(1000, [], 2)).toBe(333);
  });
});
