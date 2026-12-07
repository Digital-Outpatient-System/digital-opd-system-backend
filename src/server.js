require('dotenv').config();
const app = require('./app');
const port = Number(process.env.PORT || 5000);
const db = require('./config/db');

if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT must be a number between 1 and 65535.');
    process.exit(1);
}
///start server
const server = app.listen(port, () => {
    console.log(`Server is running on port https://localhost:${port}`);
});

//handle start error for ports
server.on('error', (err) => {
    console.error(`Error starting server: ${err.message}`);
    process.exit(1);
});

let isShuttingDown = false;
function shutdown(signal){
    if (ShuttingDown) return;
    isShuttingDown = true;
    console.log(`Received ${signal}. Shutting down server`);
    const timeout = setTimeout(()=>{
        console.error("Shutdown time out");
        process.exit(1);

    },1000);
    timeout.unref();
    server.close(async (error)=>{
        try{
            if(error) throw error;
            await db.close();
            console.log("Server shutdown complete");
            process.exitCode = 0 ;
        } catch (error) {
            console.error("Error during server shutdown:", shutdownError.code || shutdownError.name);
            process.exitCode = 1;

        }finally{
            clearTimeout(timeout);
        }
    });
}

process.on('SIGINT',()=>shutdown('SIGINT'));
process.on('SIGTERM',()=>shutdown('SIGTERM'));