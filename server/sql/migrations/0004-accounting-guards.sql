-- Дополнительные журналы. Существующие заказы, движения и документы остаются неизменными.
create table pilot_writeoff_commands (
  command_key text primary key check (length(command_key) between 8 and 128),
  request jsonb not null,
  writeoff_id bigint not null unique references store_delivery_writeoffs(id),
  result jsonb not null,
  recorded_at timestamptz not null default now()
);

create table pilot_document_revisions (
  id bigserial primary key,
  document_id bigint not null references order_documents(id),
  before_document jsonb not null,
  reason text not null check (btrim(reason)<>''),
  changed_by int,
  changed_login text not null,
  changed_at timestamptz not null default now()
);
create index pilot_document_revision_idx on pilot_document_revisions(document_id,id);

create table pilot_order_conflicts (
  id bigserial primary key,
  delivery_date date not null,
  store_id int not null references stores(id),
  source text not null,
  before_items jsonb not null,
  proposed_items jsonb not null,
  reason text not null,
  proposed_by int,
  proposed_login text not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by int,
  decision text
);
create unique index pilot_open_conflict_idx on pilot_order_conflicts(delivery_date,store_id,source)
  where resolved_at is null;
