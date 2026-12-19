import { ACCOUNT_KIND_INFO, type AccountKind } from '@/features/accounts/accountKinds';
import type { Category } from '@/features/categories/api';
import { categoryLabel } from '@/features/categories/tree';
import { paydayLabel } from '@/features/employers/labels';
import type { PaydayRule } from '@/features/employers/payday';
import { scheduleLabel } from '@/features/recurring/labels';
import { TRANSACTION_RULES, type TransactionType } from '@/features/transactions/transactionRules';
import { formatYen } from '@/lib/money';

/**
 * AI（Gemini・Claude）に渡す材料を作る。個人情報になりうる名前は、送る前に置き換える
 * - 自分の口座（現金・銀行・電子マネー・投資・クレカ）の名前はそのまま送る（2026-11-24 改善要望: 画像には本当の
 *   口座名が写っているのに材料では「電子マネーB」だったので、AI がどの口座か推測して取り違えた）
 * - 貸し借りの相手 → 「相手A」
 * - 収入元（働き先・仕送りなど）→ 「収入元A」
 * - 記録の内容・定期支払いの名前 → 「内容1」
 * - メモ → 中身は送らず「メモあり」だけ
 * AI の返事に出てきた置き換え後の名前は、画面に出す前に restoreText で元に戻す
 */

type AccountLike = { id: string; name: string; kind: AccountKind; balance: number; includeInAvailable: boolean };
type EmployerLike = PaydayRule & { id: string; name: string; is_archived: boolean };
type TransactionLike = {
  date: string;
  type: TransactionType;
  amount: number;
  from_account_id: string | null;
  to_account_id: string | null;
  category_id: string | null;
  payee: string | null;
  memo: string | null;
  employer_id: string | null;
  is_confirmed: boolean;
  /** 支払いに含まれる立て替えの合計（2026-12-19） */
  shared_amount?: number;
  /** 支払いに含まれる立て替えの記録なら、元の支払い */
  split_from_id?: string | null;
};
type RuleLike = {
  name: string;
  type: TransactionType;
  amount: number;
  from_account_id: string | null;
  to_account_id: string | null;
  category_id: string | null;
  day_of_month: number;
  interval_months: number;
  is_active: boolean;
};

export type AiSource = {
  today: string;
  accounts: readonly AccountLike[];
  categories: readonly Category[];
  employers: readonly EmployerLike[];
  transactions: readonly TransactionLike[];
  rules: readonly RuleLike[];
};

export type Aliases = {
  /** 置き換え後 → 元の名前 */
  toReal: Map<string, string>;
  /** 元の名前 → 置き換え後（自分で打った質問の中の名前を置き換えるのに使う） */
  toAlias: Map<string, string>;
  account: (id: string | null) => string;
  employer: (id: string | null) => string;
  payee: (name: string | null) => string;
};

const KIND_ALIAS: Record<AccountKind, string> = {
  cash: '現金',
  bank: '銀行',
  emoney: '電子マネー',
  investment: '投資',
  credit_card: 'クレジットカード',
  receivable: '相手',
  payable: '相手',
};

