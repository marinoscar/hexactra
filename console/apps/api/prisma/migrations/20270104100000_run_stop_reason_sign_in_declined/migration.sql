-- E59.11 (#1317): two typed reasons a run ends. `site_blocked_signin`: the site never completed a sign-in (it kept loading after the
-- wait and a fresh-browser retry). `owner_declined`: the owner declined a takeover or a question the run asked.
ALTER TYPE "run_stop_reason" ADD VALUE 'site_blocked_signin';
ALTER TYPE "run_stop_reason" ADD VALUE 'owner_declined';
