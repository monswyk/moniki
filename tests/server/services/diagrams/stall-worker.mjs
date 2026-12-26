// Card D8 timeout test: a worker script that accepts messages and never
// answers, so the caller's time limit is what ends the validation.
import { parentPort } from 'node:worker_threads';

parentPort.on('message', () => {
  // deliberately silent
});
