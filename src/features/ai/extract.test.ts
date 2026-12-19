import type { Category } from '@/features/categories/api';

import {
  assignPaymentAccounts,
  draftAccounts,
  draftToRow,
  extractPrompt,
  isDraftReady,
  markDuplicates,
  type PhotoSource,
  toDrafts,
} from './extract';

const base = { user_id: 'u', sort_order: 0, is_archived: false, created_at: '' } as const;
const categories = [
  { ...base, id: 'food', parent_id: null, kind: 'expense', name: '食費' },
  { ...base, id: 'eatout', parent_id: 'food', kind: 'expense', name: '外食' },
] as Category[];
const accounts = [{ id: 'card' }, { id: 'bank' }];
const aliases = { account: (id: string | null) => (id === 'card' ? 'クレジットカードA' : '銀行A') };

describe('toDrafts', () => {
  it('口座とカテゴリを名前から戻し、形のおかしい行は捨てる', () => {
    const drafts = toDrafts(
      [
        {
          date: '2026-10-20',
          type: 'expense',
          amount: 1200,
          payee: ' ラーメン ',
          category: '食費 / 外食',
          from: 'クレジットカードA',
        },
        { date: '10/20', type: 'expense', amount: 500 },
        { date: '2026-10-20', type: 'expense', amount: -300 },
        { date: '2026-10-21', type: 'income', amount: 1000, from: '銀行A', to: '銀行A', category: 'ない' },
      ],
      accounts,
      categories,
      aliases,
    );
    expect(drafts).toEqual([
      expect.objectContaining({ payee: 'ラーメン', categoryId: 'eatout', fromAccountId: 'card', toAccountId: null }),
      expect.objectContaining({ type: 'income', fromAccountId: null, toAccountId: 'bank', categoryId: null }),
    ]);
  });

  it('配列でなければ空', () => {
    expect(toDrafts({ records: 1 }, accounts, categories, aliases)).toEqual([]);
  });

  it('ポイントで一部を払った支払いは、口座から出た額を金額にし、本来の金額とポイントを残す', () => {
    const [draft] = toDrafts(
      [{ date: '2026-11-16', type: 'expense', amount: 100, points: 40, payee: '自販機' }],
      accounts,
      categories,
      aliases,
    );
    expect(draft).toMatchObject({ amount: 60, pointsUsed: 40, listPrice: 100 });
    expect(draftToRow(draft, { payFrom: 'card', payTo: null }, '2026-11-24')).toMatchObject({
      amount: 60,
      list_price: 100,
      points_used: 40,
    });
  });

  it('ポイントが合計以上・収入のポイントは使わない', () => {
    const drafts = toDrafts(
      [
        { date: '2026-11-16', type: 'expense', amount: 100, points: 100 },
        { date: '2026-11-16', type: 'income', amount: 100, points: 10, to: '銀行A' },
      ],
      accounts,
      categories,
      aliases,
    );
    expect(drafts.map((d) => [d.amount, d.pointsUsed])).toEqual([
      [100, undefined],
      [100, undefined],
    ]);
  });
});

const blank = { duplicate: false, source: 'other' as const, payment: null, note: null };

describe('markDuplicates', () => {
  const d = (
    key: string,
    date: string,
    amount: number,
    payee: string | null = null,
    source: PhotoSource = 'other',
  ) => ({
    ...blank,
    key,
    date,
    type: 'expense' as const,
    amount,
    payee,
    categoryId: null,
    fromAccountId: null,
    toAccountId: null,
    source,
  });

  it('すでにある記録と同じ金額で前後1日以内、読み取りの中の2回目に印を付ける', () => {
    const marked = markDuplicates(
      [
        d('1', '2026-10-21', 100),
        d('2', '2026-10-23', 100),
        d('3', '2026-10-21', 200, 'A'),
        d('4', '2026-10-21', 200, 'A'),
        d('5', '2026-10-21', 200, 'B'),
      ],
      [{ date: '2026-10-20', amount: 100, auto_source: null }],
    );
    expect(marked.map((m) => m.duplicate)).toEqual([true, false, false, true, false]);
  });

  it('セルフレジの画面・自販機は、メールから入った記録と重なれば「メールで記録済み」', () => {
    const [screen, receipt] = markDuplicates(
      [d('1', '2026-10-21', 300, null, 'screen'), d('2', '2026-10-21', 300, null, 'receipt')],
      [{ date: '2026-10-21', amount: 300, auto_source: 'email' }],
    );
    expect(screen).toMatchObject({ duplicate: true, note: 'メールで記録済み' });
    expect(receipt).toMatchObject({ duplicate: true, note: null });
  });
});

describe('assignPaymentAccounts', () => {
  const d = (source: PhotoSource, payment: string | null, note: string | null = null) => ({
    ...blank,
    key: '1',
    date: '2026-10-21',
    type: 'expense' as const,
    amount: 150,
    payee: '自販機（お茶）',
    categoryId: null,
    fromAccountId: null,
    toAccountId: null,
    source,
    payment,
    note,
  });
  const match = (payment: string | null) => (payment === 'サンプルカード' ? 'card' : null);

  it('支払い方法が分かればその口座、分からないセルフレジ・自販機は現金', () => {
    const [byPayment, vending, receipt, emailed] = assignPaymentAccounts(
      [d('receipt', 'サンプルカード'), d('price', null), d('receipt', null), d('screen', null, 'メールで記録済み')],
      match,
      'wallet',
    );
    expect(byPayment).toMatchObject({ fromAccountId: 'card', note: '支払い方法: サンプルカード' });
    expect(vending).toMatchObject({ fromAccountId: 'wallet', note: '現金と判断' });
    expect(receipt.fromAccountId).toBeNull();
    expect(emailed.fromAccountId).toBeNull();
  });
});

