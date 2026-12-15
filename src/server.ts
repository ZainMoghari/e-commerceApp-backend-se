
import app from './app';
import { closeDatabase } from './config/db';

const port = Number(process.env.PORT || '3000');

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be a number from 1 to 65535.');
}

const server = app.listen(port, '0.0.0.0', () => {
  console.log(`Hyper Shop API listening on port ${port}.`);
});

let shuttingDown = false;

function stop() {
  if (shuttingDown) return;
  shuttingDown = true;

  server.close((serverError) => {
    closeDatabase()
      .catch(() => {
        console.error('The database pool could not close cleanly.');
        process.exitCode = 1;
      })
      .finally(() => {
        if (serverError) {
          console.error('The HTTP server could not close cleanly.');
          process.exitCode = 1;
        }
      });
  });
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
