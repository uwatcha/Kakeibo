// メールからの記録の、1人分の処理（読み取ったメールを email_imports に入れ、記録を足す）。
// DB や AI を呼ばない部分は _shared/emailParse.ts（メールの読み取り）と _shared/emailPayee.ts（内容・カテゴリの決め方）
import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';

import {
  type Bill,
  type EmailKind,
  isAtm,
  isDebitCardName,
  parseMail,
  SOURCE_OF,
  topUpTarget,
} from '../_shared/emailParse.ts';
import { MAIL_DEBIT_NAME } from '../_shared/personal.ts';
import {
  addDays,
  buildPayeePrompt,
  type PayeeCategory,
  payeeQuestions,
  type PayeeQuestion,
  type PayeeRule,
  readPayeeAnswers,
} from '../_shared/emailPayee.ts';
import {
  FALLBACK_MODEL,
  GeminiError,
  generateWithRetry,
  isTemporary,
  LIGHT_FALLBACK_MODEL,
} from '../_shared/gemini.ts';
import {
  closest,
  RECURRING_MATCH_DAYS,
  readSameTitleAnswer,
  sameDirectionTypes,
  type SameTitleCandidate,
  sameTitlePrompt,
  sameTitleQuestion,
  titlesMatch,
} from '../_shared/recurringMatch.ts';

export type Mail = { id: string; from: string; subject: string; date: string; body: string };

type ImportRow = {
  id: string;
  message_id: string;
  item_index: number;
  kind: EmailKind | null;
  date: string | null;
  amount: number | null;
  raw_payee: string | null;
  status: string;
  transaction_id: string | null;
};

/** 同じ利用とみなす日付の差（デビットカード と 連携サービス、予定との照らし合わせ） */
const MATCH_DAYS = 3;
/** 入金を給料の予定と照らし合わせる日付の差（手で入れた予定は休みの日の前倒しをしていないことがある） */
const SALARY_DAYS = 7;
/** 手入力との重複とみなす日付の差 */
const DUPLICATE_DAYS = 1;
/** 通知しない状態（ほかの記録と同じ利用・オフの種類・重複で「追加しない」） */
const SILENT = new Set(['merged', 'ignored', 'dismissed']);

const tokyoDate = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const tokyoToday = () => tokyoDate(new Date().toISOString());

/** 1人分の処理。db は service role（RLS を通らない）なので、すべての問い合わせで user_id を絞る */
export class Importer {
  private rules = new Map<string, PayeeRule>();
  private categories: PayeeCategory[] = [];
  private accounts = new Map<string, string | null>();
  private enabled = new Map<string, boolean>();
  /** ATM の引き出し・預け入れで振り替える現金の口座 */
  private atmCash: string | null = null;
  /** 電子マネーへの入金を見分けるための口座（topUpTarget） */
  private accountList: { id: string; name: string; kind: string; is_archived: boolean }[] = [];

  constructor(
    private db: SupabaseClient,
    private userId: string,
  ) {}

  async load() {
    const [rules, categories, sources, settings, cash, accountList] = await Promise.all([
      this.db.from('payee_rules').select('raw_payee, kind, payee, category_id').eq('user_id', this.userId),
      this.db.from('categories').select('id, name, kind, parent_id, is_archived').eq('user_id', this.userId),
      this.db.from('email_import_sources').select('source, enabled, account_id').eq('user_id', this.userId),
      this.db.from('email_import_settings').select('atm_cash_account_id').eq('user_id', this.userId).maybeSingle(),
      this.db
        .from('accounts')
        .select('id')
        .eq('user_id', this.userId)
        .eq('kind', 'cash')
        .eq('is_archived', false)
        .order('created_at')
        .limit(1),
      this.db.from('accounts').select('id, name, kind, is_archived').eq('user_id', this.userId),
    ]);
    this.accountList = accountList.data ?? [];
    this.atmCash = settings.data?.atm_cash_account_id ?? cash.data?.[0]?.id ?? null;
    for (const r of (rules.data ?? []) as PayeeRule[]) this.rules.set(r.raw_payee, r);
    this.categories = (categories.data ?? []) as PayeeCategory[];
    for (const s of sources.data ?? []) {
      this.accounts.set(s.source, s.account_id);
      this.enabled.set(s.source, s.enabled && !!s.account_id);
    }
  }

