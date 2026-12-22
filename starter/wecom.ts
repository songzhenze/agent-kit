import { agent, offline } from './agent.js';
import { runBot } from './bot.js';
import { withDraft } from './draft.js';

await runBot(agent.id, agent, withDraft(offline));