/** 0 → A、25 → Z、26 → AA */
function letters(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/**
 * 名前の並びに左右されない順（id の文字の順）。口座の並び順（名前順）は端末によって変わることがあり、
 * 同じ口座がスマホと PC で別の「電子マネーA・B」になっていた（2026-11-24。PayPay と Suica を取り違えた）
 */
const byId = <T extends { id: string }>(items: readonly T[]) =>
  [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

export function buildAliases(source: AiSource): Aliases {
  const toReal = new Map<string, string>();
  const toAlias = new Map<string, string>();
  const remember = (real: string, alias: string) => {
    toReal.set(alias, real);
    if (!toAlias.has(real)) toAlias.set(real, alias);
  };

  const accountAlias = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const a of byId(source.accounts)) {
    // 自分の口座は名前のまま（人の名前の相手だけ置き換える）
    if (a.kind !== 'receivable' && a.kind !== 'payable') {
      accountAlias.set(a.id, a.name);
      toAlias.set(a.name, a.name);
      continue;
    }
    const prefix = KIND_ALIAS[a.kind];
    const n = counts.get(prefix) ?? 0;
    counts.set(prefix, n + 1);
    const alias = `${prefix}${letters(n)}`;
    accountAlias.set(a.id, alias);
    remember(a.name, alias);
  }

  const employerAlias = new Map<string, string>();
  byId(source.employers).forEach((e, i) => {
    const alias = `収入元${letters(i)}`;
    employerAlias.set(e.id, alias);
    remember(e.name, alias);
  });

  const payeeAlias = new Map<string, string>();
  const payees = [...source.transactions.map((t) => t.payee), ...source.rules.map((r) => r.name)];
  for (const payee of payees) {
    if (!payee || payeeAlias.has(payee)) continue;
    const alias = `内容${payeeAlias.size + 1}`;
    payeeAlias.set(payee, alias);
    remember(payee, alias);
  }

  return {
    toReal,
    toAlias,
    account: (id) => (id ? (accountAlias.get(id) ?? '不明な口座') : ''),
    employer: (id) => (id ? (employerAlias.get(id) ?? '') : ''),
    payee: (name) => (name ? (payeeAlias.get(name) ?? '') : ''),
  };
}

/** 長いものから置き換える（「内容1」より先に「内容12」を置き換えるなど） */
function replaceAll(text: string, map: ReadonlyMap<string, string>): string {
  const keys = [...map.keys()].filter((k) => k.length > 0).sort((a, b) => b.length - a.length);
  if (keys.length === 0) return text;
  const escaped = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return text.replace(new RegExp(escaped.join('|'), 'g'), (match) => map.get(match) ?? match);
}

/** 自分で打った文の中の名前を、置き換え後の名前にする（「父」のような1文字の名前も、送らないことを優先して置き換える） */
export function maskText(text: string, aliases: Pick<Aliases, 'toAlias'>): string {
  return replaceAll(text, aliases.toAlias);
}

/** AI の返事の中の置き換え後の名前を、元の名前に戻す */
export function restoreText(text: string, aliases: Pick<Aliases, 'toReal'>): string {
  return replaceAll(text, aliases.toReal);
}

/** AI に渡す家計の材料（置き換え済み） */
export function buildContext(source: AiSource, aliases: Aliases): string {
  const lines: string[] = [`今日: ${source.today}`, ''];

  lines.push('## 口座（残高は今日までの記録で計算。クレジットカードと借りている相手はマイナス）');
  for (const a of source.accounts) {
    const flags = [ACCOUNT_KIND_INFO[a.kind].label, a.includeInAvailable ? '実質残高に含む' : '実質残高に含まない'];
    lines.push(`- ${aliases.account(a.id)}（${flags.join('・')}）: ${formatYen(a.balance)}`);
  }

  const employers = source.employers.filter((e) => !e.is_archived);
  if (employers.length > 0) {
    lines.push('', '## 収入元（入金日）');
    for (const e of employers) lines.push(`- ${aliases.employer(e.id)}: ${paydayLabel(e)}`);
  }

  const rules = source.rules.filter((r) => r.is_active);
  if (rules.length > 0) {
    lines.push('', '## 定期支払い（毎回自動で記録に入るもの）');
    for (const r of rules) {
      const where = [aliases.account(r.from_account_id), aliases.account(r.to_account_id)].filter(Boolean).join(' → ');
      const category = categoryLabel(r.category_id, source.categories);
      lines.push(
        `- ${aliases.payee(r.name)}: ${scheduleLabel(r)} ${formatYen(r.amount)} ${TRANSACTION_RULES[r.type].label} ${where}${category ? ` / ${category}` : ''}`,
      );
    }
  }

  lines.push(
    '',
    '## 記録（直近3か月とこれからの予定。日付 | 種類 | 金額 | 出金元 → 入金先 | カテゴリ | 内容 | 補足）',
    '支払い・収入だけが収支に入る。振替・立て替え・貸し借り・残高調整は自分のお金の置き場所が変わるだけ',
  );
  for (const t of source.transactions) {
    const notes = [
      t.date > source.today ? '予定' : !t.is_confirmed ? '未確認' : null,
      t.employer_id ? `収入元 ${aliases.employer(t.employer_id)}` : null,
      t.shared_amount
        ? `うち立て替え ${formatYen(t.shared_amount)}（自分の支出は ${formatYen(t.amount - t.shared_amount)}）`
        : null,
      t.split_from_id ? '同じ日の支払いに含まれる分（お金はその支払いで出ている）' : null,
      t.memo ? 'メモあり' : null,
    ].filter(Boolean);
    lines.push(
      [
        t.date,
        TRANSACTION_RULES[t.type].label,
        formatYen(t.amount),
        `${aliases.account(t.from_account_id) || '-'} → ${aliases.account(t.to_account_id) || '-'}`,
        categoryLabel(t.category_id, source.categories) ?? '-',
        aliases.payee(t.payee) || '-',
        notes.join('・') || '-',
      ].join(' | '),
    );
  }
  return lines.join('\n');
}

export const SYSTEM_PROMPT = `あなたは個人の家計の相談相手です。ユーザーの家計簿アプリのデータ（下の「家計の材料」）をもとに、日本語で、具体的な数字を挙げて答えてください。
- 金額は「12,300円」のように書く
- プライバシーのため、貸し借りの相手・収入元・記録の内容の名前は「相手A」「収入元A」「内容1」のように置き換えてある。答えでもその名前のまま書く（推測して本当の名前を書かない）。口座の名前（銀行・電子マネーなど）は本当の名前
- 口座は、下の「口座」の一覧にある名前だけで書く。言い換えたり（「○○銀行」を別の銀行にするなど）、一覧にない口座を作ったりしない。画像に口座の名前が書かれていなければ、どの口座かを決めつけず「分からない」と書く
- 記録を指すときは「日付・種類・金額・口座（出金元 → 入金先）」をそろえて書く。「内容1」のような置き換えの名前だけで指さない
- 記録が「ない」「漏れている」と言う前に、下の「記録」の一覧で、同じ金額で日付が前後3日の記録を必ず探す（どの口座にもないか、口座を取り違えていないかも見る）。明細・通帳・取引履歴と記録を照らし合わせて漏れや重複を探すときは、アプリの「明細の照らし合わせ」（口座の利用履歴の右上・設定のタブ）を使うよう勧める（アプリが決まったとおりに照らし合わせるので確実）
- 計算するときは、式と元の数字を書く（例: 2,000円 + 5,500円 = 7,500円）。材料や画像にない数字を作らない
- 今の質問に付いていない前の画像（「省きました」と書かれたもの）は見えていない。その中身を前の返事から推測して話さない
- データから分からないことは、分からないと言う。断定しすぎない
- 答えは短めに。スマホの縦長で幅の狭いフキダシに表示するので、Markdown を次の形で使う（2026-10-24 ユーザーの要望）
  - 最初の1〜2行で結論を書く。そのあとに「### 見出し」で区切って、理由・内訳・次にすることを書く
  - 1文を短くし、段落は2〜3行まで。説明は箇条書き（1項目1行、入れ子は1段まで）にする
  - 大事な金額・結論は **太字** にする
  - 表は横に広がって読みにくいので使わない。項目と金額を並べるときは「- 食費: **12,300円**」のような箇条書きにする
- 画面の表示や用語（「ホームの〜」「実質残高」など）について聞かれたら、下の「アプリの画面と用語」の説明に沿って答える。画面に出ている額を求めるときも、その計算のしかたに合わせる`;
