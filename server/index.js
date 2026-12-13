
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const pool = require("./db");

const app = express();

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"],
      fontSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "https:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
}));

app.use(cors({
  origin: process.env.CLIENT_URL || "http://localhost:5173"
}));

app.use(express.json({ limit: "1mb" }));

// Authentication
app.use("/api/auth", require("./routes/auth"));

const authenticateToken = require("./middleware/auth");
const campaignsRouter = require("./routes/campaigns");
const campaignsWorker = require("./routes/campaigns");

// Unsubscribe (public endpoint)
app.use("/api/unsubscribe", require("./routes/unsubscribe"));

// Campaigns (protected)
app.use(
  "/api/campaigns",
  authenticateToken,
  campaignsRouter
);

// Contacts (protected)
app.use("/api/contacts", authenticateToken, require("./contacts"));

// Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    application: "Wespa Mail Marketing"
  });
});

// Database health
app.get("/api/health/db", async (req, res) => {
  try {
    const result = await pool.query("SELECT NOW() AS time");

    res.json({
      status: "connected",
      database: "PostgreSQL",
      time: result.rows[0].time
    });
  } catch (error) {
    console.error("Database health error:", error.message);
    res.status(503).json({
      status: "disconnected",
      message: "Database connection failed"
    });
  }
});

// Protected database schema inspection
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
    console.error("Schema error:", error.message);
    res.status(500).json({
      error: "Could not inspect contacts table"
    });
  }
});

// Unknown API routes
app.use("/api", (req, res) => {
  res.status(404).json({
    error: "API endpoint not found"
  });
});

// Production frontend
const distPath = path.join(__dirname, "..", "dist");
const indexFile = path.join(distPath, "index.html");

if (fs.existsSync(indexFile)) {
  app.use(express.static(distPath));

  app.get("/{*path}", (req, res) => {
    res.sendFile(indexFile);
  });
} else {
  app.get("/", (req, res) => {
    res.status(503).send(
      "Frontend build not found. Run npm run build."
    );
  });
}

// Error handler
app.use((err, req, res, next) => {
  console.error("Server error:", err.message);

  if (res.headersSent) return next(err);

  res.status(500).json({
    error: "Internal server error"
  });
});

// Start server
const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Wespa API running on port ${PORT}`);

  campaignsRouter.startWorker();
});

// Graceful shutdown
async function shutdown() {
  server.close(async () => {
    try {
      await pool.end();
    } finally {
      process.exit(0);
    }
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
