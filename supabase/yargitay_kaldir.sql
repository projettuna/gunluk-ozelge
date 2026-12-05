-- TMPRO · Yargıtay kararları uygulamadan kaldırıldı (2026-12-05). Tekrar çalıştırılabilir.
-- Telefon toplayıcısının yazma ucu, nöbetçi ping'i ve eski karar tetikleyicisi silinir, kayıtlar temizlenir.
drop trigger if exists items_eski_karar on public.items;
drop function if exists public.items_eski_karar();
drop function if exists public.ingest_items(text, jsonb, boolean);
drop function if exists public.yargitay_ping(text, jsonb);
delete from public.items where tur = 'Yargıtay (Ceza)';  -- watch_hits kayıtları cascade ile silinir
delete from public.private_settings where key in ('yargitay_ping', 'ingest_token');
update public.private_settings set value = (value::jsonb #- '{open,telefon}')::text where key = 'health_state';
