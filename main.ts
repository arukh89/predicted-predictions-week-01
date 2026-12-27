// Sandbox entrypoint (Node 22, stdlib only): copy PREDICTED.json to /output.
// Lintang Probability Desk — live trading runs outside the sandbox (node/bot.mjs).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied');
