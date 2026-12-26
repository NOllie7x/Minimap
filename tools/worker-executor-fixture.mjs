const base = process.env.MINIMAP_URL;
const actor = process.env.MINIMAP_ACTOR;
const ticket = process.env.MINIMAP_WORKER_TICKET;
const taskVersion = Number(process.env.MINIMAP_WORKER_TASK_VERSION);
const fail = process.argv.includes('--fail');
const delayArg = process.argv.find((item) => item.startsWith('--delay='));
const delay = delayArg ? Number(delayArg.split('=')[1]) : 0;

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
if (!prompt.includes(ticket)) throw new Error('Worker prompt is missing the ticket');
if (fail) {
  console.error('fixture executor failed intentionally');
  process.exit(1);
}

const headers = { 'content-type': 'application/json', 'x-minimap-actor': actor };
const request = async (pathName, body) => {
  const response = await fetch(`${base}/api/v1${pathName}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(data)}`);
  return data;
};

const checkpoint = await request(`/tasks/${ticket}/activity`, {
  action: 'checkpoint',
  expected_version: taskVersion,
  note: 'Worker executor fixture checkpoint',
  details: 'Executor received task context and completed.',
  links: []
});
if (Number.isInteger(delay) && delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
await request(`/tasks/${ticket}/transitions`, {
  transition: 'done',
  expected_version: checkpoint.task.version,
  result: 'Worker executor fixture finished successfully.',
  note: 'Worker runner integration complete.'
});
console.log('fixture executor completed');
// Keep the process alive until the next heartbeat observes the cleared lease.
if (process.argv.includes('--hold-after-done')) await new Promise(resolve => setTimeout(resolve, 5000));
