
require("dotenv").config();

const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is missing.");
}

const useSSL = process.env.DATABASE_SSL === "true";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,

  ssl: useSSL
    ? { rejectUnauthorized: false }
    : false,

  max: Number(process.env.DB_POOL_MAX || 10),

  idleTimeoutMillis: 30000,

  connectionTimeoutMillis: 15000,

  keepAlive: true,

  keepAliveInitialDelayMillis: 10000,

  statement_timeout: 30000,

  query_timeout: 35000
});

pool.on("connect", () => {
  console.log("PostgreSQL connection established.");
});

pool.on("error", (error) => {
  console.error("PostgreSQL pool error:", {
    message: error.message,
    code: error.code
  });
});

async function checkDatabase() {
  const client = await pool.connect();

  try {
    await client.query("SELECT NOW()");
    console.log("PostgreSQL database connection verified.");
  } finally {
    client.release();
  }
}

module.exports = pool;
module.exports.checkDatabase = checkDatabase;
