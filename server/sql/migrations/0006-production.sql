-- Существующие заказы остаются в старом режиме до явного подтверждения.
create table pilot_order_versions (
  id serial primary key,
  order_id int not null references store_orders(id),
  revision int not null check(revision>0),
  source text not null check(source in ('office','store','sheet','confirm')),
  actor_id int not null,
  created_at timestamptz not null default now(),
  lines jsonb not null,
  source_data jsonb,
  confirmed boolean not null default false,
  unique(order_id,revision)
);
create unique index pilot_confirmed_order on pilot_order_versions(order_id) where confirmed;

create table pilot_production_commands (
  command_key text primary key,
  request jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default now()
);

-- Количество выпуска в упаковках SKU или в базовых единицах заготовки.
create table pilot_batches (
  id serial primary key,
  version_id int not null references pilot_order_versions(id),
  sku_id int,
  product_id int not null,
  formula_key text not null,
  location_code text not null default 'central',
  produced_on date not null,
  expires_on date not null check (expires_on>produced_on),
  qty numeric not null check(qty>0),
  remaining numeric not null check(remaining between 0 and qty),
  reserved numeric not null default 0 check(reserved between 0 and remaining),
  held boolean not null default false,
  cost numeric not null default 0 check(cost>=0),
  facts jsonb not null,
  created_by int not null,
  created_at timestamptz not null default now()
);
create index pilot_batches_available on pilot_batches(product_id,sku_id,location_code,formula_key,expires_on,id) where remaining>0;
create table pilot_batch_inputs (
  id serial primary key,
  batch_id int not null references pilot_batches(id),
  lot_id bigint references stock_lots(id),
  prep_id int references pilot_batches(id),
  package_id int references packages(id),
  qty numeric not null check(qty>0),
  unit_cost numeric not null check(unit_cost>=0),
  check(num_nonnulls(lot_id,prep_id,package_id)=1),
  check(prep_id is null or prep_id<batch_id)
);
create index pilot_inputs_batch on pilot_batch_inputs(batch_id);
create index pilot_inputs_raw on pilot_batch_inputs(lot_id);
create index pilot_inputs_prep on pilot_batch_inputs(prep_id);
create table pilot_allocations (
  id serial primary key,
  version_id int not null references pilot_order_versions(id),
  batch_id int not null references pilot_batches(id),
  qty int not null check(qty>0),
  state text not null check(state in ('reserved','picked','loaded','transit','released')),
  document_id bigint references order_documents(id),
  check((state='transit')=(document_id is not null))
);
create index pilot_alloc_version on pilot_allocations(version_id,state);
create index pilot_alloc_batch on pilot_allocations(batch_id);
