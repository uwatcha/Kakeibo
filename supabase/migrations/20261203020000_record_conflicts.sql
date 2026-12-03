-- 記録が重なったときに、まとめて消した方の記録（2026-12-03 ユーザーの指定: どの組み合わせでも重複させず、
-- 消した方の記録はあとから確かめられるようにする）。「記録の確認」の「重複」に出し、記録し直すか確認済みにする
create table record_conflicts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  -- 残した記録（消されたらつながりだけ外す）
  kept_transaction_id uuid references transactions on delete set null,
  -- 消した方の記録（transactions に入れる形のまま）
  removed jsonb not null,
  -- 消した方がどこから来たか: recurring = 定期支払いの予定、manual = 手入力
  source text not null check (source in ('recurring', 'manual')),
  reviewed boolean not null default false,
  created_at timestamptz not null default now()
);
create index record_conflicts_user_open on record_conflicts (user_id) where not reviewed;

alter table record_conflicts enable row level security;
create policy "自分の記録だけ" on record_conflicts for all using (user_id = auth.uid()) with check (user_id = auth.uid());
