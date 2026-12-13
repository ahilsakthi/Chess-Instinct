import type { BotPreset } from '../../engine/beginnerOpponent';

export const botLabel = (bot: BotPreset): string =>
  bot.fullStrength ? `${bot.name} · Full strength` : `${bot.name} · about ${bot.rating}`;
