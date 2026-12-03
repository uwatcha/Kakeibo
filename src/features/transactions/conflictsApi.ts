import { addDays } from '@/lib/date';
import { supabase } from '@/lib/supabase';
import type { Database, Json } from '@/types/database';

import type { ExistingRecord } from './conflicts';

type TransactionInsert = Database['public']['Tables']['transactions']['Insert'];
type ConflictRow = Database['public']['Tables']['record_conflicts']['Row'];

/** まとめて消した記録と、残した記録（記録の確認の「重複」に出す） */
export type RecordConflict = ConflictRow & {
  removed: Omit<TransactionInsert, 'user_id'>;
  kept: { id: string; date: string; payee: string | null; amount: number } | null;
};

const EXISTING_COLUMNS =
  'id, type, date, amount, payee, raw_payee, from_account_id, to_account_id, category_id, memo, auto_source, recurring_rule_id';

/** from〜to（前後に days 日広げる）の記録。重なりの見分けに使う */
export async function fetchRecordsAround(from: string, to: string, days: number): Promise<ExistingRecord[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select(EXISTING_COLUMNS)
    .gte('date', addDays(from, -days))
    .lte('date', addDays(to, days));
  if (error) throw error;
  return data;
}

/** 消した方の記録を残す */
export async function logConflict(
  source: 'recurring' | 'manual',
  keptId: string,
  removed: Omit<TransactionInsert, 'user_id'>,
): Promise<void> {
  const { error } = await supabase
    .from('record_conflicts')
    .insert({ source, kept_transaction_id: keptId, removed: removed as unknown as { [key: string]: Json } });
  if (error) throw error;
}

/** まだ確かめていない、消した記録（新しい順） */
export async function fetchOpenConflicts(): Promise<RecordConflict[]> {
  const { data, error } = await supabase
    .from('record_conflicts')
    .select('*, kept:transactions(id, date, payee, amount)')
    .eq('reviewed', false)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data as unknown as RecordConflict[];
}

/** 確かめた（消したままでよい） */
export async function reviewConflict(id: string): Promise<void> {
  const { error } = await supabase.from('record_conflicts').update({ reviewed: true }).eq('id', id);
  if (error) throw error;
}

/** 消した記録を記録し直す（重複ではなかったとき） */
export async function restoreConflict(conflict: RecordConflict): Promise<void> {
  const { error } = await supabase.from('transactions').insert(conflict.removed);
  if (error) throw error;
  await reviewConflict(conflict.id);
}
