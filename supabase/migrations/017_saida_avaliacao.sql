-- 017 · Saída de clientes: avaliação e motivo da não continuidade
-- Guarda no subscritor a data de saída, o motivo, a avaliação (1 a 5) e um comentário,
-- e o modelo da mensagem (SMS) a pedir a avaliação. Seguro correr mais do que uma vez.

alter table public.subscribers add column if not exists churn_at date;
alter table public.subscribers add column if not exists churn_reason text;
alter table public.subscribers add column if not exists churn_rating smallint check (churn_rating between 1 and 5);
alter table public.subscribers add column if not exists churn_notes text;
alter table public.subscribers add column if not exists feedback_requested_at date;

insert into public.app_settings (key, value) values
  ('feedback_template', 'Olá {owner}. A subscrição {id} terminou a {data}. De 1 a 5, como avalia o serviço? E porque decidiu não continuar? Obrigado!')
on conflict (key) do nothing;

-- A vista tem de ser recriada para incluir as colunas novas
drop view if exists public.subscribers_status;
create view public.subscribers_status
with (security_invoker = true) as
select
  s.*,
  (s.payment_due_date - current_date) as days_left,
  case
    when not s.active                             then 'cancelado'
    when s.payment_due_date is null               then 'arquivado'
    when s.payment_due_date <  current_date
     and s.keep_active
     and (s.keep_active_until is null
          or s.keep_active_until >= current_date) then 'em_atraso'
    when s.payment_due_date <  current_date       then 'desligado'
    when s.payment_due_date <= current_date + 30  then 'a_terminar'
    else 'ativo'
  end as status,
  case s.periodicity when 'semestral' then s.value * 2      else s.value      end as value_year,
  case s.periodicity when 'semestral' then s.commission * 2 else s.commission end as commission_year,
  coalesce(tc.monthly_cost, 0)                                                  as monthly_cost,
  coalesce(tc.monthly_cost, 0) * 12                                             as cost_year,
  (case s.periodicity when 'semestral' then (s.value - s.commission) * 2 else s.value - s.commission end)
    - coalesce(tc.monthly_cost, 0) * 12                                         as net_year,
  (tc.type is null)                                                             as type_sem_custo,
  rv.name                                                                       as reseller_name
from public.subscribers s
left join public.type_costs tc on tc.type = s.type
left join public.resellers rv on rv.id = s.reseller_id;

revoke all on public.subscribers_status from anon;
grant select on public.subscribers_status to authenticated, service_role;

-- Auditoria: copiar a mensagem de avaliação fica registado como "avaliacao"
create or replace function public.audit_subscribers()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare d jsonb; act text;
begin
  if tg_op = 'INSERT' then
    perform public.audit_write('criar', 'subscriber', new.id::text, new.code,
      to_jsonb(new) - 'user_id' - 'created_at' - 'updated_at' - 'id');
  elsif tg_op = 'DELETE' then
    perform public.audit_write('apagar', 'subscriber', old.id::text, old.code,
      to_jsonb(old) - 'user_id' - 'created_at' - 'updated_at' - 'id');
  else
    -- a renovação já fica registada pela tabela renewals
    if current_setting('app.in_renew', true) = '1' then return new; end if;
    -- atualização automática do LastPaymentDate (já registada como pagamento)
    if current_setting('app.in_sync', true) = '1' then return new; end if;
    d := public.audit_diff(to_jsonb(old), to_jsonb(new));
    if d = '{}'::jsonb then return new; end if;
    act := case
      when d ?& array['last_notified_at'] and (select count(*) from jsonb_object_keys(d)) = 1 then 'aviso'
      when d ?& array['feedback_requested_at'] and (select count(*) from jsonb_object_keys(d)) = 1 then 'avaliacao'
      when (d ? 'keep_active' or d ? 'keep_active_until')
       and not exists (select 1 from jsonb_object_keys(d) k where k not in ('keep_active', 'keep_active_until')) then
        case when new.keep_active then 'ligar' else 'desligar' end
      else 'editar' end;
    perform public.audit_write(act, 'subscriber', new.id::text, new.code, d);
  end if;
  return coalesce(new, old);
end $$;
