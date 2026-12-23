import { agent, assistant, offline } from './agent.js';
import { runBot } from './bot.js';

await runBot(agent.id, agent, offline, { sample: assistant.sample });