  /** 届いたメールを読み取って email_imports に入れる。既読にしてよいメールの id を返す */
  async ingest(mails: Mail[], startedAt: string | null): Promise<string[]> {
    const accepted: string[] = [];
    const ids = mails.map((m) => m.id);
    const { data: known } = await this.db
      .from('email_imports')
      .select('message_id')
      .eq('user_id', this.userId)
      .in('message_id', ids.length > 0 ? ids : ['-']);
    const seen = new Set((known ?? []).map((k) => k.message_id));
    for (const mail of mails) {
      if (seen.has(mail.id)) {
        accepted.push(mail.id);
        continue;
      }
      // 合言葉を作る前に届いたメールは読まない（過去のメールはさかのぼらない）。既読にもしない
      if (startedAt && new Date(mail.date) < new Date(startedAt)) continue;
      const parsed = parseMail(mail);
      const base = { user_id: this.userId, message_id: mail.id, received_at: mail.date };
      let rows: Record<string, unknown>[] = [];
      if (parsed.type === 'items') {
        rows = parsed.items.map((item, i) => ({
          ...base,
          item_index: i,
          kind: item.kind,
          date: item.date,
          amount: item.amount,
          raw_payee: item.rawPayee,
          status: this.enabled.get(SOURCE_OF[item.kind]) ? 'new' : 'ignored',
          notified: !this.enabled.get(SOURCE_OF[item.kind]),
        }));
      } else if (parsed.type === 'bill') {
        const plan = await this.applyBill(parsed.bill, mail.date);
        rows = [
          {
            ...base,
            kind: parsed.bill.kind,
            date: tokyoDate(mail.date),
            amount: parsed.bill.amount,
            status: 'bill',
            subject: parsed.bill.month ? `${Number(parsed.bill.month.slice(5, 7))}月分` : null,
            transaction_id: plan,
          },
        ];
      } else if (parsed.type === 'notice') {
        rows = [{ ...base, status: 'notice', subject: mail.subject.slice(0, 200) }];
      } else if (parsed.type === 'unreadable') {
        rows = [{ ...base, status: 'unreadable', subject: mail.subject.slice(0, 200) }];
      }
      if (rows.length > 0) {
        const { error } = await this.db.from('email_imports').insert(rows);
        if (error && !/duplicate key/.test(error.message)) throw error;
      }
      accepted.push(mail.id);
    }
    return accepted;
  }

  /**
   * 電気・ガスの請求: その定期支払い（名前に「電気」「ガス」を含むもの）の、まだ確認していない次の予定を探し、
   * 請求額が分かれば予定の金額をそれに直す（確認はしない。支払いはクレカ・口座振替の記録で入る）。見つけた予定の id を返す
   */
  private async applyBill(bill: Bill, receivedIso: string): Promise<string | null> {
    const word = bill.kind === 'electricity_bill' ? '電気' : 'ガス';
    const { data: rules } = await this.db
      .from('recurring_rules')
      .select('id')
      .eq('user_id', this.userId)
      .ilike('name', `%${word}%`);
    const ruleIds = (rules ?? []).map((r) => r.id as string);
    if (ruleIds.length === 0) return null;
    const { data: plans } = await this.db
      .from('transactions')
      .select('id, amount')
      .eq('user_id', this.userId)
      .in('recurring_rule_id', ruleIds)
      .eq('is_confirmed', false)
      .gte('date', addDays(tokyoDate(receivedIso), -7))
      .order('date')
      .limit(1);
    const plan = plans?.[0];
    if (!plan) return null;
    if (bill.amount !== null && plan.amount !== bill.amount) {
      const { error } = await this.db
        .from('transactions')
        .update({ amount: bill.amount })
        .eq('id', plan.id)
        .eq('user_id', this.userId);
      if (error) throw error;
    }
    return plan.id as string;
  }

