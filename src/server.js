require('dotenv').config();
const app = require('./app');
const port = process.env.PORT || 5000;
//fallback for port 5000
if(!Number.isInteger(port)|| port < 1 || port > 65535){
    console.error(`Invalid port number: ${port}. Falling back to default port 5000.`);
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
    server.close((error)=>{
        clearTimeout(timeout);

        if(error){
            console.error(`Error closing server: ${error.message}`);
            process.exit(1);
        }
        console.log("Server closed successfully");
        process.exit(0);
    });
}

process.on('SIGINT',()=>shutdown('SIGINT'));
process.on('SIGTERM',()=>shutdown('SIGTERM'));