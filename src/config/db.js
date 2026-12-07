const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
    throw new Error('DATABASE_URL is missing from .env');
}

const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
});

pool.on('error', (error) => {
    console.error('Unexpected PostgreSQL pool error:', error.code || error.name);
});

function query(sql, params) {
    return pool.query(sql, params);
}

function close() {
    return pool.end();
}

module.exports = { query, close };