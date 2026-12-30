-- Roblox MCP Durable Bridge Schema for Supabase PostgreSQL
-- Apply this migration in your Supabase SQL Editor or via Supabase CLI.

create table if not exists public.roblox_bridge_kv (
  key text primary key,
  value jsonb not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_roblox_bridge_kv_expires_at
  on public.roblox_bridge_kv (expires_at);

create table if not exists public.roblox_bridge_queue (
  id bigserial primary key,
  session_id text not null,
  command_id text not null unique,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'claimed', 'completed')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  claimed_at timestamptz
);

create index if not exists idx_roblox_bridge_queue_session_status
  on public.roblox_bridge_queue (session_id, status, id);

create index if not exists idx_roblox_bridge_queue_expires_at
  on public.roblox_bridge_queue (expires_at);

-- Enable Row Level Security so anon/public keys cannot access bridge state.
-- Server accesses these tables exclusively with SUPABASE_SERVICE_ROLE_KEY.
alter table public.roblox_bridge_kv enable row level security;
alter table public.roblox_bridge_queue enable row level security;
