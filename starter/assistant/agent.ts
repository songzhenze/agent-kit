import { createTextAssistant } from '../src/index.js';
import profile from './profile.json' with { type: 'json' };

export const assistant = createTextAssistant('starter-agent', profile);
export const { agent, offline } = assistant;
