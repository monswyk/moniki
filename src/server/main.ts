import { buildApp } from './app.js';
import { type AppConfig, ConfigError, loadConfig } from './config.js';

let config: AppConfig;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    for (const problem of err.problems) {
      process.stderr.write(`${problem}\n`);
    }
    process.exit(1);
  }
  throw err;
}

const app = buildApp(config);

try {
  await app.listen({ port: config.port, host: '0.0.0.0' });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
