-- Этап 3: срок годности рецептуры в днях. Используется при выпуске как значение
-- по умолчанию для даты «Годен до»; NULL — не задано, дата выбирается вручную.
alter table products add column if not exists shelf_life_days int;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'products'::regclass and conname = 'products_shelf_life_days_check'
  ) then
    alter table products
      add constraint products_shelf_life_days_check
      check (shelf_life_days is null or (shelf_life_days >= 1 and shelf_life_days <= 3650));
  end if;
end $$;

comment on column products.shelf_life_days is
  'Срок годности готовой продукции или заготовки в днях; NULL — не задано.';
