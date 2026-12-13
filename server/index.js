
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const pool = require("./db");

const app = express();

app.use(helmet());
app.use(cors({
  origin: process.env.CLIENT_URL || "http://localhost:5173"
}));
app.use(express.json({ limit: "1mb" }));
app.use("/api/auth", require("./routes/auth"));

const authenticateToken = require("./middleware/auth");
app.get("/api/health/db-schema", authenticateToken, async (req, res) => {
  try {
    const columns = await pool.query(`
      SELECT column_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
      AND table_name = 'contacts'
      ORDER BY ordinal_position
    `);

    const indexes = await pool.query(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
      AND tablename = 'contacts'
    `);

    res.json({
      table: "contacts",
      columns: columns.rows,
      indexes: indexes.rows
    });

  } catch (error) {
    console.error("Schema inspection error:", error.message);
    res.status(500).json({
      error: "Could not inspect contacts table"
    });
  }
});
app.use("/api/contacts", authenticateToken, require("./contacts"));
app.get("/api/health/db-schema", authenticateToken, async (req, res) => {
  try {
    const columns = await pool.query(`
      SELECT column_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
      AND table_name = 'contacts'
      ORDER BY ordinal_position
    `);

    const indexes = await pool.query(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
      AND tablename = 'contacts'
    `);

    res.json({
      table: "contacts",
      columns: columns.rows,
      indexes: indexes.rows
    });

  } catch (error) {
    console.error("Schema inspection error:", error.message);
    res.status(500).json({
      error: "Could not inspect contacts table"
    });
  }
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    application: "Wespa Mail Marketing"
  });
});

app.get("/api/health/db", async (req, res) => {
  try {
    const result = await pool.query("SELECT NOW() AS time");

    res.json({
      status: "connected",
      database: "PostgreSQL",
      time: result.rows[0].time
    });
  } catch (error) {
    console.error("Database health check failed:", error.message);
    res.status(503).json({
      status: "disconnected",
      message: "Database connection failed"
    });
  }
});

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Wespa API running on port ${PORT}`);
});

process.on("SIGTERM", async () => {
  server.close();
  await pool.end();
  process.exit(0);
});
