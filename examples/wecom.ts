import { extract, offline } from './agents.js';
import { runBot } from './bot.js';

await runBot('examples', extract, offline);
