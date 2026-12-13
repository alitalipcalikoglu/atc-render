// PM2 process file for this service. CommonJS on purpose: PM2 loads config files with require().
//   pm2 start ecosystem.config.cjs
//   pm2 save && pm2 startup     # persist across reboots
// Environment comes from ./.env via Node's --env-file, so secrets never sit in this file.
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'atc-render',
      cwd: __dirname,
      script: 'src/index.js',
      node_args: ['--disable-warning=ExperimentalWarning', `--env-file=${path.join(__dirname, '.env')}`],
      exec_mode: 'fork',
      instances: 1,             // one process per SQLite file
      autorestart: true,
      exp_backoff_restart_delay: 200,
      max_restarts: 20,
      max_memory_restart: '300M',
      wait_ready: true,         // process.send('ready') after listen()
      listen_timeout: 10000,
      // SIGTERM: in-flight renders finish and upload, HTTP drains, job runner (with its completion announcements) and worker pool
      // stop, audit drain, close. Must exceed the service's own force-exit (Config.forceExitMs = RENDER_TIMEOUT_MS + MEDIA_TIMEOUT_MS
      // + COMPLETION_TIMEOUT_MS (only when COMPLETION_WEBHOOK_URL or WEBHOOK_OUT_URL is set) + AUDIT_DRAIN_MS + 5000 margin
      // = 15 000 + 10 000 + 5 000 + 5 000 + 5 000 = 40 000 ms with the defaults and completion events on); raise it when you raise those.
      kill_timeout: 45000,
      merge_logs: true,
      env: { NODE_ENV: 'production' },
    },
  ],
};
