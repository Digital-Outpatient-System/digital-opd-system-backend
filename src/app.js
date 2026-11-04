const express = require("express");
const cors = require("cors");

const app = express();

//create for get reuest from frontend
app.use(
    cors({
        origin: process.env.FRONTEND_URL || "http://localhost:5173",
    })
);

//read json boides with file size limit and check backend server is running or not
app.use(express.json({limit: '1mb'}));
app.get('/api/health',(req,res)=>{
    res.status(200).json({message: "Backend server is running",
        success: true,
    });
});

//route handlers for unknown routes
app.use((req,res)=>{
    res.status(404).json({
        message: "Route not found",
        success: false,
    });
});

app.use((err,req,res,next)=>{
    console.error(err);
    const statusCode = Number.isInteger(err.status) && 
        err.status >= 400 && 
        err.status < 500 
        ? err.status : 500;

    const message = err.type === "entity.parse.failed" ? "Invalid JSON request body" : 
    err.type === "entity.too.large" ? "Request body is too large" : statusCode === 500 ? "Internal server error" : 'Invalid request'; 

    res.status(statusCode).json({
        message: message,
        success: false,
    });
});

module.exports = app;