  /** 待ち（new・AI 待ち）を処理する。force は「重複の可能性」から追加するときの id */
  async process(force?: string) {
    const { data } = await this.db
      .from('email_imports')
      .select('id, message_id, item_index, kind, date, amount, raw_payee, status, transaction_id')
      .eq('user_id', this.userId)
      .in('status', force ? ['duplicate'] : ['new', 'pending_ai'])
      .order('date')
      .order('created_at');
    const rows = ((data ?? []) as ImportRow[]).filter((r) => !force || r.id === force);
    if (rows.length === 0) return;

    // 対応表にない利用先は、まとめて AI に決めてもらう。混み合いならその行は待ちにする
    // ATM・電子マネーへの入金は振替にするので、内容を AI に聞かない
    const unknown = payeeQuestions(
      rows.filter((r) => !isAtm(r.raw_payee) && !this.isTopUp(r)),
      new Set(this.rules.keys()),
    );
    let aiBusy = false;
    if (unknown.length > 0) aiBusy = !(await this.askAi(unknown));

    for (const row of rows) {
      const needsAi = row.raw_payee && !this.rules.has(row.raw_payee) && !this.unknownToAi.has(row.raw_payee);
      if (aiBusy && needsAi && unknown.some((u) => u.raw === row.raw_payee)) {
        if (row.status !== 'pending_ai') await this.setStatus(row.id, 'pending_ai');
        continue;
      }
      await this.handle(row, !!force);
    }
  }

  /** AI が「分からない」とした利用先（内容は読みやすくしたカタカナのまま、自分で入れてもらう） */
  private unknownToAi = new Map<string, { payee: string; categoryId: string | null }>();

