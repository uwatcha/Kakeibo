-- 定期支払いとメールの記録の重複を見分けるため、同じ支払いと分かったメールの利用先・内容を覚えておく（2026-12-03）
alter table recurring_rules add column match_names text[] not null default '{}';
