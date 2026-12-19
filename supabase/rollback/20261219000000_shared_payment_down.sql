-- 20261219000000_shared_payment.sql を元に戻す（使うときだけ手で流す。migrations には入れない）。
-- 支払いに含まれる立て替え（口座のない立て替えの記録）を、前の形（元の支払いの口座から出る立て替え・支払いは自分の分）に戻す。
-- 戻したあとは、アプリも前の版（このマイグレーションより前のコミット）を配信し直すこと
begin;

-- 立て替えの記録に元の支払いの口座を戻す
update transactions s
set from_account_id = p.from_account_id
from transactions p
where s.split_from_id = p.id;

-- 元の支払いの金額を自分の分（払った額 − 立て替え）に戻す
update transactions p
set amount = p.amount - s.total
from (select split_from_id, sum(amount) as total from transactions where split_from_id is not null group by split_from_id) s
where p.id = s.split_from_id;

-- 前の形では、立て替えの分は内訳に入っていなかったので、立て替えの印の付いた品目を消す
-- （前の形にない、印の付いた品目を新しく作っていた場合は、その品目も消える）
delete from transaction_items i
where i.shared and i.transaction_id in (select split_from_id from transactions where split_from_id is not null);

drop trigger transactions_shared_amount on transactions;
drop function refresh_shared_amount();

alter table transactions drop constraint transactions_split_no_from;
alter table transactions drop constraint transactions_check1;
alter table transactions add constraint transactions_check1 check (
  case type
    when 'expense'::txn_type then to_account_id is null and (from_account_id is not null or not is_confirmed)
    when 'income'::txn_type then from_account_id is null and (to_account_id is not null or not is_confirmed)
    when 'adjustment'::txn_type then (from_account_id is null) <> (to_account_id is null)
    else (from_account_id is not null or not is_confirmed) and (to_account_id is not null or not is_confirmed)
  end
);

alter table transactions drop column shared_amount;
alter table transaction_items drop column shared;

delete from supabase_migrations.schema_migrations where version = '20261219000000';

commit;
