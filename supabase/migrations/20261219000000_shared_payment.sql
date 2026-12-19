-- 支払いに含まれる立て替え（2026-12-19 ユーザーの指定）。
-- 前は内訳の行を立て替えにすると、支払いの金額を「合計 − 立て替え」にし、立て替えを同じ口座から出る別の記録にしていた。
-- それだと、その時いくら払ったか（カード・口座から出た額）が記録から分からず、立て替えにした品目のカテゴリも消えた。
-- これからは:
--   - 支払いの金額は払った額のまま。相手の分は、記録全体で相手と金額を決め、口座のない立て替えの記録（split_from_id で
--     元の支払いを指す。to = 相手）にする。お金は支払いの記録で口座から出ているので、立て替えの記録は相手の貸しを増やすだけ
--   - 内訳の品目は、カテゴリを持ったまま「立て替えに含める」印（shared）を付けられる。集計のカテゴリ別は、相手の分を
--     印の付いた品目の金額の割合で引く（印がなければ品目全体から）
--   - transactions.shared_amount = その支払いに含まれる立て替えの合計（立て替えの記録から、トリガーで入れる）。
--     支出として数えるのは amount − shared_amount
alter table transaction_items add column shared boolean not null default false;
alter table transactions add column shared_amount bigint not null default 0;

-- 支払いから分けた立て替えは、口座を持たない（お金は元の支払いで出ている）
alter table transactions drop constraint transactions_check1;
alter table transactions add constraint transactions_check1 check (
  case type
    when 'expense'::txn_type then to_account_id is null and (from_account_id is not null or not is_confirmed)
    when 'income'::txn_type then from_account_id is null and (to_account_id is not null or not is_confirmed)
    when 'adjustment'::txn_type then (from_account_id is null) <> (to_account_id is null)
    else (from_account_id is not null or not is_confirmed or split_from_id is not null)
      and (to_account_id is not null or not is_confirmed)
  end
);

-- 今ある分を移す: 元の支払いに立て替えの額を足し（払った額に戻す）、内訳があれば立て替えの分を印付きの品目にする
-- （前の立て替えの行にはカテゴリがなかったので、カテゴリなし。調整の行の額は変わらない）。立て替えの記録は口座を外す
insert into transaction_items (user_id, transaction_id, category_id, name, amount, is_adjustment, sort_order, shared)
select s.user_id, s.split_from_id, null, s.memo, s.amount, false,
       coalesce((select max(i.sort_order) from transaction_items i where i.transaction_id = s.split_from_id), 0) + 1,
       true
from transactions s
where s.split_from_id is not null
  and exists (select 1 from transaction_items i where i.transaction_id = s.split_from_id);
-- 調整の行は最後に置く
update transaction_items i set sort_order = 1000
where i.is_adjustment and i.transaction_id in (select split_from_id from transactions where split_from_id is not null);

update transactions p
set amount = p.amount + s.total
from (select split_from_id, sum(amount) as total from transactions where split_from_id is not null group by split_from_id) s
where p.id = s.split_from_id;

update transactions set from_account_id = null where split_from_id is not null;
-- 支払いから分けた立て替えは、口座を持たない（お金は元の支払いで出ている）
alter table transactions add constraint transactions_split_no_from
  check (split_from_id is null or from_account_id is null);

-- shared_amount を立て替えの記録から入れ直す
create function refresh_shared_amount() returns trigger
language plpgsql security invoker set search_path = public as $$
begin
  if tg_op in ('UPDATE', 'DELETE') and old.split_from_id is not null then
    update transactions p
    set shared_amount = coalesce((select sum(c.amount) from transactions c where c.split_from_id = p.id), 0)
    where p.id = old.split_from_id;
  end if;
  if tg_op in ('INSERT', 'UPDATE') and new.split_from_id is not null
     and (tg_op = 'INSERT' or new.split_from_id is distinct from old.split_from_id or new.amount <> old.amount) then
    update transactions p
    set shared_amount = coalesce((select sum(c.amount) from transactions c where c.split_from_id = p.id), 0)
    where p.id = new.split_from_id;
  end if;
  return null;
end;
$$;

create trigger transactions_shared_amount
after insert or update of amount, split_from_id or delete on transactions
for each row execute function refresh_shared_amount();

update transactions p
set shared_amount = s.total
from (select split_from_id, sum(amount) as total from transactions where split_from_id is not null group by split_from_id) s
where p.id = s.split_from_id;
