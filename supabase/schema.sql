-- Run this once in Supabase: SQL Editor > New query.
-- Browser visitors cannot read this table directly. The Vercel API uses the
-- service-role key only on the server.

create table if not exists public.leads (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  lead_type text not null check (lead_type in ('Inquiry', 'Demo Booking', 'Contact', 'Site Access')),
  name text not null,
  phone text not null,
  course text not null default '',
  message text not null default '',
  source text not null default 'website',
  page_url text not null default '',
  user_agent text not null default '',
  status text not null default 'new' check (status in ('new', 'contacted', 'converted', 'closed')),
  deleted_at timestamptz
);

create index if not exists leads_created_at_idx on public.leads (created_at desc);
create index if not exists leads_active_created_at_idx on public.leads (created_at desc) where deleted_at is null;

alter table public.leads enable row level security;

-- No anon/authenticated policies are created deliberately. All writes and
-- reads go through /api/enquiries, where the service-role secret stays server-side.

