require('dotenv').config();
const app = require('./app');
const db = require('./config/db');
const port = Number(process.env.PORT || 5000);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT must be a number between 1 and 65535.');
    process.exit(1);
}

const server = app.listen(port, () => {
    console.log(`Server is running at http://localhost:${port}`);
});

server.on('error', (error) => {
    console.error(`Error starting server: ${error.message}`);
    process.exit(1);
});

let isShuttingDown = false;

function shutdown(signal) {
    if (isShuttingDown) return;

    isShuttingDown = true;
    console.log(`Received ${signal}. Shutting down server`);
    const timeout = setTimeout(() => {
        console.error('Shutdown timed out');
        process.exit(1);
    }, 10_000);
    timeout.unref();

    server.close(async (closeError) => {
        try {
            if (closeError) throw closeError;
            await db.close();
            console.log('Server shutdown complete');
            process.exitCode = 0;
        } catch (error) {
            console.error('Error during server shutdown:', error.code || error.name);
            process.exitCode = 1;
        } finally {
            clearTimeout(timeout);
        }
    });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
