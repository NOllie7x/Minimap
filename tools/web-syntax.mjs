import { readFile } from 'node:fs/promises';

const html = await readFile('web/index.html', 'utf8');
const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((match) => match[1]).filter((script) => script.trim());
if (!scripts.length) throw new Error('No inline scripts found in web/index.html');
for (const [index, script] of scripts.entries()) {
  try {
    new Function(script);
  } catch (error) {
    throw new Error(`Web script ${index + 1} syntax error: ${error.message}`);
  }
}
console.log(`web syntax passed: ${scripts.length} inline scripts`);
