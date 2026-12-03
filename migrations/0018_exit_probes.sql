-- telemux: нода проверяет вход своего релея (спецификация relay-via-exit, R10).
-- agent_runtime.probes - результаты проб из последнего runtime-отчёта выхода (для API);
-- probe_state - счётчик провалов подряд по каждой пробе выхода и поднята ли тревога
-- (для детектора); machine_events - новые виды событий path_down/path_up и
-- telegram_down/telegram_up. Идемпотентна: повторный накат ничего не ломает.
-- Старый код новые колонки и таблицу не читает.

BEGIN;

ALTER TABLE agent_runtime ADD COLUMN IF NOT EXISTS probes JSONB;

-- Строка на пробу выхода: probe - id пробы из отчёта (ep<id точки входа> или telegram).
-- fails - сколько отчётов подряд проба проваливалась (0 - последняя прошла);
-- report_at - время последнего учтённого отчёта по часам агента: повтор того же
-- отчёта счётчик не двигает; seen_at - когда строку обновил мастер (свежесть);
-- alerted - поднята тревога path_down/telegram_down, path_up/telegram_up - только после неё.
-- Строки проб, которых нет в новом отчёте, удаляются.
CREATE TABLE IF NOT EXISTS probe_state (
    exit       TEXT NOT NULL REFERENCES targets(code) ON DELETE CASCADE,
    probe      TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('relay_entry', 'telegram')),
    relay      TEXT NOT NULL DEFAULT '',
    name       TEXT NOT NULL DEFAULT '',
    fails      INTEGER NOT NULL DEFAULT 0 CHECK (fails >= 0),
    last_error TEXT NOT NULL DEFAULT '',
    report_at  TIMESTAMPTZ NOT NULL,
    seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    alerted    BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (exit, probe)
);

ALTER TABLE machine_events DROP CONSTRAINT IF EXISTS machine_events_kind_check;
ALTER TABLE machine_events ADD CONSTRAINT machine_events_kind_check
    CHECK (kind IN ('down', 'up', 'apply_failed', 'relay_silent', 'relay_ok', 'foreign_bridge', 'relay_no_exit',
                    'path_down', 'path_up', 'telegram_down', 'telegram_up'));

COMMIT;
