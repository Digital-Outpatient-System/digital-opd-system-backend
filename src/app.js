const express = require('express');
const cors = require('cors');
const db = require('./config/db');

// Create the Express app.
const app = express();

// Allow requests from the frontend.
app.use(cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
}));

// Read JSON request bodies up to 1 MB.
app.use(express.json({ limit: '1mb' }));

// Check whether the backend server is running.
app.get('/api/health', (req, res) => {
    res.status(200).json({
        success: true,
        message: 'Backend server is running',
    });
});

// Run a small query to check whether PostgreSQL responds.
app.get('/api/ready', async (req, res) => {
    try {
        await db.query('SELECT 1');

        return res.status(200).json({
            success: true,
            message: 'OPD backend can reach PostgreSQL',
        });
    } catch (error) {
        console.error('Database check failed:', error.code || error.name);

        return res.status(503).json({
            success: false,
            message: 'Database is unavailable',
        });
    }
});

// Return 404 for unknown routes. Add new API routes above this.
app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: 'Route not found',
    });
});

// Handle errors from routes and middleware.
app.use((err, req, res, next) => {
    // Let Express finish handling the error if a response has started.
    if (res.headersSent) {
        return next(err);
    }

    console.error('Request failed:', err.type || err.name);

    // Use the request error status when available. Otherwise, return 500.
    const statusCode = Number.isInteger(err.status)
        && err.status >= 400
        && err.status < 500
        ? err.status
        : 500;

    let message = statusCode === 500
        ? 'Internal server error'
        : 'Invalid request';

    // Give clear messages for common JSON body errors.
    if (err.type === 'entity.parse.failed') {
        message = 'Invalid JSON request body';
    } else if (err.type === 'entity.too.large') {
        message = 'Request body is too large';
    }

    res.status(statusCode).json({ success: false, message });
});

// Export the app so server.js can start it.
module.exports = app;