import { normalizeTitle, readSameTitleAnswer, titlesMatch } from '../../../supabase/functions/_shared/recurringMatch';
import { type ExistingRecord, findManualConflict, findRecurringConflict, mergeManualInto } from './conflicts';

const record = (over: Partial<ExistingRecord>): ExistingRecord => ({
  id: 'x',
  type: 'expense',
  date: '2026-11-20',
  amount: 600,
  payee: null,
  raw_payee: null,
  from_account_id: 'card',
  to_account_id: null,
  category_id: null,
  memo: null,
  auto_source: null,
  recurring_rule_id: null,
  ...over,
});

const rule = {
  name: 'サブスクA',
  match_names: [] as string[],
  type: 'expense',
  amount: 600,
  from_account_id: 'card',
  to_account_id: null,
};

describe('タイトルの見分け', () => {
  it('全角半角・大文字小文字・記号をそろえて、片方がもう片方を含めば同じ', () => {
    expect(normalizeTitle('Ｕ-ＮＥＸＴ')).toBe('unext');
    expect(titlesMatch(['U-NEXT'], ['VS U-NEXT JAPAN'])).toBe(true);
    expect(titlesMatch(['サブスクA'], ['ｻﾌﾞｽｸA 会費'])).toBe(true);
    expect(titlesMatch(['電気'], ['ガス'])).toBe(false);
    // 1文字は比べない
    expect(titlesMatch(['A'], ['ABC'])).toBe(false);
  });

  it('AI の返事から同じとされた候補を読む', () => {
    const list = [{ index: 0, name: 'サブスクA', date: '2026-11-20', amount: 600 }];
    expect(readSameTitleAnswer('{"match": 0}', list)).toBe(0);
    expect(readSameTitleAnswer('{"match": null}', list)).toBeNull();
    expect(readSameTitleAnswer('{"match": 3}', list)).toBeNull();
    expect(readSameTitleAnswer('読めない', list)).toBeNull();
  });
});

describe('定期支払いの回を入れる前の見分け', () => {
  it('前後5日の、名前が同じものを指す記録があれば重なっている（金額・口座が違っても）', () => {
    const mail = record({
      id: 'mail',
      date: '2026-11-23',
      amount: 650,
      from_account_id: 'bank',
      raw_payee: 'VS ｻﾌﾞｽｸA',
      auto_source: 'email',
    });
    expect(findRecurringConflict(rule, '2026-11-20', [mail])?.id).toBe('mail');
    expect(findRecurringConflict(rule, '2026-11-10', [mail])).toBeUndefined();
  });

  it('名前が違っても、金額と口座が同じなら重なっている。向きが違う・ほかの定期支払いの記録・使った記録は除く', () => {
    const same = record({ id: 'same', payee: 'ほかの名前' });
    expect(findRecurringConflict(rule, '2026-11-21', [same])?.id).toBe('same');
    expect(findRecurringConflict(rule, '2026-11-21', [{ ...same, type: 'income' }])).toBeUndefined();
    expect(findRecurringConflict(rule, '2026-11-21', [{ ...same, recurring_rule_id: 'other' }])).toBeUndefined();
    expect(findRecurringConflict(rule, '2026-11-21', [same], new Set(['same']))).toBeUndefined();
  });

  it('同じ口座・同じ金額でも別の取引（振替の入金先が違う）は、名前が違えば重ならない', () => {
    const transferRule = {
      ...rule,
      name: '積立',
      type: 'transfer',
      amount: 2000,
      from_account_id: 'bank',
      to_account_id: 'fund',
    };
    const charge = record({
      id: 'c',
      type: 'transfer',
      amount: 2000,
      from_account_id: 'bank',
      to_account_id: 'pay',
      payee: 'チャージ',
    });
    expect(findRecurringConflict(transferRule, '2026-11-15', [charge])).toBeUndefined();
    expect(findRecurringConflict(transferRule, '2026-11-15', [{ ...charge, to_account_id: 'fund' }])?.id).toBe('c');
  });
});

describe('手で入れた記録の見分け', () => {
  const manual = {
    type: 'expense',
    date: '2026-11-21',
    amount: 600,
    payee: 'サブスクA',
    from_account_id: 'card',
    to_account_id: null,
    category_id: 'cat',
    memo: null,
  };

  it('定期支払いの記録とは、前後5日で名前が同じものを指せば重なる', () => {
    const plan = record({
      id: 'plan',
      payee: 'サブスクA',
      recurring_rule_id: 'r',
      amount: 500,
      from_account_id: 'other',
    });
    expect(findManualConflict(manual, [plan])?.id).toBe('plan');
  });

  it('メールの記録とは、同じ金額・前後1日・同じ口座で重なる。写真は口座を見ない。手入力どうしは見ない', () => {
    const mail = record({ id: 'mail', auto_source: 'email', date: '2026-11-22' });
    expect(findManualConflict(manual, [mail])?.id).toBe('mail');
    expect(findManualConflict(manual, [{ ...mail, from_account_id: 'bank' }])).toBeUndefined();
    expect(findManualConflict(manual, [{ ...mail, auto_source: 'photo', from_account_id: 'cash' }])?.id).toBe('mail');
    expect(findManualConflict(manual, [{ ...mail, auto_source: null }])).toBeUndefined();
    expect(findManualConflict(manual, [{ ...mail, date: '2026-11-24' }])).toBeUndefined();
  });

  it('まとめるとき、メールの記録は金額・口座をそのままに内容を手入力に、定期支払いの記録は手入力に置き換える', () => {
    const mail = record({ id: 'mail', auto_source: 'email', payee: 'ｻﾌﾞｽｸ', amount: 610 });
    expect(mergeManualInto(manual, mail)).toEqual({
      payee: 'サブスクA',
      category_id: 'cat',
      memo: null,
      auto_reviewed: true,
    });
    const plan = record({ id: 'plan', payee: 'サブスクA', recurring_rule_id: 'r' });
    expect(mergeManualInto({ ...manual, payee: null }, plan)).toEqual({ ...manual, payee: 'サブスクA' });
  });
});
