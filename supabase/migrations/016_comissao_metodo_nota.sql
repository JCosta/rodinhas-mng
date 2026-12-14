-- 016 · Pagamento de comissões: método e nota
-- Quando marcas uma comissão como paga ao revendedor, podes indicar a data real,
-- o método (os mesmos de payment_methods) e uma nota livre para validação futura.
-- Seguro correr mais do que uma vez.

alter table public.renewals add column if not exists commission_paid_method text;
alter table public.renewals add column if not exists commission_paid_notes  text;

-- Se a comissão deixa de estar paga, limpa data, método e nota (ficam no log de auditoria)
create or replace function public.renewal_set_reseller()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.reseller_id is null then
    select reseller_id into new.reseller_id from public.subscribers where id = new.subscriber_id;
  end if;
  if not new.commission_paid then
    new.commission_paid_at := null;
    new.commission_paid_method := null;
    new.commission_paid_notes := null;
  elsif new.commission_paid_at is null then
    new.commission_paid_at := current_date;
  end if;
  return new;
end $$;


-- Auditoria: o registo de um pagamento novo passa a incluir o método da comissão
create or replace function public.audit_renewals()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare c text; r public.renewals; d jsonb;
begin
  r := coalesce(new, old);
  select code into c from public.subscribers where id = r.subscriber_id;
  if tg_op = 'DELETE' then
    if c is null then return old; end if;   -- subscritor apagado: já fica registado como "apagar"
    perform public.audit_write('apagar_pag', 'renewal', old.id::text, c,
      to_jsonb(old) - 'id' - 'user_id' - 'subscriber_id' - 'created_at');
  elsif tg_op = 'UPDATE' then
    d := public.audit_diff(to_jsonb(old), to_jsonb(new));
    if d = '{}'::jsonb then return new; end if;
    perform public.audit_write('editar_pag', 'renewal', new.id::text, c, d);
  else
    perform public.audit_write(
      case when current_setting('app.in_renew', true) = '1' then 'renovar' else 'pagamento' end,
      'renewal', new.id::text, c,
      jsonb_build_object('payment_date', new.payment_date, 'period_start', new.period_start, 'period_end', new.period_end,
                         'value', new.value, 'commission', new.commission, 'paid', new.paid,
                         'payment_method', new.payment_method, 'notes', new.notes,
                         'reseller', (select name from public.resellers where id = new.reseller_id),
                         'commission_paid', new.commission_paid,
                         'commission_paid_method', new.commission_paid_method));
  end if;
  return r;
end $$;
