import { Module } from '@nestjs/common';

import { OAuthClientModule } from '../oauth-client/oauth-client.module';
import { DecisionUsage } from './decision-usage.service';
import { OpenAIDecisionsAdapter } from './openai-decisions.adapter';
import { OpenAIDecisionsTester } from './openai-decisions.tester';

/**
 * The OpenAI Decisions backend (E62.5, #1400): the adapter (`OpenAIDecisionsAdapter.port(who)` is what a run's host binds, E62.9), its
 * real Test (`OpenAIDecisionsTester`, bound to E62.15's `DECISION_BACKEND_TESTER` by the decision model module) and the usage counter
 * (`DecisionUsage`: `dm_usage_daily`, `dm_run_usage`). No routes. The key comes from the AI slice (`AiKeyResolver`), looked up lazily:
 * without the AI slice every call is `no_key`.
 */
@Module({
  imports: [OAuthClientModule],
  providers: [DecisionUsage, OpenAIDecisionsAdapter, OpenAIDecisionsTester],
  exports: [DecisionUsage, OpenAIDecisionsAdapter, OpenAIDecisionsTester],
})
export class OpenAIDecisionsModule {}