  /** AI に内容とカテゴリを決めてもらい、分かったものは対応表に入れる。混み合いで決められなければ false */
  private async askAi(items: PayeeQuestion[]): Promise<boolean> {
    const { data: ai } = await this.db
      .from('ai_settings')
      .select('gemini_api_key, model')
      .eq('user_id', this.userId)
      .maybeSingle();
    const { data: settings } = await this.db
      .from('email_import_settings')
      .select('summary_rules')
      .eq('user_id', this.userId)
      .maybeSingle();
    if (!ai?.gemini_api_key) {
      // AI を使えないときは、分からないものとして自分で入れてもらう
      for (const i of items) this.unknownToAi.set(i.raw, { payee: i.raw, categoryId: null });
      return true;
    }
    const system = buildPayeePrompt(settings?.summary_rules, this.categories, [...this.rules.values()]);
    const question = JSON.stringify(items);
    const candidates = [...new Set([ai.model ?? FALLBACK_MODEL, LIGHT_FALLBACK_MODEL, FALLBACK_MODEL])];
    let out;
    for (const model of candidates) {
      try {
        out = await generateWithRetry(ai.gemini_api_key, model, system, [{ role: 'user', text: question }], true);
        await this.db.from('ai_usage').insert({
          user_id: this.userId,
          model,
          prompt_tokens: out.usageMetadata?.promptTokenCount ?? 0,
          output_tokens: out.usageMetadata?.candidatesTokenCount ?? 0,
        });
        break;
      } catch (e) {
        if (!(e instanceof GeminiError)) throw e;
        if (e.status === 429 || isTemporary(e.status) || e.status === 404) continue;
        // キーが使えないなど: 分からないものとして自分で入れてもらう
        for (const i of items) this.unknownToAi.set(i.raw, { payee: i.raw, categoryId: null });
        return true;
      }
    }
    if (!out) return false;
    const text = (out.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
    for (const answer of readPayeeAnswers(text, items, this.categories)) {
      if (answer.known) {
        const rule: PayeeRule = {
          raw_payee: answer.raw,
          kind: items.find((i) => i.raw === answer.raw)!.kind,
          payee: answer.payee,
          category_id: answer.categoryId,
        };
        this.rules.set(answer.raw, rule);
        await this.db
          .from('payee_rules')
          .upsert({ user_id: this.userId, ...rule, learned_from: 'ai', updated_at: new Date().toISOString() });
      } else {
        this.unknownToAi.set(answer.raw, { payee: answer.payee, categoryId: answer.categoryId });
      }
    }
    return true;
  }

  /** 利用先から内容・カテゴリを決める（対応表 → AI の結果）。分からなければ needsPayee */
  private resolve(raw: string | null): { payee: string | null; categoryId: string | null; needsPayee: boolean } {
    if (!raw) return { payee: null, categoryId: null, needsPayee: false };
    const rule = this.rules.get(raw);
    if (rule) return { payee: rule.payee ?? raw, categoryId: rule.category_id, needsPayee: false };
    const unknown = this.unknownToAi.get(raw);
    return { payee: unknown?.payee ?? raw, categoryId: unknown?.categoryId ?? null, needsPayee: true };
  }

  private async setStatus(id: string, status: string, extra: Record<string, unknown> = {}) {
    await this.db
      .from('email_imports')
      .update({ status, notified: SILENT.has(status), ...extra })
      .eq('id', id)
      .eq('user_id', this.userId);
  }

  /**
   * 定期支払いの記録と同じ支払いのメールなら、記録は増やさず、定期支払いの記録の金額をメールの金額に直して確認済みにする
   * （2026-12-03 ユーザーの指定: 定期支払いの記録とメールの記録が二重になっていた。先に入った定期支払いの記録を残す。
   * 金額はメールの金額。メールは「記録の確認」の「重複」に残し、あとから確かめて記録し直せるようにする）。
   * 前後 RECURRING_MATCH_DAYS 日の、同じ向きの定期支払いの記録のうち、名前（ルールの名前・覚えた利用先）が
   * メールの利用先・内容と同じものを指すもの。名前で決まらなければ AI に聞き、同じと分かった利用先はルールに覚える。
   * 同じ種類のメールがもう結び付いている記録は除く（同じ月に同じサービスを2回払ったとき）。見つけた記録の id を返す
   */
  private async recurringDuplicate(row: ImportRow, direction: 'expense' | 'income', titles: (string | null)[]) {
    if (!row.date || !row.amount || titles.every((t) => !t)) return null;
    const { data } = await this.db
      .from('transactions')
      .select('id, date, amount, recurring_rule_id, recurring_rules(name, match_names)')
      .eq('user_id', this.userId)
      .not('recurring_rule_id', 'is', null)
      .in('type', sameDirectionTypes(direction))
      .gte('date', addDays(row.date, -RECURRING_MATCH_DAYS))
      .lte('date', addDays(row.date, RECURRING_MATCH_DAYS));
    type Candidate = {
      id: string;
      date: string;
      amount: number;
      recurring_rule_id: string;
      recurring_rules: { name: string; match_names: string[] } | null;
    };
    const candidates: Candidate[] = [];
    for (const c of (data ?? []) as unknown as Candidate[]) {
      if (!c.recurring_rules) continue;
      const { count } = await this.db
        .from('email_imports')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', this.userId)
        .eq('kind', row.kind!)
        .neq('id', row.id)
        .or(`duplicate_of.eq.${c.id},transaction_id.eq.${c.id}`);
      if (!count) candidates.push(c);
    }
    if (candidates.length === 0) return null;
    const byName = candidates.filter((c) =>
      titlesMatch([c.recurring_rules!.name, ...c.recurring_rules!.match_names], titles),
    );
    let found = closest(byName, row.date);
    if (!found) {
      const asked = await this.askSameTitle(row, titles, candidates);
      if (asked === 'busy') {
        // AI を使えないときは、同じ金額の記録だけを同じとみなす
        found = closest(
          candidates.filter((c) => c.amount === row.amount),
          row.date,
        );
      } else if (asked) {
        found = asked;
        // 次からは名前で見分けられるよう、メールの利用先・内容をルールに覚える
        const names = [...new Set([...asked.recurring_rules!.match_names, ...titles.flatMap((t) => (t ? [t] : []))])];
        await this.db
          .from('recurring_rules')
          .update({ match_names: names })
          .eq('id', asked.recurring_rule_id)
          .eq('user_id', this.userId);
      }
    }
    if (!found) return null;
    await this.db
      .from('transactions')
      .update({ amount: row.amount, is_confirmed: true })
      .eq('id', found.id)
      .eq('user_id', this.userId);
    await this.setStatus(row.id, 'duplicate', { duplicate_of: found.id });
    return found.id;
  }

  /** 名前で決まらなかったとき、AI に同じ支払いか聞く。AI を使えなければ busy */
  private async askSameTitle<T extends { date: string; amount: number; recurring_rules: { name: string } | null }>(
    row: ImportRow,
    titles: (string | null)[],
    candidates: T[],
  ): Promise<T | null | 'busy'> {
    const { data: ai } = await this.db
      .from('ai_settings')
      .select('gemini_api_key, model')
      .eq('user_id', this.userId)
      .maybeSingle();
    if (!ai?.gemini_api_key) return 'busy';
    const list: SameTitleCandidate[] = candidates.map((c, index) => ({
      index,
      name: c.recurring_rules!.name,
      date: c.date,
      amount: c.amount,
    }));
    const question = sameTitleQuestion({ date: row.date!, amount: row.amount!, titles }, list);
    for (const model of [...new Set([LIGHT_FALLBACK_MODEL, ai.model ?? FALLBACK_MODEL, FALLBACK_MODEL])]) {
      try {
        const out = await generateWithRetry(
          ai.gemini_api_key,
          model,
          sameTitlePrompt(),
          [{ role: 'user', text: question }],
          true,
        );
        await this.db.from('ai_usage').insert({
          user_id: this.userId,
          model,
          prompt_tokens: out.usageMetadata?.promptTokenCount ?? 0,
          output_tokens: out.usageMetadata?.candidatesTokenCount ?? 0,
        });
        const text = (out.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
        const index = readSameTitleAnswer(text, list);
        return index === null ? null : candidates[index];
      } catch (e) {
        if (!(e instanceof GeminiError)) throw e;
        if (e.status === 429 || isTemporary(e.status) || e.status === 404) continue;
        return 'busy';
      }
    }
    return 'busy';
  }

  /**
   * 店名のないメール（カードの速報・銀行の「デビットカード」）で先に入れた記録に、あとのメールで店名が分かったとき、
   * それが定期支払いの記録と同じ支払いなら、先に入れたメールの記録を消して、両方のメールを重複にする（定期支払いの記録を残す）
   */
  private async absorbIntoRecurring(row: ImportRow, earlier: ImportRow, direction: 'expense' | 'income') {
    const recurring = await this.recurringDuplicate(row, direction, [row.raw_payee, this.resolve(row.raw_payee).payee]);
    if (!recurring || !earlier.transaction_id) return false;
    await this.db.from('transactions').delete().eq('id', earlier.transaction_id).eq('user_id', this.userId);
    await this.setStatus(earlier.id, 'duplicate', { duplicate_of: recurring, transaction_id: null });
    return true;
  }

  /** 電子マネーへの入金のメールか（出金元はその種類の口座） */
  private isTopUp(row: ImportRow): boolean {
    if (!row.kind || (row.kind !== 'debit_mail' && row.kind !== 'bank_out')) return false;
    const account = this.accounts.get(SOURCE_OF[row.kind]);
    return !!account && !!topUpTarget(row.raw_payee, this.accountList, account);
  }

  /**
   * 入金に当たる給料の予定: 同じ口座に入る、まだ確認していない収入の予定で、自動で入れた給料（auto_salary）か
   * 働き先（収入元）が付いているもの。日付が前後 SALARY_DAYS 日以内で、金額が同じもの → 日付が近いものの順に選ぶ
   */
  private async salaryPlan(account: string, row: ImportRow): Promise<string | null> {
    const { data } = await this.db
      .from('transactions')
      .select('id, date, amount, auto_salary, employer_id')
      .eq('user_id', this.userId)
      .eq('type', 'income')
      .eq('to_account_id', account)
      .eq('is_confirmed', false)
      .or('auto_salary.eq.true,employer_id.not.is.null')
      .gte('date', addDays(row.date!, -SALARY_DAYS))
      .lte('date', addDays(row.date!, SALARY_DAYS));
    const gap = (d: string) => Math.abs(new Date(d).getTime() - new Date(row.date!).getTime());
    const best = [...(data ?? [])].sort(
      (a, b) => Number(b.amount === row.amount) - Number(a.amount === row.amount) || gap(a.date) - gap(b.date),
    )[0];
    return (best?.id as string | undefined) ?? null;
  }

  /**
   * メール以外で入った記録との重複: 手入力の記録は同じ口座・同じ金額・前後1日。写真から入った記録は、口座を推定で決めている
   * （現金・サンプル電子マネーなど）ので、口座が違っても同じ金額・前後1日なら重複とみなす（2026-10-28 改善要望: 写真で先に
   * 記録した支払いが、あとから届いたカードのメールで二重に入っていた）
   */
  private async manualDuplicate(side: 'from_account_id' | 'to_account_id', account: string, row: ImportRow) {
    const { data } = await this.db
      .from('transactions')
      .select('id, type, auto_source, from_account_id, to_account_id')
      .eq('user_id', this.userId)
      .eq('amount', row.amount!)
      .gte('date', addDays(row.date!, -DUPLICATE_DAYS))
      .lte('date', addDays(row.date!, DUPLICATE_DAYS))
      .limit(20);
    const matches = (t: { auto_source: string | null; from_account_id: string | null; to_account_id: string | null }) =>
      (t.auto_source === null && t[side] === account) || (t.auto_source === 'photo' && side === 'from_account_id');
    const found =
      (data ?? []).find(matches) ?? (side === 'from_account_id' ? await this.splitDuplicate(account, row) : undefined);
    return found as { id: string; type: string; auto_source: string | null } | undefined;
  }

  /**
   * 内訳の一部を立て替えに分けた支払い（split_from_id。2026-11-06）は、メールでは支払いと立て替えを合わせた額で来るので、
   * 合わせた額が同じなら、元の支払いを重複の相手にする（口座の見方は manualDuplicate と同じ。写真の記録は口座を見ない）
   */
  private async splitDuplicate(account: string, row: ImportRow) {
    const { data: advances } = await this.db
      .from('transactions')
      .select('split_from_id, amount')
      .eq('user_id', this.userId)
      .not('split_from_id', 'is', null)
      .gte('date', addDays(row.date!, -DUPLICATE_DAYS))
      .lte('date', addDays(row.date!, DUPLICATE_DAYS))
      .limit(50);
    const split = new Map<string, number>();
    for (const a of advances ?? []) split.set(a.split_from_id!, (split.get(a.split_from_id!) ?? 0) + a.amount);
    if (split.size === 0) return undefined;
    const { data: parents } = await this.db
      .from('transactions')
      .select('id, type, auto_source, amount, from_account_id')
      .eq('user_id', this.userId)
      .in('id', [...split.keys()]);
    return (parents ?? []).find(
      (p) =>
        ((p.auto_source === null && p.from_account_id === account) || p.auto_source === 'photo') &&
        p.amount + split.get(p.id)! === row.amount,
    );
  }

  /**
   * 写真から入った支払いに、あとから届いたカード・銀行のメールをまとめる（2026-11-02 ユーザーの指定: 口座・金額・日付は
   * メール、店名・カテゴリ・内訳は写真）。写真の記録の口座・日付をメールのものに直し、メールの行は merged にする。
   * ほかのメール（デビットカード と 連携サービス、サンプルカードの速報と詳細）ですでにまとめた記録なら、直さずに merged にするだけ
   */
  private async mergeIntoPhoto(transactionId: string, account: string, row: ImportRow) {
    const { count } = await this.db
      .from('email_imports')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', this.userId)
      .eq('status', 'merged')
      .eq('transaction_id', transactionId);
    if (!count) {
      await this.db
        .from('transactions')
        // 利用先（raw_payee）は入れない（連携サービス の「サンプルデビット」などを対応表に覚えないため）
        .update({ from_account_id: account, date: row.date, is_confirmed: row.date! <= tokyoToday() })
        .eq('id', transactionId)
        .eq('user_id', this.userId);
      // 内訳から分けた立て替えも、同じ口座・日付にそろえる
      await this.db
        .from('transactions')
        .update({ from_account_id: account, date: row.date, is_confirmed: row.date! <= tokyoToday() })
        .eq('split_from_id', transactionId)
        .eq('user_id', this.userId);
    }
    await this.setStatus(row.id, 'merged', { transaction_id: transactionId });
  }

  /** ほかのメールで記録済みの同じ利用（kinds のメールで、まだほかの行と結び付いていない記録） */
  /**
   * 同じ利用のもう一方のメール（デビットカードと連携サービス、カードの速報と詳細）で入れた記録を探す。
   * free = まだこの種類のメールがまとまっていない記録、taken = この種類のメールがもうまとまっている記録
   * （同じお知らせが2通届いたときの2通目）。写真など、ほかの種類がまとまっていても free とみなす
   * （2026-11-24: レシートの写真をまとめた記録に銀行のメールがまとまらず、同じ支払いがもう1件入っていた）
   */
  private async sameUse(kinds: EmailKind[], row: ImportRow, days: number, filter?: (r: ImportRow) => boolean) {
    const { data } = await this.db
      .from('email_imports')
      .select('id, message_id, item_index, kind, date, amount, raw_payee, status, transaction_id')
      .eq('user_id', this.userId)
      .in('kind', kinds)
      .eq('status', 'recorded')
      .eq('amount', row.amount!)
      .gte('date', addDays(row.date!, -days))
      .lte('date', addDays(row.date!, days))
      .not('transaction_id', 'is', null);
    let taken: ImportRow | undefined;
    for (const candidate of ((data ?? []) as ImportRow[]).filter((r) => !filter || filter(r))) {
      const { count } = await this.db
        .from('email_imports')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', this.userId)
        .eq('status', 'merged')
        .eq('kind', row.kind!)
        .eq('transaction_id', candidate.transaction_id!);
      if (!count) return { free: candidate, taken: undefined };
      taken ??= candidate;
    }
    return { free: undefined, taken };
  }

  private async insert(row: ImportRow, values: Record<string, unknown>) {
    const { data, error } = await this.db
      .from('transactions')
      .insert({
        user_id: this.userId,
        date: row.date,
        amount: row.amount,
        auto_source: 'email',
        auto_reviewed: false,
        is_confirmed: row.date! <= tokyoToday(),
        ...values,
      })
      .select('id')
      .single();
    if (error) throw error;
    await this.setStatus(row.id, 'recorded', { transaction_id: data.id });
  }

  /** 写真から入った・写真をまとめた記録か */
  private async hasPhoto(transactionId: string) {
    const { count } = await this.db
      .from('email_imports')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', this.userId)
      .eq('kind', 'photo')
      .eq('transaction_id', transactionId);
    const { data } = await this.db.from('transactions').select('auto_source').eq('id', transactionId).maybeSingle();
    return !!count || data?.auto_source === 'photo';
  }

  private async fill(transactionId: string, raw: string | null) {
    const r = this.resolve(raw);
    await this.db
      .from('transactions')
      .update({ payee: r.payee, category_id: r.categoryId, raw_payee: raw, needs_payee: r.needsPayee })
      .eq('id', transactionId)
      .eq('user_id', this.userId);
  }

  private async handle(row: ImportRow, force: boolean) {
    if (!row.kind || !row.date || !row.amount) return;
    const account = this.accounts.get(SOURCE_OF[row.kind]);
    if (!account || !this.enabled.get(SOURCE_OF[row.kind])) {
      await this.setStatus(row.id, 'ignored');
      return;
    }
    /** 重複なら記録しない。payment（支払いのメール）なら、写真から入った支払いには重複にせずまとめる */
    const duplicate = async (side: 'from_account_id' | 'to_account_id', payment = false) => {
      if (force) return false;
      const found = await this.manualDuplicate(side, account, row);
      if (!found) return false;
      if (payment && found.auto_source === 'photo' && found.type === 'expense') {
        await this.mergeIntoPhoto(found.id, account, row);
      } else {
        await this.setStatus(row.id, 'duplicate', { duplicate_of: found.id });
      }
      return true;
    };
    /** 電子マネーへの入金なら、出金元 → その電子マネーの振替にする（2026-10-28 改善要望）。入金でなければ false */
    const topUp = async () => {
      const target = topUpTarget(row.raw_payee, this.accountList, account);
      if (!target) return false;
      if (!(await duplicate('from_account_id'))) {
        await this.insert(row, {
          type: 'transfer',
          from_account_id: account,
          to_account_id: target,
          payee: 'チャージ',
          raw_payee: row.raw_payee,
        });
      }
      return true;
    };
    /** 定期支払いの記録と同じ支払いなら、記録は増やさない（recurringDuplicate） */
    const recurring = async (direction: 'expense' | 'income') =>
      !force && !!(await this.recurringDuplicate(row, direction, [row.raw_payee, this.resolve(row.raw_payee).payee]));
    const expense = (r: { payee: string | null; categoryId: string | null; needsPayee: boolean }) =>
      this.insert(row, {
        type: 'expense',
        from_account_id: account,
        payee: r.payee,
        category_id: r.categoryId,
        raw_payee: row.raw_payee,
        needs_payee: r.needsPayee,
      });

    switch (row.kind) {
      case 'debit_mail': {
        // 連携サービス の「サンプルデビット」で先に入れた記録があれば、そこに店名を入れる
        const { free: bankMail } = await this.sameUse(['bank_out'], row, MATCH_DAYS, (r) =>
          isDebitCardName(r.raw_payee),
        );
        if (bankMail) {
          // レシートの写真をまとめた記録なら、店名・カテゴリ・内訳は写真のまま（2026-11-02 ユーザーの指定）
          if (!force && (await this.absorbIntoRecurring(row, bankMail, 'expense'))) return;
          if (!(await this.hasPhoto(bankMail.transaction_id!)))
            await this.fill(bankMail.transaction_id!, row.raw_payee);
          await this.setStatus(row.id, 'merged', { transaction_id: bankMail.transaction_id });
          return;
        }
        if (await topUp()) return;
        if (await recurring('expense')) return;
        if (await duplicate('from_account_id', true)) return;
        await expense(this.resolve(row.raw_payee));
        return;
      }
      case 'bank_out': {
        if (isDebitCardName(row.raw_payee)) {
          const { free: debitMail, taken } = await this.sameUse(['debit_mail'], row, MATCH_DAYS);
          if (debitMail) {
            await this.setStatus(row.id, 'merged', { transaction_id: debitMail.transaction_id });
            return;
          }
          // 連携サービスから同じ出金のお知らせが2通届くことがある（2026-11-24）。2通目は記録せず重複に
          // （本当に同じ額の利用が2回あったときは、記録の確認の「重複」から記録できる）
          if (taken && !force) {
            await this.setStatus(row.id, 'duplicate', { duplicate_of: taken.transaction_id });
            return;
          }
          if (await duplicate('from_account_id', true)) return;
          // 銀行のメールには店名がない（デビットカードのメールが届いていない）ので、内容の入力に出して通知する
          await this.insert(row, {
            type: 'expense',
            from_account_id: account,
            payee: MAIL_DEBIT_NAME,
            raw_payee: row.raw_payee,
            needs_payee: true,
          });
          return;
        }
        // ATM の引き出しは、銀行 → 現金の振替
        if (isAtm(row.raw_payee) && this.atmCash) {
          if (await duplicate('from_account_id')) return;
          await this.insert(row, {
            type: 'transfer',
            from_account_id: account,
            to_account_id: this.atmCash,
            payee: 'ATM',
          });
          return;
        }
        if (await topUp()) return;
        if (await recurring('expense')) return;
        // 未確認の予定（定期支払い・クレカの引き落としなど）があれば、それを確認済みにする
        const { data: plans } = await this.db
          .from('transactions')
          .select('id')
          .eq('user_id', this.userId)
          .eq('from_account_id', account)
          .eq('amount', row.amount)
          .eq('is_confirmed', false)
          .gte('date', addDays(row.date, -MATCH_DAYS))
          .lte('date', addDays(row.date, MATCH_DAYS))
          .order('date')
          .limit(1);
        if (plans?.[0]) {
          await this.db
            .from('transactions')
            .update({ is_confirmed: true })
            .eq('id', plans[0].id)
            .eq('user_id', this.userId);
          await this.setStatus(row.id, 'confirmed_plan', { transaction_id: plans[0].id });
          return;
        }
        if (await duplicate('from_account_id', true)) return;
        await expense(this.resolve(row.raw_payee));
        return;
      }
      case 'bank_in': {
        // ATM の預け入れは、現金 → 銀行の振替
        if (isAtm(row.raw_payee) && this.atmCash) {
          if (await duplicate('to_account_id')) return;
          await this.insert(row, {
            type: 'transfer',
            from_account_id: this.atmCash,
            to_account_id: account,
            payee: 'ATM',
          });
          return;
        }
        // 給料の予定（自動で入れたもの・働き先を付けて手で入れたもの）があれば、実際の額・日付に直して確認済みにする
        const salary = await this.salaryPlan(account, row);
        if (salary) {
          await this.db
            .from('transactions')
            .update({ amount: row.amount, date: row.date, is_confirmed: true })
            .eq('id', salary)
            .eq('user_id', this.userId);
          await this.setStatus(row.id, 'confirmed_plan', { transaction_id: salary });
          return;
        }
        if (await recurring('income')) return;
        if (await duplicate('to_account_id')) return;
        const r = this.resolve(row.raw_payee);
        await this.insert(row, {
          type: 'income',
          to_account_id: account,
          payee: r.payee,
          category_id: r.categoryId,
          raw_payee: row.raw_payee,
          needs_payee: r.needsPayee,
        });
        return;
      }
      case 'card_quick': {
        if (await duplicate('from_account_id', true)) return;
        // 店名は後から届く詳細のメールで入れる
        await this.insert(row, { type: 'expense', from_account_id: account });
        return;
      }
      case 'card_detail': {
        const { free: quick, taken } = await this.sameUse(['card_quick'], row, 0);
        if (quick) {
          if (!force && (await this.absorbIntoRecurring(row, quick, 'expense'))) return;
          await this.fill(quick.transaction_id!, row.raw_payee);
          await this.setStatus(row.id, 'merged', { transaction_id: quick.transaction_id });
          return;
        }
        if (taken && !force) {
          await this.setStatus(row.id, 'duplicate', { duplicate_of: taken.transaction_id });
          return;
        }
        if (await recurring('expense')) return;
        if (await duplicate('from_account_id', true)) return;
        await expense(this.resolve(row.raw_payee));
        return;
      }
    }
  }
}
