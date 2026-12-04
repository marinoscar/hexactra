-- E60.2 (#1334): the run plan per task. `auto` (the default): the agent decides whether to keep a plan; `always`: the run sets its plan
-- before it acts. An agent policy's `context.planning: off` overrides both.
ALTER TABLE "tasks" ADD COLUMN "planning" VARCHAR(8) NOT NULL DEFAULT 'auto';
