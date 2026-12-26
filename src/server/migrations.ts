/**
 * 数据库结构。只追加，不修改已经发布的条目。
 *
 * 用户隔离有两层：接口里的查询都针对当前用户；数据库再用行级安全检查一次，
 * 即使某条查询漏写了条件，也读不到别人的数据。接口代表用户访问时使用 crewdev_user 角色，
 * 它只有下面列出的权限，看不到会话、密钥密文和租约。
 */
export const MIGRATIONS: readonly string[] = [
  `
  create table users (
    id uuid primary key default gen_random_uuid(),
    github_id bigint not null unique,
    login text not null,
    created_at timestamptz not null default now()
  );

  -- 只保存令牌的哈希，数据库泄露时不能直接用来登录
  create table sessions (
    token_hash bytea primary key,
    user_id uuid not null references users on delete cascade,
    expires_at timestamptz not null,
    created_at timestamptz not null default now()
  );
  create index on sessions (user_id);

  -- 用户授权过的仓库。撤销后保留记录，任务历史仍然能显示仓库名
  create table repositories (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users on delete cascade,
    github_id bigint not null,
    installation_id bigint not null,
    full_name text not null,
    private boolean not null,
    authorized boolean not null default true,
    unique (user_id, github_id),
    unique (user_id, id)
  );

  create table model_keys (
    user_id uuid not null references users on delete cascade,
    provider text not null,
    hint text not null,
    wrapped_key bytea not null,
    ciphertext bytea not null,
    updated_at timestamptz not null default now(),
    primary key (user_id, provider)
  );

  create table tasks (
    id text primary key,
    user_id uuid not null references users on delete cascade,
    repository_id uuid not null,
    request text not null,
    mode text not null check (mode in ('lite', 'full')),
    config text not null,
    status text not null default 'queued'
      check (status in ('queued', 'preparing', 'running', 'waiting', 'completed', 'failed', 'cancelled')),
    cancel_requested boolean not null default false,
    error text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    queued_at timestamptz not null default now(),
    -- 租约：哪个工作进程正在处理。令牌每次领取都不同，旧进程的写入会因此被拒绝
    lease_token uuid,
    lease_until timestamptz,
    crashes int not null default 0,
    unique (id, user_id),
    foreign key (user_id, repository_id) references repositories (user_id, id)
  );
  create index on tasks (user_id, created_at desc);
  create index on tasks (queued_at) where status in ('queued', 'preparing', 'running', 'waiting');

  -- 引擎的任务状态，每份文档一行。用 text 保存 JSON：jsonb 不接受命令输出里可能出现的空字符
  create table task_state (
    task_id text not null,
    user_id uuid not null,
    key text not null,
    value text not null,
    primary key (task_id, key),
    foreign key (task_id, user_id) references tasks (id, user_id) on delete cascade
  );

  -- 只增不改的日志：事件和命令。seq 从 1 开始连续递增，客户端断线后用它补齐
  create table task_log (
    task_id text not null,
    user_id uuid not null,
    log text not null,
    seq int not null,
    value text not null,
    primary key (task_id, log, seq),
    foreign key (task_id, user_id) references tasks (id, user_id) on delete cascade
  );

  -- 需要用户处理的事项
  create table prompts (
    task_id text not null,
    user_id uuid not null,
    id text not null,
    kind text not null check (kind in ('gate', 'approval', 'budget', 'retry')),
    payload text not null,
    status text not null default 'pending' check (status in ('pending', 'answered', 'cancelled')),
    answer text,
    created_at timestamptz not null default now(),
    answered_at timestamptz,
    primary key (task_id, id),
    foreign key (task_id, user_id) references tasks (id, user_id) on delete cascade
  );

  -- 不引用 users：账号删除后仍要能查到做过什么
  create table audit_log (
    id bigint generated always as identity primary key,
    user_id uuid not null,
    action text not null,
    detail text not null default '',
    at timestamptz not null default now()
  );

  do $$ begin
    create role crewdev_user nologin;
  exception when duplicate_object or unique_violation then null;
  end $$;
  do $$ begin execute format('grant crewdev_user to %I', current_user); end $$;
  do $$ begin execute format('grant usage on schema %I to crewdev_user', current_schema()); end $$;

  create function current_user_id() returns uuid language sql stable
    as $$ select nullif(current_setting('crew.user_id', true), '')::uuid $$;

  alter table users enable row level security;
  alter table sessions enable row level security;
  alter table repositories enable row level security;
  alter table model_keys enable row level security;
  alter table tasks enable row level security;
  alter table task_state enable row level security;
  alter table task_log enable row level security;
  alter table prompts enable row level security;
  alter table audit_log enable row level security;

  create policy own on users to crewdev_user using (id = current_user_id());
  create policy own on repositories to crewdev_user using (user_id = current_user_id());
  create policy own on model_keys to crewdev_user using (user_id = current_user_id()) with check (user_id = current_user_id());
  create policy own on tasks to crewdev_user using (user_id = current_user_id()) with check (user_id = current_user_id());
  create policy own on task_state to crewdev_user using (user_id = current_user_id());
  create policy own on task_log to crewdev_user using (user_id = current_user_id());
  create policy own on prompts to crewdev_user using (user_id = current_user_id()) with check (user_id = current_user_id());
  create policy own on audit_log to crewdev_user using (user_id = current_user_id()) with check (user_id = current_user_id());

  grant select on users, repositories, task_state, task_log, prompts to crewdev_user;
  grant select (user_id, provider, hint, updated_at), insert, delete on model_keys to crewdev_user;
  grant update (hint, wrapped_key, ciphertext, updated_at) on model_keys to crewdev_user;
  grant select (id, user_id, repository_id, request, mode, status, cancel_requested, error, created_at, updated_at) on tasks to crewdev_user;
  grant insert (id, user_id, repository_id, request, mode, config) on tasks to crewdev_user;
  grant update (status, cancel_requested, queued_at, updated_at) on tasks to crewdev_user;
  grant update (status, answer, answered_at) on prompts to crewdev_user;
  grant insert (user_id, action, detail) on audit_log to crewdev_user;
  `,
  `
  -- 推送分支和创建合并请求。每个任务最多一条，由工作进程执行
  create table publications (
    task_id text primary key,
    user_id uuid not null,
    status text not null default 'pending' check (status in ('pending', 'published', 'failed')),
    number int,
    url text,
    error text,
    lease_until timestamptz,
    created_at timestamptz not null default now(),
    foreign key (task_id, user_id) references tasks (id, user_id) on delete cascade
  );
  alter table publications enable row level security;
  create policy own on publications to crewdev_user using (user_id = current_user_id()) with check (user_id = current_user_id());
  grant select (task_id, user_id, status, number, url, error), insert (task_id, user_id), update (status, error) on publications to crewdev_user;

  -- 命令行登录：命令行拿着 device_hash 对应的代码等待，用户在网页上核对 user_code 后同意
  create table device_logins (
    device_hash bytea primary key,
    user_code text not null unique,
    user_id uuid references users on delete cascade,
    expires_at timestamptz not null
  );
  alter table device_logins enable row level security;
  `,
  `
  -- 邀请码，只保存哈希。每个只能用于一次注册；使用者删除账号后也不能再用
  create table invites (
    id int generated always as identity primary key,
    code_hash bytea not null unique,
    note text not null default '',
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    used_at timestamptz,
    used_by uuid references users on delete set null,
    revoked_at timestamptz
  );
  alter table invites enable row level security;
  `,
  `
  -- 改为由平台提供模型密钥，不再保存用户的
  drop table model_keys;

  -- 授权了账号下的全部仓库，用来提醒用户缩小范围
  alter table repositories add column all_granted boolean not null default false;

  -- 单独设置的额度（美元），空表示使用默认值
  alter table users add column quota numeric check (quota >= 0);

  -- 每次模型调用的费用，只增不改。不引用 tasks：任务删除后，用掉的额度不能退回
  create table usage_records (
    task_id text not null,
    seq int not null,
    user_id uuid not null references users on delete cascade,
    model text not null,
    cost numeric not null,
    at timestamptz not null default now(),
    primary key (task_id, seq)
  );
  create index on usage_records (user_id);
  alter table usage_records enable row level security;
  create policy own on usage_records to crewdev_user using (user_id = current_user_id());
  grant select on usage_records to crewdev_user;
  `,
];