describe('draftAccounts / isDraftReady / draftToRow', () => {
  const draft = (type: 'expense' | 'income' | 'transfer', from: string | null, to: string | null) => ({
    ...blank,
    key: '1',
    date: '2026-10-25',
    type,
    amount: 500,
    payee: 'A',
    categoryId: null,
    fromAccountId: from,
    toAccountId: to,
  });
  const fallback = { payFrom: 'wallet', payTo: 'bank' };

  it('AI が選べなかった口座は、上で選んだ口座を使う。振替は両方 AI が選んだときだけ', () => {
    expect(draftAccounts(draft('expense', null, null), fallback)).toEqual({
      fromAccountId: 'wallet',
      toAccountId: null,
    });
    expect(draftAccounts(draft('income', null, null), fallback)).toEqual({ fromAccountId: null, toAccountId: 'bank' });
    expect(isDraftReady(draft('transfer', 'card', null), fallback)).toBe(false);
    expect(isDraftReady(draft('expense', null, null), { payFrom: null, payTo: null })).toBe(false);
  });

  it('今日より後の日付は未確認で保存する', () => {
    expect(draftToRow(draft('expense', 'card', null), fallback, '2026-10-22')).toMatchObject({
      from_account_id: 'card',
      is_confirmed: false,
    });
  });
});

describe('extractPrompt（自動入力のルール・普段使わない口座）', () => {
  const accounts = [
    { id: 'wallet', kind: 'cash' as const, isArchived: false },
    { id: 'circle', kind: 'cash' as const, isArchived: false, isReserved: true },
  ];
  const aliases = { account: (id: string | null): string => (id === 'wallet' ? '財布A' : '現金B') };

  it('自分で書いたルールを、優先するルールとして入れる', () => {
    const prompt = extractPrompt('2026-10-28', accounts, [], aliases, 'サンプル店の食堂は食費 / 外食');
    expect(prompt).toContain('# 自分で決めたルール');
    expect(prompt).toContain('サンプル店の食堂は食費 / 外食');
    expect(extractPrompt('2026-10-28', accounts, [], aliases)).not.toContain('自分で決めたルール');
  });

  it('普段使わない口座は、AI に選ばせない', () => {
    const prompt = extractPrompt('2026-10-28', accounts, [], aliases);
    expect(prompt).toContain('財布A');
    expect(prompt).not.toContain('現金B');
  });
});

describe('レシートの品目の内訳', () => {
  const aliases = { account: (id: string | null): string => id ?? '' };
  it('品目が2つ以上なら内訳にし、合計との差を割引・調整の行にする。記録のカテゴリは金額の大きい品目（未分類なら全体のカテゴリ）', () => {
    const [draft] = toDrafts(
      [
        {
          date: '2026-11-01',
          type: 'expense',
          amount: 1000,
          payee: 'スーパー',
          category: '食費',
          source: 'receipt',
          items: [
            { name: 'パン', amount: 300, category: '食費' },
            { name: '洗剤', amount: 750, category: null },
          ],
        },
      ],
      [],
      categories,
      aliases,
    );
    expect(draft.items).toEqual([
      { category_id: 'food', name: 'パン', amount: 300, is_adjustment: false, shared: false },
      { category_id: null, name: '洗剤', amount: 750, is_adjustment: false, shared: false },
      { category_id: null, name: null, amount: -50, is_adjustment: true, shared: false },
    ]);
    // 金額の大きい品目（洗剤）が未分類なので、記録のカテゴリは AI が付けた全体のカテゴリのまま
    expect(draft.categoryId).toBe('food');
    expect(draftToRow(draft, { payFrom: 'wallet', payTo: null }, '2026-11-02').items).toHaveLength(3);
  });

  it('品目が1つなら内訳は作らない', () => {
    const [draft] = toDrafts(
      [{ date: '2026-11-01', type: 'expense', amount: 300, items: [{ name: 'パン', amount: 300, category: '食費' }] }],
      [],
      categories,
      aliases,
    );
    expect(draft.items).toBeUndefined();
  });
});

describe('extractPrompt（品目のカテゴリ・外税）', () => {
  it('品目ごとにカテゴリを決めること、外税は税込にすること、判断基準を伝える', () => {
    const cats: Category[] = [
      ...categories,
      { ...base, id: 'naka', parent_id: 'food', kind: 'expense', name: '中食' },
      { ...base, id: 'groc', parent_id: 'food', kind: 'expense', name: '食料品' },
    ];
    const prompt = extractPrompt('2026-11-02', [], cats, { account: () => '' });
    expect(prompt).toContain('店の種類やレシート全体で決めない');
    expect(prompt).toContain('本体 848円・8% → 916円');
    expect(prompt).toContain('レジ袋（有料のレジ袋代）は品目に入れない');
    expect(prompt).toContain('- 食費 / 中食:');
    expect(prompt).toContain('- 食費 / 食料品:');
  });
});
